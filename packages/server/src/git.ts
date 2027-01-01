import {
    addOpenPrDetails,
    awaitedReviewersShape,
    GitHubPollingDisableReason,
    openPrNodeShape,
    PrStatus,
    RawPrState,
    summarizeAwaitedReviewers,
    toOpenPrStatus,
    type OpenPrNode,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    ensureError,
    extractErrorMessage,
    filterMap,
    getObjectTypedEntries,
    getObjectTypedKeys,
    groupArrayBy,
    HttpStatus,
    log,
    mapObjectValuesSync,
    wait,
} from '@augment-vir/common';
import {
    deleteMovedFolder,
    extractCommandStderr,
    ghTimeout,
    gitTimeout,
    hasErrorCode,
    looksRateLimited,
    moveAside,
    normalizePath,
    packGraphqlParts,
    readFolderGitEnv,
    readGhHttpStatus,
    readGitWorktrees,
    readOnlyGitEnv,
    readRetryAfterResumeAtMs,
    runCommand,
    runGh,
    splitGhResponseHeaders,
    tryGit,
} from 'agent-storm-util';
import {
    convertDuration,
    maybeCreateFullDate,
    toTimestamp,
    utcTimezone,
    type AnyDuration,
} from 'date-vir';
import {type Dirent} from 'node:fs';
import {lstat, readdir, realpath, stat} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {
    checkValidShape,
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    parseJsonWithShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {repoCacheKey} from './branch-prs.js';

const gitErrorCodeShape = defineShape({
    code: 0,
});

type GitInfo = {
    branch: string | null;
    dirty: boolean;
    notPushed: boolean;
};

const cleanGitInfo: GitInfo = {
    branch: null,
    dirty: false,
    notPushed: false,
};
const gitInfoKeys = getObjectTypedKeys(cleanGitInfo);

/**
 * Looks up a store keyed by normalized path. The raw path is tried first so a caller that already
 * holds a normalized path skips `normalizePath`.
 */
function readStoreEntry<Entry>(store: ReadonlyMap<string, Entry>, folder: string) {
    const cachedAtPath = store.get(folder);
    const key = cachedAtPath ? folder : normalizePath(folder);
    return {
        key,
        stored: key === folder ? cachedAtPath : store.get(key),
    };
}

const pendingBranchReads = new Map<string, Promise<string | null>>();

/**
 * The folder's checked-out branch, or null when it isn't a git checkout or is on a detached HEAD
 * (which has no branch name to match a PR against).
 */
export function getCurrentBranch(folder: string) {
    try {
        const key = normalizePath(folder);
        const pending = pendingBranchReads.get(key);
        if (pending) {
            return pending;
        }
        async function readBranch() {
            try {
                /**
                 * Not from {@link getGitInfo}: its `git status` scans the whole working tree, which
                 * takes seconds in a big checkout, and this is polled for every open review pane.
                 * `--abbrev-ref` prints `HEAD` when detached and fails on a branch with no commits,
                 * both null there too.
                 */
                const stdout = await tryGit(key, [
                    'rev-parse',
                    '--abbrev-ref',
                    'HEAD',
                ]);
                const branch = stdout?.trim();
                return branch && branch !== 'HEAD' ? branch : null;
            } finally {
                if (pendingBranchReads.get(key) === reading) {
                    pendingBranchReads.delete(key);
                }
            }
        }

        const reading = readBranch();
        pendingBranchReads.set(key, reading);
        return reading;
    } catch (error) {
        return Promise.reject(ensureError(error));
    }
}

/**
 * Every folder's last-read git state, keyed by normalized path. Every read of a folder's branch,
 * dirty state, or push state goes through {@link getGitInfo}, so a read by any feature refreshes it
 * for all of them.
 */
const gitInfoStore = new Map<
    string,
    {
        info: GitInfo;
        readAtMs: number;
    }
>();
/** Reads in flight, so callers asking at the same time share one `git status`. */
const pendingGitInfoReads = new Map<string, Promise<GitInfo>>();
const defaultGitInfoMaxAge = {
    milliseconds: 2000,
} as const satisfies AnyDuration;

type GitInfoChange = {
    /** Normalized path. */
    folder: string;
    previous: GitInfo;
    info: GitInfo;
};

const gitInfoListeners = new Set<(change: Readonly<GitInfoChange>) => void>();

/**
 * Calls `listener` whenever a read finds a folder's git state changed, whichever feature did the
 * read. A folder's first read doesn't count. Returns a function that stops listening.
 */
export function listenToGitInfoChanges(listener: (change: Readonly<GitInfoChange>) => void) {
    gitInfoListeners.add(listener);
    return () => {
        gitInfoListeners.delete(listener);
    };
}

/** Drops a folder that's no longer shown from the git state and slug stores. */
export function forgetGitInfo(folder: string) {
    const key = normalizePath(folder);
    gitInfoStore.delete(key);
    pendingGitInfoReads.delete(key);
    pendingBranchReads.delete(key);
    repoSlugStore.delete(key);
    pendingRepoSlugReads.delete(key);
}

/**
 * The folder's branch, dirty state, and push state. Returns a fresh cached value directly or shares
 * the pending Git read.
 */
export function getGitInfo(
    folder: string,
    {
        maxAge = defaultGitInfoMaxAge,
    }: Readonly<{
        maxAge?: AnyDuration | undefined;
    }> = {},
) {
    try {
        const {key, stored} = readStoreEntry(gitInfoStore, folder);
        if (
            stored &&
            performance.now() - stored.readAtMs <
                (maxAge === defaultGitInfoMaxAge
                    ? defaultGitInfoMaxAge.milliseconds
                    : convertDuration(maxAge, {
                          milliseconds: true,
                      }).milliseconds)
        ) {
            return stored.info;
        }
        const pending = pendingGitInfoReads.get(key);
        if (pending) {
            return pending;
        }
        async function readStatus() {
            try {
                const info = await readGitInfoFromGit(key);
                if (pendingGitInfoReads.get(key) === reading) {
                    cacheGitInfo(key, info);
                }
                return info;
            } finally {
                if (pendingGitInfoReads.get(key) === reading) {
                    pendingGitInfoReads.delete(key);
                }
            }
        }
        const reading = readStatus();
        pendingGitInfoReads.set(key, reading);
        return reading;
    } catch (error) {
        return Promise.reject(ensureError(error));
    }
}

function cacheGitInfo(folder: string, info: Readonly<GitInfo>) {
    const previous = gitInfoStore.get(folder)?.info;
    gitInfoStore.set(folder, {
        info,
        readAtMs: performance.now(),
    });
    if (previous && gitInfoKeys.some((key) => previous[key] !== info[key])) {
        gitInfoListeners.forEach((listener) => {
            listener({
                folder,
                previous,
                info,
            });
        });
    }
}

async function readGitInfoFromGit(folder: string): Promise<GitInfo> {
    const status = await runCommand(
        'git',
        [
            'status',
            '--porcelain=v2',
            '--branch',
        ],
        {
            cwd: folder,
            env: await readFolderGitEnv(folder),
            timeout: gitTimeout,
        },
    ).then(
        ({stdout}) => stdout,
        (error: unknown) => {
            /** Node keeps the captured prefix when the output buffer fills. */
            return hasErrorCode(error, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') &&
                check.hasKey(error, 'stdout') &&
                check.isString(error.stdout)
                ? error.stdout
                : '';
        },
    );
    /** Porcelain v2 prints branch headers before the changed files. */
    const firstChange = status.search(/(?:^|\n)[^#\n]/);
    const headers = (firstChange < 0 ? status : status.slice(0, firstChange)).split('\n');

    function readBranchHeader(name: string) {
        const prefix = `# branch.${name} `;
        return headers.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    }

    const branch = readBranchHeader('head');
    if (!branch) {
        return cleanGitInfo;
    }
    const dirty = firstChange >= 0;
    /** `(initial)` is a branch with no commits yet, which `rev-parse HEAD` can't resolve either. */
    if (branch === '(detached)' || readBranchHeader('oid') === '(initial)') {
        return {
            ...cleanGitInfo,
            dirty,
        };
    }
    /**
     * Missing when there's no upstream, and also when the upstream is configured but its remote
     * branch is gone. Both fall back to commits no remote has. With an upstream, `--cherry-pick`
     * leaves out local commits the upstream has under another hash, as when GitHub's "Update
     * branch" rebases the PR onto a newer base and the local branch stays on the old one.
     */
    const aheadBehind = readBranchHeader('ab');
    const notPushed =
        !aheadBehind?.startsWith('+0 ') &&
        (await tryGit(
            folder,
            aheadBehind
                ? [
                      'rev-list',
                      '--max-count=1',
                      '--cherry-pick',
                      '--right-only',
                      '@{upstream}...HEAD',
                  ]
                : [
                      'rev-list',
                      '--max-count=1',
                      'HEAD',
                      '--not',
                      '--remotes',
                  ],
        ).then((output) => !!output?.trim()));

    return {
        branch,
        dirty,
        notPushed,
    };
}

/** The folder's visible subfolders that hold a `.git`, file or folder alike. */
async function findChildCheckouts(folder: string) {
    /** Node can fail the typed listing if an entry disappears before it can read its type. */
    const entries: ReadonlyArray<Dirent | string> =
        (await readdir(folder, {
            withFileTypes: true,
        }).catch(() => undefined)) || (await readdir(folder).catch(() => []));
    const checkoutReads = filterMap(
        entries,
        (entry) => {
            const name = check.isString(entry)
                ? entry
                : entry.isDirectory() || entry.isSymbolicLink()
                  ? entry.name
                  : undefined;
            if (!name || name.startsWith('.')) {
                return undefined;
            }
            const path = join(folder, name);
            const dotGitPath = join(path, '.git');
            return lstat(dotGitPath).then(
                (dotGitStat) => {
                    return {
                        path,
                        dotGitPath,
                        dotGitStat,
                    };
                },
                () => undefined,
            );
        },
        check.isDefined,
    );
    return checkoutReads.length ? (await Promise.all(checkoutReads)).filter(check.isTruthy) : [];
}

async function findBareRepo(folder: string) {
    const path = join(folder, `${basename(folder)}.git`);
    if (
        !(await lstat(path).catch(() => undefined))?.isDirectory() ||
        !(await isBareGitRepo(path))
    ) {
        return undefined;
    }
    return (await lstat(join(folder, '.git')).catch(() => undefined)) ? undefined : path;
}

async function findWorktreeRootCheckouts(folder: string) {
    const checkouts = await findChildCheckouts(folder);
    if (!checkouts.length) {
        return (await findBareRepo(folder)) ? checkouts : undefined;
    } else if (checkouts.some(({dotGitStat}) => dotGitStat.isFile())) {
        return checkouts;
    }
    const checks = filterMap(
        checkouts,
        ({dotGitPath, dotGitStat}) => {
            return dotGitStat.isDirectory()
                ? stat(join(dotGitPath, 'worktrees')).then(
                      (worktreesStat) => worktreesStat.isDirectory(),
                      () => false,
                  )
                : undefined;
        },
        check.isDefined,
    );
    return checks.length && (await Promise.all(checks)).includes(true) ? checkouts : undefined;
}

export async function isWorktreeRoot(folder: string) {
    return !!(await findWorktreeRootCheckouts(folder));
}

/** Lists non-bare child checkouts when the folder groups worktrees. */
export async function listWorktreeRootChildren(folder: string) {
    const checkouts = await findWorktreeRootCheckouts(folder);
    return checkouts ? await listNonBareCheckouts(checkouts) : undefined;
}

export async function listWorktreeChildren(folder: string) {
    return await listNonBareCheckouts(await findChildCheckouts(folder));
}

async function listNonBareCheckouts(
    checkouts: Readonly<Awaited<ReturnType<typeof findChildCheckouts>>>,
) {
    if (!checkouts.length) {
        return [];
    }
    const bareCheckouts = await Promise.all(checkouts.map(({path}) => isBareGitRepo(path)));
    return filterMap(
        checkouts,
        ({path}, index) => (bareCheckouts[index] ? undefined : path),
        check.isTruthy,
    );
}

async function isBareGitRepo(folder: string): Promise<boolean> {
    const headStat = await stat(join(folder, 'HEAD')).catch(() => undefined);
    if (!headStat?.isFile()) {
        return false;
    }
    const [
        refsStat,
        objectsStat,
    ] = await Promise.all([
        stat(join(folder, 'refs')).catch(() => undefined),
        stat(join(folder, 'objects')).catch(() => undefined),
    ]);
    return !!refsStat?.isDirectory() && !!objectsStat?.isDirectory();
}

/**
 * Fetches the branch `origin/HEAD` points to.
 *
 * @returns Its remote-tracking name, such as `origin/dev`, even when the fetch fails (offline,
 *   say). Undefined in a repo without `origin/HEAD`, such as one without a remote.
 */
async function fetchOriginDefaultBranch(checkout: string) {
    const originHead = (
        await tryGit(checkout, [
            'symbolic-ref',
            '--short',
            'refs/remotes/origin/HEAD',
        ])
    )?.trim();
    if (!originHead) {
        return undefined;
    }
    try {
        await runCommand(
            'git',
            [
                'fetch',
                '--quiet',
                'origin',
                originHead.replace(/^origin\//, ''),
            ],
            {
                cwd: checkout,
                timeout: gitTimeout,
            },
        );
    } catch (error) {
        log.warning(
            `Fetching ${originHead} failed, so a new worktree starts from its last fetched commit: ${extractCommandStderr(error)}`,
        );
    }
    return originHead;
}

/**
 * Create `name` as a sibling of the repo's existing worktrees, branched from `baseCheckout` when
 * given, else from the latest commit of origin's default branch, else (without `origin/HEAD`) from
 * any existing worktree. An existing branch called `name` is checked out as it is. A worktree left
 * behind by an earlier attempt (the server restarted mid-checkout, say) is adopted instead of
 * failing on "already exists".
 */
export async function addWorktree({
    repoPath,
    name,
    baseCheckout,
}: Readonly<{
    repoPath: string;
    name: string;
    baseCheckout?: string | undefined;
}>): Promise<{worktreePath: string}> {
    /** Skip the target itself, which an earlier attempt may have already created. */
    const sourceCheckout =
        baseCheckout ||
        (await listWorktreeChildren(repoPath)).find((child) => basename(child) !== name) ||
        (await findBareRepo(repoPath));
    if (!sourceCheckout) {
        throw new Error(`No existing worktree found in ${repoPath} to base a new worktree on.`);
    }
    const worktreePath = join(dirname(sourceCheckout), name);
    const realWorktreePath = await realpath(worktreePath).catch(() => undefined);
    const existing = realWorktreePath
        ? (await readGitWorktrees(sourceCheckout)).find(({path}) => path === realWorktreePath)
        : undefined;
    if (existing?.isInitializing) {
        throw new Error(
            `${worktreePath} is still being checked out by an earlier attempt. Try again once it finishes.`,
        );
    } else if (!existing) {
        const hasBranch =
            (await tryGit(sourceCheckout, [
                'rev-parse',
                '--verify',
                '--quiet',
                `refs/heads/${name}`,
            ])) != undefined;
        const originBase =
            baseCheckout || hasBranch ? undefined : await fetchOriginDefaultBranch(sourceCheckout);
        await runCommand(
            'git',
            [
                'worktree',
                'add',
                ...(originBase
                    ? [
                          /** Git otherwise makes the default branch the new branch's upstream. */
                          '--no-track',
                          '-b',
                          name,
                          `../${name}`,
                          originBase,
                      ]
                    : [`../${name}`]),
            ],
            {
                cwd: sourceCheckout,
                /** Checks out the whole tree, which takes a while in a big repo. */
                timeout: {
                    minutes: 10,
                },
            },
        );
    }
    return {
        worktreePath,
    };
}

export async function removeWorktree({
    worktreePath,
}: Readonly<{worktreePath: string}>): Promise<void> {
    const parent = dirname(worktreePath);
    const children = await listWorktreeChildren(parent);
    const sibling = children.find((path) => path !== worktreePath);
    if (!sibling) {
        throw new Error(`Refusing to remove last worktree at ${worktreePath}.`);
    }
    /** {@link listWorktreeChildren} skips hidden folders. */
    const movedPath = await moveAside({
        folder: worktreePath,
        deletingDir: join(parent, '.agent-storm-deleting'),
    });
    await runRemoveWorktree({
        cwd: sibling,
        worktreePath,
    });
    await deleteMovedFolder({
        folder: worktreePath,
        movedPath,
    });
    await runCommand(
        'git',
        [
            'worktree',
            'prune',
        ],
        {
            cwd: sibling,
            timeout: gitTimeout,
        },
    ).catch(() => undefined);
}

async function runRemoveWorktree({
    cwd,
    worktreePath,
}: Readonly<{
    cwd: string;
    worktreePath: string;
}>): Promise<void> {
    const firstError = await runCommand(
        'git',
        [
            'worktree',
            'remove',
            '--force',
            worktreePath,
        ],
        {
            cwd,
            timeout: gitTimeout,
        },
    )
        .then(() => undefined)
        .catch((error: unknown) => error);

    if (!firstError) {
        return;
    }
    await wait({
        milliseconds: 250,
    });

    /** The folder itself is deleted either way; a failure here only leaves git's record behind. */
    await runCommand(
        'git',
        [
            'worktree',
            'remove',
            '--force',
            '--force',
            worktreePath,
        ],
        {
            cwd,
            timeout: gitTimeout,
        },
    ).catch((error: unknown) => {
        log.warning(
            `git worktree remove failed for ${worktreePath}: ${extractCommandStderr(error)}`,
        );
    });
}

/** Only a positive answer is kept, so running `gh auth login` after startup is noticed. */
const ghAvailability: {statusCheck: Promise<boolean> | undefined} = {
    statusCheck: undefined,
};

export function isGhAvailable() {
    ghAvailability.statusCheck ||= runCommand(
        'gh',
        [
            'auth',
            'status',
        ],
        {
            timeout: ghTimeout,
        },
    ).then(
        () => true,
        () => {
            ghAvailability.statusCheck = undefined;
            return false;
        },
    );
    return ghAvailability.statusCheck;
}

export const prInfoShape = defineShape({
    url: '',
    /** Missing from PRs cached before it was fetched, until the next refresh. */
    title: nullableShape(''),
    /** Missing from PRs cached before it was fetched, until the next refresh. */
    baseBranch: nullableShape(''),
    /**
     * Never {@link PrStatus.None}. Merged and closed PRs only appear within
     * {@link terminalPrDisplayWindow}; older ones are dropped from the response entirely.
     */
    status: enumShape(PrStatus),
    /** Missing from PRs cached before it was fetched, until the next refresh. */
    awaitedReviewers: optionalShape(awaitedReviewersShape, {
        alsoUndefined: true,
    }),
});

export type PrInfo = typeof prInfoShape.runtimeType;

export type RepoSlug = {
    owner: string;
    name: string;
};

/**
 * Thrown by {@link fetchRepoPrs} when `gh` surfaces a rate-limit or auth failure. Callers use this
 * as a signal to stop making GitHub calls — both situations turn every subsequent GraphQL request
 * into wasted overhead until the user intervenes (or, for rate limits, the window resets).
 */
export class GitHubPollingError extends Error {
    public override readonly name = 'GitHubPollingError';
    constructor(
        public readonly reason: GitHubPollingDisableReason,
        message: string,
        /** When GitHub says polling can resume. Undefined when GitHub's answer couldn't be read. */
        public readonly resumeAtMs?: number | undefined,
    ) {
        super(message);
    }
}

/**
 * Auth-failure detection on `gh`'s stderr. GitHub returns HTTP 401 for bad/expired tokens and HTTP
 * 403 with messages like "Bad credentials" or "Resource not accessible by ..." for scope issues.
 * `gh` itself bails out with hints like "gh auth login" when it can't find a token at all. Catch
 * all of these.
 */
function looksUnauthenticated(stderr: string): boolean {
    return /\b(authenticate|authentication|bad credentials|unauthorized|http 401|gh auth login)\b/i.test(
        stderr,
    );
}

/** Fallback for a secondary limit without a deadline or when a supplied deadline has elapsed. */
export const githubRateLimitRetryDelay = {
    milliseconds: 60_000,
} as const satisfies AnyDuration;

/**
 * Uses the response that rejected the request, since `gh api rate_limit` can report a different
 * GraphQL budget. An exhausted budget and Retry-After can each extend the pause.
 */
export function readRateLimitResumeAtMs(headers: string) {
    const retryAtMs = readRetryAfterResumeAtMs(
        /^retry-after:[ \t]*([^\r\n]+)/im.exec(headers)?.[1],
    );
    const remaining = /^x-ratelimit-remaining:\s*(\d+)/im.exec(headers)?.[1];
    const reset = /^x-ratelimit-reset:\s*(\d+)/im.exec(headers)?.[1];
    if (remaining == undefined || reset == undefined) {
        return retryAtMs;
    }
    return Number(remaining)
        ? (retryAtMs ?? Date.now() + githubRateLimitRetryDelay.milliseconds)
        : Math.max(Number(reset) * 1000, retryAtMs ?? 0);
}

/**
 * When GitHub's used-up budgets refill. The GraphQL budget is read from the headers of a GraphQL
 * call, because `gh api rate_limit` can report a GraphQL budget with points left while GraphQL
 * calls are being turned away. The REST budget is read from `gh api rate_limit`, which spends none.
 * With no budget used up the limit was a secondary one, which has no reset time to read. Undefined
 * when GitHub can't be asked.
 */
export async function fetchRateLimitResumeAtMs() {
    const [
        graphqlResult,
        restResult,
    ] = await Promise.all([
        runGh([
            'api',
            'graphql',
            '--include',
            '-f',
            'query=query { rateLimit { remaining } }',
        ]),
        runGh([
            'api',
            'rate_limit',
            '--jq',
            '.resources.core | select(.remaining == 0) | .reset',
        ]),
    ]);
    const restReset = restResult.exitCode === 0 ? Number(restResult.stdout.trim()) : 0;
    const resumeTimes = [
        readRateLimitResumeAtMs(splitGhResponseHeaders(graphqlResult.stdout).headers),
        restReset ? restReset * 1000 : undefined,
    ].filter(check.isNumber);
    return resumeTimes.length ? Math.max(...resumeTimes) : undefined;
}

/** How long a merged or closed PR keeps its branch's "this branch had a PR" marker. */
const terminalPrDisplayWindow = convertDuration(
    {
        days: 7,
    },
    {
        milliseconds: true,
    },
);

/**
 * Match the three GitHub remote URL shapes we expect to see in a developer's `.git/config`:
 *
 * - SCP-style SSH: `git@github.com:owner/name(.git)?`
 * - `ssh://` URL form: `ssh://git@github.com/owner/name(.git)?`
 * - HTTPS (with optional `user:token@` basic-auth prefix): `https://github.com/owner/name(.git)?`
 *
 * Non-GitHub remotes (custom GHE hosts, GitLab, Bitbucket, etc.) intentionally don't match — PRs
 * are a github.com concept here, so we return null and skip the repo.
 */
const githubRemotePatterns: ReadonlyArray<RegExp> = [
    /^[^@\s]+@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^ssh:\/\/[^@\s]+@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^https?:\/\/(?:[^/@\s]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
];

function parseGithubRemote(url: string): RepoSlug | null {
    const trimmed = url.trim();
    if (!trimmed) {
        return null;
    }
    /** A loop returns at the first match without allocating a callback per remote. */
    for (const pattern of githubRemotePatterns) {
        const match = pattern.exec(trimmed);
        if (match?.[1] && match[2]) {
            return {
                owner: match[1],
                name: match[2],
            };
        }
    }
    return null;
}

/**
 * Resolve the `owner/name` slug for a folder's `origin` remote. Local-only — no API call — because
 * this only needs to read `.git/config` via `git remote get-url origin`. Returns null if the folder
 * has no `origin`, the remote points somewhere other than github.com, or the URL doesn't parse.
 */
/**
 * Every folder's GitHub slug, keyed by normalized path. A slug is kept for good, since `origin`
 * only changes by hand. A folder without one is asked again after {@link missingSlugRecheck},
 * because a checkout can still be cloned into it.
 */
const repoSlugStore = new Map<
    string,
    {
        slug: RepoSlug | null;
        read: Promise<RepoSlug | null>;
        expiresAtMs: number | undefined;
    }
>();
const pendingRepoSlugReads = new Map<string, Promise<RepoSlug | null>>();
const missingSlugRecheck = {
    milliseconds: 120_000,
} as const satisfies AnyDuration;

function readRepoSlugEntry(folder: string) {
    const entry = readStoreEntry(repoSlugStore, folder);
    return entry.stored?.expiresAtMs != undefined && performance.now() >= entry.stored.expiresAtMs
        ? {
              key: entry.key,
              stored: undefined,
          }
        : entry;
}

/** A cached slug or `null` is returned directly. A miss shares {@link getRepoSlug}'s promise. */
export function readRepoSlug(folder: string) {
    const {key, stored} = readRepoSlugEntry(folder);
    return stored ? stored.slug : fetchRepoSlug(key);
}

export function getRepoSlug(folder: string) {
    try {
        const {key, stored} = readRepoSlugEntry(folder);
        return stored?.read || fetchRepoSlug(key);
    } catch (error) {
        return Promise.reject(ensureError(error));
    }
}

function fetchRepoSlug(key: string) {
    const pending = pendingRepoSlugReads.get(key);
    if (pending) {
        return pending;
    }
    async function readSlug() {
        try {
            const slug = await runCommand(
                'git',
                [
                    'remote',
                    'get-url',
                    'origin',
                ],
                {
                    cwd: key,
                    env: readOnlyGitEnv,
                    timeout: gitTimeout,
                },
            ).then(
                ({stdout}) => parseGithubRemote(stdout),
                (error: unknown) => {
                    /**
                     * Git exits with a code when there's no `origin`. Git that never finished, such as
                     * at the user's process limit, says nothing about the remote, so that read isn't
                     * kept.
                     */
                    return checkValidShape(error, gitErrorCodeShape) ? null : undefined;
                },
            );
            if (slug !== undefined && pendingRepoSlugReads.get(key) === reading) {
                repoSlugStore.set(key, {
                    slug,
                    read: reading,
                    expiresAtMs: slug
                        ? undefined
                        : performance.now() + missingSlugRecheck.milliseconds,
                });
            }
            return slug || null;
        } finally {
            if (pendingRepoSlugReads.get(key) === reading) {
                pendingRepoSlugReads.delete(key);
            }
        }
    }

    const reading = readSlug();
    pendingRepoSlugReads.set(key, reading);
    return reading;
}

/**
 * Open PRs and terminal (closed / merged) PRs are two separate connections rather than one `states:
 * [OPEN, CLOSED, MERGED]` list, because a single ordered list lets merge churn push a still-open PR
 * off the end: a repo where twenty PRs merged this week would return zero open ones, and every
 * worktree branch would silently lose its sidebar marker.
 */
const maxOpenPrsPerRepo = 70;
/** Bounds the number of PRs whose nested reviews and threads GitHub resolves in one page. */
const openPrPageSize = 25;
const reducedOpenPrPageSize = 20;
/** Terminal PRs only feed the "recently merged" marker, so a short list is plenty. */
const terminalPrsBatchSize = 20;
/** Room in a repo's first page, past its count at the last lookup, for PRs opened since. */
const newOpenPrAllowance = 5;

/**
 * Each repo's open PR count at its last lookup, by {@link repoCacheKey}. A shorter open-PR list
 * costs fewer requests, which leaves room for more repos in the same 1-point call.
 */
const openPrCountByRepo = new Map<string, number>();
const reposWithReducedOpenPrPages = new Set<string>();
const reposWithStandalonePrFirstPages = new Set<string>();

function readOpenPrPageSize(repoKey: string) {
    return reposWithReducedOpenPrPages.has(repoKey) ? reducedOpenPrPageSize : openPrPageSize;
}

const terminalPrNodeFields = [
    '      nodes {',
    '        url',
    '        title',
    '        headRefName',
    '        baseRefName',
    '        state',
    '        closedAt',
    '      }',
].join('\n');

const openPrNodeFields = [
    '      nodes {',
    '        url',
    '        title',
    '        headRefName',
    '        baseRefName',
    '        headRefOid',
    '        updatedAt',
    '        state',
    '        mergeStateStatus',
    '        reviewDecision',
    '        body',
    '        author { login }',
    /** Not `commits(last: 1)`, which is a nested list and takes the query from 1 point to 2. */
    '        headRef { target { ... on Commit { statusCheckRollup { state } } } }',
    '        latestOpinionatedReviews(first: 20) { nodes { state viewerDidAuthor author { login } } }',
    '        viewerLatestReviewRequest { id }',
    /** Only the count: listing the requested reviewers takes the query from 1 point to 2. */
    '        reviewRequests { totalCount }',
    '        viewerDidAuthor',
    '        reviewThreads(first: 100) { nodes { isResolved } }',
    '      }',
].join('\n');

type RepoPrsRequest = RepoSlug & {
    key: ReturnType<typeof repoCacheKey>;
    openPrLimit: number;
    afterCursor?: string | undefined;
};

/** One aliased `repository`, `repo<index>`, per request, so repos can share a first-page call. */
function buildRepoPrsQuery(group: ReadonlyArray<Readonly<RepoPrsRequest>>) {
    const lines = [
        `query(${group
            .map(({afterCursor}, index) => {
                const cursorVariable = afterCursor ? `, $after${index}: String!` : '';
                return `$owner${index}: String!, $name${index}: String!${cursorVariable}`;
            })
            .join(', ')}) {`,
    ];
    group.forEach(({openPrLimit, afterCursor}, index) => {
        const cursorArgument = afterCursor ? `, after: $after${index}` : '';
        lines.push(
            `  repo${index}: repository(owner: $owner${index}, name: $name${index}) {`,
            `    open: pullRequests(states: [OPEN], first: ${openPrLimit}, orderBy: {field: UPDATED_AT, direction: DESC}${cursorArgument}) {`,
            '      pageInfo { hasNextPage endCursor }',
            openPrNodeFields,
            '    }',
        );
        if (!afterCursor) {
            lines.push(
                `    terminal: pullRequests(states: [CLOSED, MERGED], first: ${terminalPrsBatchSize}, orderBy: {field: UPDATED_AT, direction: DESC}) {`,
                terminalPrNodeFields,
                '    }',
            );
        }
        lines.push('  }');
    });
    lines.push('}');
    return lines.join('\n');
}

const graphqlDataShape = defineShape({
    data: unknownShape(),
});

/** One node of {@link terminalPrNodeFields}. */
const terminalPrNodeShape = defineShape({
    url: '',
    title: '',
    headRefName: '',
    baseRefName: '',
    state: enumShape(RawPrState),
    closedAt: nullableShape(''),
});

const repoPrsResponseShape = defineShape({
    /** Keyed by the query's `repo<index>` aliases. Missing when GitHub answered none of them. */
    data: nullableShape(
        recordShape({
            keys: '',
            /** Null when GitHub has no such repository, or the viewer can't see it. */
            values: nullableShape({
                open: {
                    pageInfo: {
                        hasNextPage: false,
                        endCursor: nullableShape(''),
                    },
                    nodes: [
                        openPrNodeShape,
                    ],
                },
                terminal: nullableShape({
                    nodes: [
                        terminalPrNodeShape,
                    ],
                }),
            }),
        }),
    ),
});

/**
 * Fetches open PRs and recent closed or merged PRs, indexed by repo and then by head branch.
 * Repositories with more open PRs are read one page at a time to limit the work of each query.
 *
 * Throws {@link GitHubPollingError} when GitHub rate-limits or rejects authentication. If a repo
 * can't be read through the PR limit, omit it so the caller keeps its previous branch statuses.
 */
export async function fetchRepoPrs(slugs: ReadonlyArray<Readonly<RepoSlug>>) {
    const answers = new Map<string, Map<string, PrInfo>>();
    if (!(await isGhAvailable())) {
        return answers;
    }
    const requests = slugs.map((slug) => {
        const key = repoCacheKey(slug);
        return {
            ...slug,
            key,
            openPrLimit: Math.min(
                readOpenPrPageSize(key),
                (openPrCountByRepo.get(key) ?? openPrPageSize) + newOpenPrAllowance,
            ),
        };
    });
    const {shared, standalone} = groupArrayBy(requests, ({key}) => {
        return reposWithStandalonePrFirstPages.has(key) ? 'standalone' : 'shared';
    });
    const groups = [
        ...packGraphqlParts({
            parts: shared || [],
            /** The open and terminal lists, plus the two lists inside each open PR. */
            countRequests(request) {
                return 2 + 2 * request.openPrLimit;
            },
        }),
        ...(standalone || []).map((request) => [request]),
    ];
    for (const group of groups) {
        const firstPages = await fetchRepoPrGroup(group);
        for (const [
            index,
            request,
        ] of group.entries()) {
            const page = firstPages[`repo${index}`];
            if (!page?.terminal) {
                continue;
            }
            const openNodes = await fetchOpenPrNodes({
                request,
                open: page.open,
                remaining: maxOpenPrsPerRepo,
            });
            if (openNodes) {
                openPrCountByRepo.set(request.key, openNodes.length);
                const openNodesWithDetails = await addOpenPrDetails({
                    prs: openNodes,
                    runQuery: runGraphqlQuery,
                    onFailure(error, lookupName) {
                        if (error instanceof GitHubPollingError) {
                            throw error;
                        }
                        log.warning(
                            `PR ${lookupName} for ${request.key} failed: ${extractErrorMessage(error)}`,
                        );
                    },
                });
                answers.set(
                    request.key,
                    buildPrsByBranch({
                        openNodes: openNodesWithDetails,
                        terminalNodes: page.terminal.nodes,
                    }),
                );
            }
        }
    }
    return answers;
}

function assertGithubPollingAllowed({
    stderr,
    headers,
}: Readonly<{
    stderr: string;
    headers: string;
}>) {
    if (
        looksRateLimited(stderr, {
            headers,
        })
    ) {
        throw new GitHubPollingError(
            GitHubPollingDisableReason.RateLimited,
            `GitHub API rate limit hit: ${stderr.trim()}`,
            readRateLimitResumeAtMs(headers),
        );
    } else if (looksUnauthenticated(stderr)) {
        throw new GitHubPollingError(
            GitHubPollingDisableReason.Unauthenticated,
            `GitHub authentication failed: ${stderr.trim()}`,
        );
    }
}

async function runGraphqlQuery(query: string, variables: Readonly<Record<string, string>>) {
    const result = await runGh([
        'api',
        'graphql',
        '--include',
        '-f',
        `query=${query}`,
        ...getObjectTypedEntries(variables).flatMap(
            ([
                key,
                value,
            ]) => {
                return [
                    '-f',
                    `${key}=${value}`,
                ];
            },
        ),
    ]);
    const response = splitGhResponseHeaders(result.stdout);
    if (result.exitCode !== 0) {
        assertGithubPollingAllowed({
            stderr: result.stderr,
            headers: response.headers,
        });
        throw new Error(`GitHub request failed: ${result.stderr.trim()}`);
    }
    return parseJsonWithShape(response.body, graphqlDataShape).data;
}

/** The return type is required for recursion. */
async function fetchOpenPrNodes({
    request,
    open,
    remaining,
}: Readonly<{
    request: Readonly<RepoPrsRequest>;
    open: RepoPrPage['open'];
    remaining: number;
}>): Promise<OpenPrNode[] | undefined> {
    const remainingAfterPage = remaining - open.nodes.length;
    if (!open.pageInfo.hasNextPage || remainingAfterPage <= 0) {
        return open.nodes;
    }
    const afterCursor = open.pageInfo.endCursor;
    if (!afterCursor || afterCursor === request.afterCursor || !open.nodes.length) {
        return undefined;
    }
    const nextRequest = {
        ...request,
        afterCursor,
        openPrLimit: Math.min(readOpenPrPageSize(request.key), remainingAfterPage),
    };
    const {repo0} = await fetchRepoPrGroup([
        nextRequest,
    ]);
    const laterNodes =
        repo0 &&
        (await fetchOpenPrNodes({
            request: nextRequest,
            open: repo0.open,
            remaining: remainingAfterPage,
        }));
    return laterNodes
        ? [
              ...open.nodes,
              ...laterNodes,
          ]
        : undefined;
}

async function fetchRepoPrGroup(group: ReadonlyArray<Readonly<RepoPrsRequest>>) {
    const args = [
        'api',
        'graphql',
        '--include',
        '-f',
        `query=${buildRepoPrsQuery(group)}`,
    ];
    group.forEach(({owner, name, afterCursor}, index) => {
        /** Pushes onto `args` rather than allocating a `flatMap` array per repo. */
        args.push('-f', `owner${index}=${owner}`, '-f', `name${index}=${name}`);
        if (afterCursor) {
            args.push('-f', `after${index}=${afterCursor}`);
        }
    });
    const result = await runGh(args);
    const response = splitGhResponseHeaders(result.stdout);
    if (result.exitCode !== 0) {
        assertGithubPollingAllowed({
            stderr: result.stderr,
            headers: response.headers,
        });
        const httpStatus = readGhHttpStatus({
            headers: response.headers,
            stderr: result.stderr,
        });
        if (httpStatus === HttpStatus.BadGateway || httpStatus === HttpStatus.GatewayTimeout) {
            group.forEach(({key, openPrLimit}) => {
                if (openPrLimit > reducedOpenPrPageSize) {
                    reposWithReducedOpenPrPages.add(key);
                }
            });
            if (
                check.isLengthAtLeast(group, 2) &&
                group.every(({openPrLimit}) => openPrLimit <= reducedOpenPrPageSize)
            ) {
                reposWithStandalonePrFirstPages.add(group[0].key);
            }
        }
    }
    try {
        /**
         * `gh` exits non-zero when GitHub fails any one repo, such as one deleted since, but still
         * prints GitHub's answers for the rest.
         */
        return parseRepoPrsAnswer(response.body);
    } catch (error) {
        if (result.exitCode === 0) {
            log.warning(
                `Unreadable PR list for ${group.map(({key}) => key).join(', ')}: ${extractErrorMessage(error)}`,
            );
        }
        return {};
    }
}

type RepoPrPage = NonNullable<ReturnType<typeof parseRepoPrsAnswer>[string]>;

/**
 * Reads each `repo<index>` page, leaving repositories GitHub didn't answer undefined.
 *
 * Exported for tests of partial GitHub responses.
 */
export function parseRepoPrsAnswer(graphqlOutput: string) {
    return mapObjectValuesSync(
        parseJsonWithShape(graphqlOutput, repoPrsResponseShape).data || {},
        (_alias, repository) => repository || undefined,
    );
}

/**
 * How each PR state reads in the sidebar. Undefined for an open PR, whose status depends on
 * reviews.
 */
const terminalPrStatuses: Readonly<Record<RawPrState, PrStatus | undefined>> = {
    [RawPrState.Open]: undefined,
    [RawPrState.Closed]: PrStatus.Closed,
    [RawPrState.Merged]: PrStatus.Merged,
};

/**
 * Collapse both PR connections into one branch → PR lookup. Open PRs are walked first so a branch
 * that has both an open PR and an older closed one keeps the open one, whatever their update times.
 * Within each list, nodes arrive ordered by `UPDATED_AT` descending and first wins.
 */
export function buildPrsByBranch({
    openNodes,
    terminalNodes,
}: Readonly<{
    openNodes: ReadonlyArray<Readonly<OpenPrNode>>;
    terminalNodes: ReadonlyArray<Readonly<typeof terminalPrNodeShape.runtimeType>>;
}>): Map<string, PrInfo> {
    const cutoff = terminalNodes.length
        ? Date.now() - terminalPrDisplayWindow.milliseconds
        : undefined;
    const map = new Map<string, PrInfo>();
    openNodes.forEach((node) => {
        if (!node.url || !node.headRefName || map.has(node.headRefName)) {
            return;
        }
        map.set(node.headRefName, {
            url: node.url,
            title: node.title,
            baseBranch: node.baseRefName,
            status: terminalPrStatuses[node.state] || toOpenPrStatus(node),
            awaitedReviewers: summarizeAwaitedReviewers(node),
        });
    });
    if (cutoff == undefined) {
        return map;
    }
    terminalNodes.forEach((node) => {
        const status = terminalPrStatuses[node.state];
        if (!node.url || !node.headRefName || map.has(node.headRefName) || !status) {
            return;
        }
        /** Terminal PRs past the window would show a stale "this branch had a PR" marker. */
        const closedAt = maybeCreateFullDate(node.closedAt, utcTimezone);
        if (!closedAt || toTimestamp(closedAt) < cutoff) {
            return;
        }
        map.set(node.headRefName, {
            url: node.url,
            title: node.title,
            baseBranch: node.baseRefName,
            status,
        });
    });
    return map;
}
