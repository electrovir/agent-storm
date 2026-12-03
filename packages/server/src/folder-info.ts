import {
    folderInfoShape,
    ForgeType,
    GitHubPollingDisableReason,
    PaneKind,
    PaneStatus,
    PrStatus,
    WatchModeStatus,
    type FolderInfo,
    type SavedRepo,
    type Settings,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    awaitedFilter,
    awaitedForEach,
    extractErrorMessage,
    filterMap,
    getEnumValues,
    getObjectTypedEntries,
    getOrSetFromMap,
    log,
    mapEnumToObject,
    pickObjectKeys,
    PromiseQueue,
    removeDuplicates,
    wait,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {normalizePath, writeFileAtomically} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {readFile, stat} from 'node:fs/promises';
import {basename} from 'node:path';
import {
    checkValidShape,
    defineShape,
    nullableShape,
    optionalShape,
    parseJsonWithShape,
    tupleShape,
    unknownShape,
} from 'object-shape-tester';
import {loadAppState, updateAppState, type AppState} from './app-state.js';
import {
    applyHeldPrStatus,
    holdPrStatus,
    recordBranchPr,
    repoCacheKey,
    repoPrCache,
} from './branch-prs.js';
import {folderInfoCachePath, githubCachePath} from './file-paths.js';
import {ActivityKind, getActivityLookup} from './folder-activity.js';
import {
    fetchRateLimitResumeAtMs,
    fetchRepoPrs,
    forgetGitInfo,
    getGitInfo,
    getRepoSlug,
    GitHubPollingError,
    listenToGitInfoChanges,
    listWorktreeRootChildren,
    prInfoShape,
    type PrInfo,
    type RepoSlug,
} from './git.js';
import {applyPluginPrStatusOverrides} from './plugin-folder-hooks.js';
import {getFolderPaneStatusLookup, getPaneStatusLookup} from './pty.js';
import {findRequestUser} from './request-user.js';
import {loadSettings} from './settings.js';
import {getUserStore} from './users-database.js';

type PaneStatusLookup = (folder: string, kind: PaneKind) => PaneStatus;
type RepoActivityLookup = (repoPath: string) => number;

const offWatchMode: FolderInfo['watchMode'] = {
    status: WatchModeStatus.Off,
    message: '',
    sessionId: '',
};

/**
 * How long a per-repo PR map is reused before a sweep re-fetches it. Per-repo (not per-branch)
 * caching is what keeps GitHub traffic small: one GraphQL call per unique repo, regardless of how
 * many worktrees the user has against it, and each call costs a GraphQL point against GitHub's
 * hourly limit.
 *
 * Two tiers, because a repo you're working in should notice a new PR quickly and a repo you last
 * touched in March does not:
 *
 * - Hot: the repo has a live pane, or you activated it within {@link recentInteraction}.
 * - Cold: everything else that's still visible in the sidebar.
 *
 * Note that these govern only when a _refresh_ happens. A cached map is served no matter how old it
 * is (see {@link getCachedRepoPrMap}), which is what keeps PR markers on screen for repos that
 * aren't being refreshed at all.
 */
export const hotRepoPrTtl: AnyDuration = {
    minutes: 5,
};
export const coldRepoPrTtl: AnyDuration = {
    minutes: 30,
};

/** How long after the user last activated a repo it still counts as hot. */
const recentInteraction: AnyDuration = {
    minutes: 10,
};

/**
 * Recency window for the sidebar's "Hide Inactive" filter, mirroring `recencyWindow` in
 * `vir-sidebar.element.ts`. A standalone repo outside this window with no live pane isn't rendered
 * while the filter is on, so there's no marker for a PR fetch to feed.
 */
const sidebarRecencyWindow: AnyDuration = {
    days: 7,
};

/** Whether a pane in this state counts as the user working in its repo. */
const livePaneStatuses: Readonly<Record<PaneStatus, boolean>> = {
    [PaneStatus.Busy]: true,
    [PaneStatus.Stalled]: true,
    [PaneStatus.Idle]: true,
    [PaneStatus.Exited]: false,
    [PaneStatus.None]: false,
};

/**
 * Repo paths (the {@link repoActivityKey} group key) that have produced at least one PR at some
 * point. Sticky and persisted: once a repo is known to be a repo the user opens PRs against, it
 * stays eligible for polling even after its last PR ages out of the terminal-PR window.
 *
 * This is what lets the sweep skip plain repos entirely — no worktrees, no PR ever seen means the
 * user doesn't do PR work there and a GraphQL call for it is pure waste. Such a repo re-qualifies
 * the moment it becomes active (a live pane or a fresh activation), which is exactly when its first
 * PR would appear, so the exclusion can't strand a repo forever.
 */
const everHadPrRepoPaths = new Set<string>();

function markRepoHadPr(repoPath: string): void {
    if (!everHadPrRepoPaths.has(repoPath)) {
        everHadPrRepoPaths.add(repoPath);
        persistGithubCache();
    }
}

/** How long polling backs off for each failure when GitHub doesn't say when to resume. */
const autoDisableDurationByReason: Readonly<Record<GitHubPollingDisableReason, AnyDuration>> = {
    /**
     * The primary rate limit resets hourly, so a full hour covers the worst case where we hit the
     * limit right after the previous reset.
     */
    [GitHubPollingDisableReason.RateLimited]: {
        hours: 1,
    },
    /**
     * Auth failures don't auto-recover; the user has to re-run `gh auth login`. Back off long
     * enough that the warning isn't spamming logs, but short enough that the next sweep after they
     * fix it picks it back up.
     */
    [GitHubPollingDisableReason.Unauthenticated]: {
        minutes: 10,
    },
};

/**
 * Auto-disable state for GitHub polling. Set when a GraphQL call surfaces rate-limit or auth
 * failure; GitHub calls are skipped until `disabledUntilMs` elapses. Persisted to the app state so
 * `tsx --watch` restarts during dev don't immediately re-poll GitHub and hit the same rate limit
 * again. The user's explicit `forges.github.disabledGitHubPolling` setting takes precedence either
 * way; this only flips an implicit off-switch.
 */
const githubPollingState: {
    autoDisable:
        | {
              reason: GitHubPollingDisableReason;
              disabledUntilMs: number;
          }
        | undefined;
    rateLimitPauseInFlight: Promise<void> | undefined;
} = {
    autoDisable: undefined,
    rateLimitPauseInFlight: undefined,
};

function isAutoDisabled(): boolean {
    return (
        !!githubPollingState.autoDisable &&
        Date.now() < githubPollingState.autoDisable.disabledUntilMs
    );
}

/** Forgets an auto-disable whose backoff has run out, so the app state stops carrying it. */
async function clearExpiredAutoDisable(): Promise<void> {
    if (githubPollingState.autoDisable && !isAutoDisabled()) {
        githubPollingState.autoDisable = undefined;
        await persistAutoDisable();
    }
}

async function persistAutoDisable(): Promise<void> {
    await updateAppState((state) => {
        const githubPollingAutoDisable = githubPollingState.autoDisable ?? null;
        if (check.deepEquals(state.githubPollingAutoDisable ?? null, githubPollingAutoDisable)) {
            return undefined;
        }
        return {
            ...state,
            githubPollingAutoDisable,
        };
    }).catch((error: unknown) => {
        log.warning(`Failed to save GitHub polling auto-disable: ${extractErrorMessage(error)}`);
    });
}

function loadSavedAutoDisable(state: Readonly<AppState>): void {
    const saved = state.githubPollingAutoDisable;
    if (!saved || Date.now() >= saved.disabledUntilMs) {
        return;
    }
    githubPollingState.autoDisable = {
        reason: saved.reason,
        disabledUntilMs: saved.disabledUntilMs,
    };
    const minutesLeft = Math.max(
        1,
        Math.round(
            convertDuration(
                {
                    milliseconds: saved.disabledUntilMs - Date.now(),
                },
                {
                    minutes: true,
                },
            ).minutes,
        ),
    );
    log.warning(
        `GitHub polling still auto-disabled from prior run (${saved.reason}); ${minutesLeft} min remaining.`,
    );
}

function markAutoDisabled({
    reason,
    message,
    resumeAtMs,
}: Readonly<{
    reason: GitHubPollingDisableReason;
    message: string;
    resumeAtMs: number | undefined;
}>): void {
    const wasDisabled = isAutoDisabled();
    const backoffMs =
        resumeAtMs == undefined
            ? convertDuration(autoDisableDurationByReason[reason], {
                  milliseconds: true,
              }).milliseconds
            : Math.max(0, resumeAtMs - Date.now());
    githubPollingState.autoDisable = {
        reason,
        /**
         * A pause from a reset time GitHub sent outlasts a later guessed one, so the guess can't
         * resume polling early only to hit the limit again.
         */
        disabledUntilMs: Math.max(
            Date.now() + backoffMs,
            (wasDisabled && githubPollingState.autoDisable?.disabledUntilMs) || 0,
        ),
    };
    if (!wasDisabled) {
        const minutes = Math.max(
            1,
            Math.round(
                convertDuration(
                    {
                        milliseconds: backoffMs,
                    },
                    {
                        minutes: true,
                    },
                ).minutes,
            ),
        );
        log.warning(
            `GitHub polling auto-disabled (${reason}); backing off ${minutes} min. ${message}`,
        );
    }
    void persistAutoDisable();
}

function isGitHubPollingDisabled(settings: Readonly<Settings>): boolean {
    return settings.forges[ForgeType.Github].disabledGitHubPolling || isAutoDisabled();
}

/** Undefined unless GitHub calls are paused, as after a rate limit. */
export function readGitHubPause() {
    return githubPollingState.autoDisable && isAutoDisabled()
        ? {
              reason: githubPollingState.autoDisable.reason,
              resumeAtMs: githubPollingState.autoDisable.disabledUntilMs,
          }
        : undefined;
}

/** Pauses GitHub polling until the rate limit a GitHub call outside it hit resets. */
export async function pauseGitHubForRateLimit(message: string) {
    githubPollingState.rateLimitPauseInFlight ||= fetchRateLimitResumeAtMs()
        .then((resumeAtMs) => {
            markAutoDisabled({
                reason: GitHubPollingDisableReason.RateLimited,
                message,
                resumeAtMs,
            });
        })
        .finally(() => {
            githubPollingState.rateLimitPauseInFlight = undefined;
        });
    await githubPollingState.rateLimitPauseInFlight;
}

/**
 * Whether the repo's PR map is older than `refreshTtl`. An `undefined` TTL means "never refresh
 * this repo" (it isn't visible in the sidebar).
 */
function isRepoPrMapDue(slug: Readonly<RepoSlug>, refreshTtl: AnyDuration | undefined) {
    /**
     * Auto-disable is re-checked here rather than trusted from the caller: the per-sweep flag is
     * captured once at sweep start, so a folder that trips auto-disable mid-sweep would otherwise
     * let every later folder in that same sweep hit the API.
     */
    return (
        !isAutoDisabled() &&
        refreshTtl != undefined &&
        Date.now() - (repoPrCache.get(repoCacheKey(slug))?.fetchedAt || 0) >=
            convertDuration(refreshTtl, {
                milliseconds: true,
            }).milliseconds
    );
}

/**
 * The repo's branch → PR lookup, refreshing it first when {@link isRepoPrMapDue}.
 *
 * Whatever is cached is always returned, however stale, and that's deliberate: a marker built from
 * an hour-old fetch is right far more often than no marker at all, and the alternative — returning
 * an empty map whenever a refresh is skipped — is what made PRs vanish from the sidebar for every
 * repo the user wasn't actively running a pane in.
 */
async function getCachedRepoPrMap(
    slug: Readonly<RepoSlug>,
    refreshTtl: AnyDuration | undefined,
): Promise<Map<string, PrInfo>> {
    const key = repoCacheKey(slug);
    if (isRepoPrMapDue(slug, refreshTtl)) {
        /**
         * Folder sweeps can overlap (see {@link refreshFolderInfoNow}), and both would fetch the
         * repo.
         */
        await (repoPrFetchesInFlight.get(key) ||
            refreshRepoPrMaps([
                slug,
            ]));
    }
    return repoPrCache.get(key)?.prsByBranch || new Map<string, PrInfo>();
}

const repoPrFetchesInFlight = new Map<string, Promise<void>>();

/**
 * Fetches the repos' PR maps into the cache together, so GitHub answers them in as few calls as fit
 * in a point each. A repo GitHub doesn't answer keeps its cached map. Branch updates received while
 * the batch is in flight take precedence over the batch's answers for those branches.
 */
function refreshRepoPrMaps(slugs: ReadonlyArray<Readonly<RepoSlug>>) {
    const prsByRepoAtStart = new Map(
        slugs.map((slug) => {
            const key = repoCacheKey(slug);
            return [
                key,
                repoPrCache.get(key)?.prsByBranch,
            ] as const;
        }),
    );
    const fetching = fetchRepoPrs(slugs)
        .then(
            (answers) => {
                prsByRepoAtStart.forEach((before, key) => {
                    const fetched = answers.get(key)?.prsByBranch;
                    const current = repoPrCache.get(key)?.prsByBranch;
                    repoPrCache.set(key, {
                        fetchedAt: Date.now(),
                        prsByBranch:
                            fetched && current && current !== before
                                ? new Map([
                                      ...fetched,
                                      ...Array.from(current).filter(
                                          ([
                                              branchName,
                                              pr,
                                          ]) => {
                                              return pr !== before?.get(branchName);
                                          },
                                      ),
                                  ])
                                : fetched || current || new Map<string, PrInfo>(),
                    });
                });
                persistGithubCache();
            },
            (error: unknown) => {
                if (!(error instanceof GitHubPollingError)) {
                    throw error;
                }
                markAutoDisabled({
                    reason: error.reason,
                    message: error.message,
                    resumeAtMs: error.resumeAtMs,
                });
            },
        )
        .finally(() => {
            prsByRepoAtStart.forEach((_before, key) => repoPrFetchesInFlight.delete(key));
        });
    prsByRepoAtStart.forEach((_before, key) => repoPrFetchesInFlight.set(key, fetching));
    return fetching;
}

/**
 * Refreshes, before the sweep walks its folders, every repo the walk would refresh one folder at a
 * time, so they share GitHub calls instead of spending one each.
 */
async function refreshDueRepoPrMaps({
    targets,
    prRefreshTtlByRepo,
}: Readonly<{
    targets: ReadonlyArray<RefreshTarget>;
    prRefreshTtlByRepo: ReadonlyMap<string, AnyDuration | undefined>;
}>) {
    const lookups = await awaitedBlockingMap(targets, async (target) => {
        const refreshTtl = prRefreshTtlByRepo.get(repoActivityKey(target));
        return {
            slug:
                target.isWorktreeRoot || !refreshTtl ? undefined : await getRepoSlug(target.folder),
            refreshTtl,
        };
    });
    /** Another sweep can fetch an earlier repo while we resolve the remaining remotes. */
    const dueSlugs = filterMap(
        lookups,
        ({slug, refreshTtl}) => {
            return slug &&
                isRepoPrMapDue(slug, refreshTtl) &&
                !repoPrFetchesInFlight.has(repoCacheKey(slug))
                ? slug
                : undefined;
        },
        check.isDefined,
    );
    if (!dueSlugs.length) {
        return;
    }
    try {
        await refreshRepoPrMaps(removeDuplicates(dueSlugs, repoCacheKey));
    } catch (error) {
        log.warning(`Failed to look up PRs: ${extractErrorMessage(error)}`);
    }
}

async function getCachedPrInfo(
    folder: string,
    branch: string | null,
    refreshTtl: AnyDuration | undefined,
): Promise<PrInfo | null> {
    if (!branch) {
        return null;
    }
    const slug = await getRepoSlug(folder);
    if (!slug) {
        return null;
    }
    const cachedPr = (await getCachedRepoPrMap(slug, refreshTtl)).get(branch);
    const pr = cachedPr && applyHeldPrStatus(cachedPr);
    return pr
        ? {
              ...pr,
              status: await applyPluginPrStatusOverrides({
                  prStatus: pr.status,
                  folder,
                  owner: slug.owner,
                  repoName: slug.name,
                  branchName: branch,
                  url: pr.url,
              }),
          }
        : null;
}

const refreshTargetShape = defineShape({
    folder: '',
    parentRepoPath: nullableShape(''),
    createdAtMs: 0,
    isWorktreeRoot: false,
});

type RefreshTarget = typeof refreshTargetShape.runtimeType;

function createFolderLayout(targets: ReadonlyArray<RefreshTarget>) {
    const targetsByNormalizedPath = new Map<string, RefreshTarget>();
    const newestWorktreesByRepo = new Map<string, RefreshTarget>();
    targets.forEach((target) => {
        getOrSetFromMap(targetsByNormalizedPath, normalizePath(target.folder), () => target);
        if (target.parentRepoPath) {
            const repoPath = normalizePath(target.parentRepoPath);
            const newest = newestWorktreesByRepo.get(repoPath);
            if (!newest || target.createdAtMs > newest.createdAtMs) {
                newestWorktreesByRepo.set(repoPath, target);
            }
        }
    });
    return {
        targets,
        targetsByNormalizedPath,
        newestWorktreesByRepo,
    };
}

/**
 * Filesystem creation time, used by the sidebar's "Sort by date" option. `birthtimeMs` is 0 on
 * filesystems that don't record a creation time (notably older Linux ext4), so fall back to the
 * inode-change time, which for a freshly created directory is effectively its creation time. `0`
 * when the folder can't be stat'd, e.g. a configured repo whose directory was deleted.
 */
async function getCreatedAtMs(folder: string): Promise<number> {
    try {
        const stats = await stat(folder);
        return stats.birthtimeMs || stats.ctimeMs;
    } catch {
        return 0;
    }
}

async function enumerateTargets({
    repos,
}: Readonly<{
    repos: ReadonlyArray<Readonly<Pick<SavedRepo, 'path'>>>;
}>): Promise<RefreshTarget[]> {
    const perRepo = await Promise.all(
        repos.map(async (repo): Promise<RefreshTarget[]> => {
            const [
                children,
                createdAtMs,
            ] = await Promise.all([
                listWorktreeRootChildren(repo.path),
                getCreatedAtMs(repo.path),
            ]);
            const rootTarget: RefreshTarget = {
                folder: repo.path,
                parentRepoPath: null,
                createdAtMs,
                isWorktreeRoot: !!children,
            };
            if (!children) {
                return [
                    rootTarget,
                ];
            }
            return [
                rootTarget,
                ...(await Promise.all(
                    children.map(async (child): Promise<RefreshTarget> => {
                        return {
                            folder: child,
                            parentRepoPath: repo.path,
                            createdAtMs: await getCreatedAtMs(child),
                            isWorktreeRoot: false,
                        };
                    }),
                )),
            ];
        }),
    );
    return perRepo.flat();
}

function toFolderPrFields(pr: Readonly<PrInfo> | null) {
    return {
        prUrl: pr?.url || null,
        prBaseBranch: pr?.baseBranch || null,
        prStatus: pr?.status || PrStatus.None,
        prAwaitedReviewerCount: pr?.awaitedReviewerCount,
    };
}

async function buildFolderInfo({
    target,
    statusLookup,
    prRefreshTtl,
}: Readonly<{
    target: RefreshTarget;
    statusLookup: PaneStatusLookup;
    prRefreshTtl: AnyDuration | undefined;
}>) {
    const requestId = ++refreshState.latestFolderInfoRequestId;
    const git = await getGitInfo(target.folder);
    const pr = target.isWorktreeRoot
        ? null
        : await getCachedPrInfo(target.folder, git.branch, prRefreshTtl);
    if (pr) {
        markRepoHadPr(repoActivityKey(target));
    }
    return {
        requestId,
        info: {
            ...placeholderFolderInfo(target),
            branch: git.branch,
            git: {
                dirty: git.dirty,
                notPushed: git.notPushed,
            },
            ...toFolderPrFields(pr),
            panes: mapEnumToObject(PaneKind, (kind) => statusLookup(target.folder, kind)),
        } satisfies FolderInfo,
    };
}

/**
 * Last-known FolderInfo per folder path. The `/folders` endpoint returns a snapshot of this map;
 * the background loop below is the only thing that writes to it. Frontend polling NEVER triggers a
 * refresh — it just reads whatever is here. Order is preserved in insertion-time order, which is
 * the iteration order of the saved repos + their worktree children, so consumers can render without
 * re-sorting.
 */
const cache = new Map<string, FolderInfo>();
const publishedFolderInfoRequestIdByPath = new Map<string, number>();
/**
 * Mutable module-level state for the refresh loop. Kept on a single object so we can avoid `let`
 * for each field. `layout.targets` is the most recent enumeration result; the endpoint walks it to
 * emit folders in saved-repo order, falling back to a git-less placeholder for any target the
 * background sweep hasn't refreshed yet. `loopStarted` guards `startFolderInfoRefreshLoop` against
 * being called twice.
 */
const refreshState: {
    layout: ReturnType<typeof createFolderLayout>;
    latestLayoutRequestId: number;
    publishedLayoutRequestId: number;
    latestFolderInfoRequestId: number;
    loopStarted: boolean;
    /** Whether `cache` changed since it was last written to disk. */
    hasUnsavedChanges: boolean;
    /** The folder the sweep is rebuilding, which needs no separate rebuild for its git changes. */
    sweepingFolder: string | undefined;
} = {
    layout: createFolderLayout([]),
    latestLayoutRequestId: 0,
    publishedLayoutRequestId: 0,
    latestFolderInfoRequestId: 0,
    loopStarted: false,
    hasUnsavedChanges: false,
    sweepingFolder: undefined,
};

/** When each folder's git state was last read, which is what spaces out refreshes of idle folders. */
const lastRefreshedAtMsByFolder = new Map<string, number>();

/**
 * Synthesize a FolderInfo with the bits we can know without running git or talking to the daemon.
 * Used by `getCachedFolders` so the sidebar can render every configured folder immediately on first
 * load; git/PR/pane fields pop in as the background sweep fills the cache.
 */
function placeholderFolderInfo(target: RefreshTarget) {
    return {
        path: target.folder,
        name: basename(target.folder),
        parentRepoPath: target.parentRepoPath,
        createdAtMs: target.createdAtMs,
        isWorktreeRoot: target.isWorktreeRoot,
        branch: null,
        git: {
            dirty: false,
            notPushed: false,
        },
        prUrl: null,
        prStatus: PrStatus.None,
        /** Filled by the live overlay in {@link getCachedFolders}, not baked into the sweep's cache. */
        sessionStatuses: [],
        lastActivityAtMs: 0,
        /** Filled by the `/folders` endpoint, not baked into the sweep's cache. */
        watchMode: offWatchMode,
    };
}

function findTargetByNormalizedPath(normalizedFolder: string) {
    return refreshState.layout.targetsByNormalizedPath.get(normalizedFolder);
}

/**
 * The repo `folder` is a worktree of, per the last sweep. Undefined for a repo or an unknown
 * folder.
 */
export function findParentRepoPath(folder: string) {
    return findTargetByNormalizedPath(normalizePath(folder))?.parentRepoPath || undefined;
}

export function findFolderRepoPath(folder: string) {
    const normalizedFolder = normalizePath(folder);
    const target = findTargetByNormalizedPath(normalizedFolder);
    if (!target) {
        return undefined;
    }
    return target.parentRepoPath ? normalizePath(target.parentRepoPath) : normalizedFolder;
}

export function resolveCheckoutPath(folder: string) {
    const normalizedFolder = normalizePath(folder);
    if (!findTargetByNormalizedPath(normalizedFolder)?.isWorktreeRoot) {
        return normalizedFolder;
    }
    return (
        refreshState.layout.newestWorktreesByRepo.get(normalizedFolder)?.folder || normalizedFolder
    );
}

export function listFolderPrStatuses() {
    return refreshState.layout.targets.map(({folder}) => {
        const info = cache.get(folder);
        return info
            ? pickObjectKeys(info, [
                  'path',
                  'prUrl',
                  'prStatus',
              ])
            : {
                  path: folder,
                  prUrl: null,
                  prStatus: PrStatus.None,
              };
    });
}

/**
 * Pane status changes (Busy ↔ Idle) need to surface within a frontend poll, not within the slow
 * git-driven sweep cycle. Overlay live statuses from the daemon (briefly cached in
 * `getPaneStatusLookup`) on top of the cached FolderInfo so the sidebar's loader icon flips within
 * about one poll interval of the pane going busy, instead of waiting for the next sweep to bake the
 * new status into the cache.
 */
export async function getCachedFolders(): Promise<FolderInfo[]> {
    if (!refreshState.layout.targets.length) {
        return [];
    }
    const paneStatusLookup = await getFolderPaneStatusLookup();
    const activityLookup = getActivityLookup({
        user: findRequestUser(),
        kind: ActivityKind.Folder,
        fallbackKind: ActivityKind.Repo,
    });
    return refreshState.layout.targets.map((target) => {
        const base = cache.get(target.folder) || placeholderFolderInfo(target);
        return {
            ...base,
            ...paneStatusLookup(target.folder),
            /**
             * Overlaid like `sessionStatuses` rather than baked into the sweep's cache: a keystroke
             * has to move the sidebar's activity sort within a poll, not within a sweep. Each
             * account sees its own.
             */
            lastActivityAtMs: activityLookup(target.folder),
        };
    });
}

/**
 * Folder-info cache file. Entries are left loose here and checked one by one against
 * {@link folderInfoShape} so a schema change (renamed/added field) drops only the stale entries
 * instead of poisoning the `/folders` response; the next sweep refills them.
 */
const persistedCacheShape = defineShape({
    targets: [
        unknownShape(),
    ],
    entries: [
        tupleShape('', unknownShape()),
    ],
});

/** GitHub cache file. PRs are checked one by one against {@link prInfoShape}, like the folder cache. */
const persistedGithubCacheShape = defineShape({
    repos: [
        tupleShape('', {
            fetchedAt: 0,
            prs: [
                tupleShape('', unknownShape()),
            ],
        }),
    ],
    /** Repo paths from {@link everHadPrRepoPaths}. */
    everHadPr: optionalShape(['']),
});

/**
 * Serializes each cache file's writes so a slow write can't land after, and overwrite, a newer
 * snapshot. Each snapshot is captured synchronously when the write is requested.
 */
const persistQueue = new PromiseQueue();
const lastSavedContentsByPath = new Map<string, string>();

function persistJson(path: string, snapshot: unknown): void {
    const contents = JSON.stringify(snapshot);
    void persistQueue
        .add(async () => {
            if (lastSavedContentsByPath.get(path) === contents) {
                return;
            }
            await writeFileAtomically({
                path,
                contents,
            });
            lastSavedContentsByPath.set(path, contents);
        })
        .catch((error: unknown) => {
            /** Best-effort: losing a write just means a cold restart. */
            log.warning(`Failed to write ${basename(path)}: ${extractErrorMessage(error)}`);
        });
}

function persistCache(): void {
    persistJson(folderInfoCachePath, {
        targets: [...refreshState.layout.targets],
        entries: Array.from(cache.entries()),
    } satisfies typeof persistedCacheShape.runtimeType);
}

/** Reads a cache file, or undefined when it's missing or no longer matches `shape`. */
async function readPersistedJson<
    const SpecificShape extends Parameters<typeof parseJsonWithShape>[1],
>(path: string, shape: SpecificShape): Promise<SpecificShape['runtimeType'] | undefined> {
    const contents = await readFile(path, 'utf8').catch(() => undefined);
    try {
        return contents ? parseJsonWithShape(contents, shape) : undefined;
    } catch (error) {
        log.warning(
            `Ignoring unreadable ${basename(path)}; the live sweep rebuilds it: ${extractErrorMessage(error)}`,
        );
        return undefined;
    }
}

async function loadPersistedCache(): Promise<void> {
    const persisted = await readPersistedJson(folderInfoCachePath, persistedCacheShape);
    if (!persisted) {
        return;
    }
    refreshState.layout = createFolderLayout(
        persisted.targets.filter((target) => {
            return checkValidShape(target, refreshTargetShape);
        }),
    );
    persisted.entries.forEach(
        ([
            path,
            info,
        ]) => {
            if (!checkValidShape(info, folderInfoShape)) {
                return;
            }
            cache.set(path, info);
            /**
             * Seed the eligibility set from last session's markers. Without this, upgrading into
             * the eligibility rule would make every repo whose PRs are already known ineligible
             * until something made it active again.
             */
            if (info.prUrl) {
                everHadPrRepoPaths.add(info.parentRepoPath || info.path);
            }
        },
    );
}

function persistGithubCache(): void {
    persistJson(githubCachePath, {
        repos: Array.from(
            repoPrCache.entries(),
            ([
                key,
                entry,
            ]) => {
                return [
                    key,
                    {
                        fetchedAt: entry.fetchedAt,
                        prs: Array.from(entry.prsByBranch.entries()),
                    },
                ] as const;
            },
        ),
        everHadPr: Array.from(everHadPrRepoPaths),
    } satisfies typeof persistedGithubCacheShape.runtimeType);
}

async function loadPersistedGithubCache(): Promise<void> {
    const persisted = await readPersistedJson(githubCachePath, persistedGithubCacheShape);
    if (!persisted) {
        return;
    }
    persisted.repos.forEach(
        ([
            savedKey,
            entry,
        ]) => {
            const key = repoCacheKey(savedKey);
            const previous = repoPrCache.get(key);
            if (previous && previous.fetchedAt > entry.fetchedAt) {
                return;
            }
            /**
             * Age is deliberately not checked. `fetchedAt` is carried through as-is so the TTL
             * tiers schedule a refresh, and until that refresh lands the sidebar shows last
             * session's PR markers instead of nothing.
             */
            repoPrCache.set(key, {
                fetchedAt: entry.fetchedAt,
                prsByBranch: new Map([
                    ...(previous?.fetchedAt === entry.fetchedAt ? previous.prsByBranch : []),
                    ...entry.prs.filter(
                        (
                            prEntry,
                        ): prEntry is [
                            string,
                            PrInfo,
                        ] => checkValidShape(prEntry[1], prInfoShape),
                    ),
                ]),
            });
        },
    );
    (persisted.everHadPr || []).forEach((repoPath) => {
        everHadPrRepoPaths.add(repoPath);
    });
}

/**
 * Pause between consecutive folder refreshes within a sweep. Each folder costs a `git status`, plus
 * a `rev-list` when the branch has no upstream; spreading them out keeps the backend from pegging a
 * core when the user has many configured repos.
 */
const perFolderDelay: AnyDuration = {
    milliseconds: 100,
};
/**
 * Idle pause after each complete sweep. Short enough that the sidebar's `*` / `+` markers reflect
 * dirty / not pushed state soon after git activity in a folder being worked in. PR fetches
 * piggy-back on this sweep but are gated by {@link hotRepoPrTtl} / {@link coldRepoPrTtl}, so a faster
 * sweep does not mean more GitHub traffic.
 */
const sweepIdle: AnyDuration = {
    seconds: 5,
};

/**
 * How often a sweep re-reads a folder nobody is working in. Only something outside agent-storm (an
 * editor, another terminal) changes such a folder, so its markers may lag a little in exchange for
 * not running git in every configured folder on every sweep.
 */
const idleFolderRefreshInterval: AnyDuration = {
    minutes: 2,
};

/**
 * Whether a sweep re-reads this folder's git state: always for a folder never read yet, one with a
 * live pane, or one typed in or activated recently, and otherwise once
 * {@link idleFolderRefreshInterval} has passed. Exported for tests.
 */
export function isFolderRefreshDue({
    target,
    statusLookup,
    repoActivityLookup,
    folderActivityAtMs,
    lastRefreshedAtMs,
    nowMs,
}: Readonly<{
    target: RefreshTarget;
    statusLookup: PaneStatusLookup;
    repoActivityLookup: RepoActivityLookup;
    folderActivityAtMs: number;
    lastRefreshedAtMs: number | undefined;
    nowMs: number;
}>) {
    if (lastRefreshedAtMs == undefined) {
        return true;
    }
    const hasLivePane = getEnumValues(PaneKind).some(
        (kind) => livePaneStatuses[statusLookup(target.folder, kind)],
    );
    const lastInteractedAtMs = repoActivityLookup(repoActivityKey(target));
    return (
        hasLivePane ||
        nowMs - Math.max(folderActivityAtMs, lastInteractedAtMs) <
            convertDuration(recentInteraction, {
                milliseconds: true,
            }).milliseconds ||
        nowMs - lastRefreshedAtMs >=
            convertDuration(idleFolderRefreshInterval, {
                milliseconds: true,
            }).milliseconds
    );
}

/**
 * The last refresh error logged per folder, so a repo that keeps failing logs once rather than on
 * every sweep.
 */
const loggedRefreshErrors = new Map<string, string>();

const newFolderPrListeners = new Set<(info: Readonly<FolderInfo>) => void>();

/**
 * Calls `listener` when a sweep finds a PR on a folder whose previous sweep found none. A folder's
 * first sweep never counts, so a newly added folder whose branch already has a PR doesn't trigger
 * it. Returns a function that stops listening.
 */
export function listenToNewFolderPrs(listener: (info: Readonly<FolderInfo>) => void) {
    newFolderPrListeners.add(listener);
    return () => {
        newFolderPrListeners.delete(listener);
    };
}

const folderPrChangeListeners = new Set<(info: Readonly<FolderInfo>) => void>();

/**
 * Calls `listener` whenever a folder's PR or PR status changes, from a sweep or from a PR status
 * learned elsewhere. A folder's first read never counts. Returns a function that stops listening.
 */
export function listenToFolderPrChanges(listener: (info: Readonly<FolderInfo>) => void) {
    folderPrChangeListeners.add(listener);
    return () => {
        folderPrChangeListeners.delete(listener);
    };
}

async function refreshOnce({
    target,
    statusLookup,
    prRefreshTtl,
}: Readonly<{
    target: RefreshTarget;
    statusLookup: PaneStatusLookup;
    prRefreshTtl: AnyDuration | undefined;
}>): Promise<void> {
    /** Stamped up front so a failing folder waits like any other instead of retrying every sweep. */
    lastRefreshedAtMsByFolder.set(target.folder, Date.now());
    refreshState.sweepingFolder = target.folder;
    try {
        storeFolderInfo(
            /**
             * A hung filesystem leaves git stuck in the kernel, where even a kill can't end it, and
             * waiting on it would stall the refresh of every folder after this one.
             */
            await wrapPromiseInTimeout(
                {
                    seconds: 20,
                },
                buildFolderInfo({
                    target,
                    statusLookup,
                    prRefreshTtl,
                }),
                `Reading ${target.folder} took too long.`,
            ),
        );
        loggedRefreshErrors.delete(target.folder);
    } catch (error) {
        /** Swallowed so one bad repo doesn't stop the sweep. */
        const message = extractErrorMessage(error);
        if (loggedRefreshErrors.get(target.folder) !== message) {
            loggedRefreshErrors.set(target.folder, message);
            log.warning(`Failed to refresh ${target.folder}: ${message}`);
        }
    } finally {
        refreshState.sweepingFolder = undefined;
    }
}

function storeFolderInfo({info, requestId}: Readonly<Awaited<ReturnType<typeof buildFolderInfo>>>) {
    if (requestId < (publishedFolderInfoRequestIdByPath.get(info.path) ?? 0)) {
        return;
    }
    /** A read that matches the cache can supersede a pending plugin lookup. */
    publishedFolderInfoRequestIdByPath.set(info.path, requestId);
    const previous = cache.get(info.path);
    if (!check.deepEquals(previous, info)) {
        cache.set(info.path, info);
        refreshState.hasUnsavedChanges = true;
    }
    if (previous && !previous.prUrl && info.prUrl) {
        newFolderPrListeners.forEach((listener) => listener(info));
    }
    if (previous && (previous.prUrl !== info.prUrl || previous.prStatus !== info.prStatus)) {
        folderPrChangeListeners.forEach((listener) => listener(info));
    }
}

/** Rebuilds a known folder from Git, cached PRs, and the pane statuses already shown. */
async function refreshCachedFolderInfo(folder: string) {
    const target = refreshState.layout.targetsByNormalizedPath.get(folder);
    const previous = target && cache.get(target.folder);
    if (!target || !previous) {
        return;
    }
    try {
        storeFolderInfo(
            await buildFolderInfo({
                target,
                statusLookup(_folder, kind) {
                    return previous.panes[kind];
                },
                prRefreshTtl: undefined,
            }),
        );
    } catch (error) {
        log.warning(`Failed to update ${folder}: ${extractErrorMessage(error)}`);
    }
}

/**
 * Shows a PR's new status in the sidebar right away, for a change agent-storm made itself (like a
 * merge) that the repo's next GitHub lookup would otherwise take a while to see.
 */
export async function recordFolderPrStatus({
    folder,
    slug,
    branchName,
    prInfo,
}: Readonly<{
    folder: string;
    slug: Readonly<RepoSlug>;
    branchName: string;
    prInfo: Readonly<PrInfo>;
}>) {
    recordBranchPr({
        ...slug,
        branchName,
        prInfo,
    });
    persistGithubCache();
    await refreshCachedFolderInfo(folder);
}

/**
 * {@link holdPrStatus}, then rebuilds every sidebar folder showing that PR so the next folder poll
 * has it.
 */
export async function holdFolderPrStatus(
    params: Readonly<{
        url: string;
        status: PrStatus | undefined;
    }>,
) {
    holdPrStatus(params);
    await Promise.all(
        Array.from(cache.values())
            .filter((info) => info.prUrl === params.url)
            .map((info) => refreshCachedFolderInfo(normalizePath(info.path))),
    );
}

/**
 * Records a branch's PR found outside its repo's own lookup, like by the Review tab's PR lists, and
 * rebuilds every sidebar folder on that branch with stale PR fields. Without the rebuild, an idle
 * worktree's sidebar entry, and the {@link listenToNewFolderPrs} listeners watch mode starts from,
 * wait for the sweep's next read of that folder.
 */
export async function recordFoldersBranchPr(
    params: Readonly<
        RepoSlug & {
            branchName: string;
            prInfo: Readonly<PrInfo>;
        }
    >,
) {
    const key = repoCacheKey(params);
    const prFields = getObjectTypedEntries(
        toFolderPrFields(applyHeldPrStatus(recordBranchPr(params))),
    );
    const folders = await awaitedFilter(
        Array.from(cache.values()).filter((info) => {
            return (
                info.branch === params.branchName &&
                prFields.some(
                    ([
                        field,
                        value,
                    ]) => info[field] !== value,
                )
            );
        }),
        async (info) => {
            const slug = await getRepoSlug(info.path);
            return !!slug && repoCacheKey(slug) === key;
        },
    );
    await Promise.all(folders.map((info) => refreshCachedFolderInfo(normalizePath(info.path))));
}

/**
 * Group key used to decide whether a repo "has an active pane". All worktrees of a given repo, plus
 * the worktree-root entry itself, share the same key — `parentRepoPath` when the target is a
 * worktree child, or the target's own path when it's the repo entry. Activity on any one folder
 * unlocks the GraphQL fetch for the whole group.
 */
function repoActivityKey(target: RefreshTarget): string {
    return target.parentRepoPath || target.folder;
}

/**
 * Decide, per repo, how stale its PR map may get before a sweep re-fetches it — or `undefined` for
 * "never re-fetch this one".
 *
 * A repo earns a GraphQL call only if one of three things is true:
 *
 * 1. It's active — a live AI/Shell pane, or activated within {@link recentInteraction}. This is the
 *    server-side stand-in for "the folder the user has selected", which the backend can't see
 *    directly (the selection lives in the frontend URL).
 * 2. It has worktrees, meaning the group is a worktree-root and its children. Worktree-per-branch is
 *    the PR workflow, so these always qualify.
 * 3. It has produced a PR before — see {@link everHadPrRepoPaths}.
 *
 * A plain repo with no worktrees that has never shown a PR is skipped entirely. Nothing about it
 * would ever render a PR marker, so the call would only spend rate limit.
 *
 * On top of eligibility, a repo the sidebar isn't rendering is skipped too. That mirrors the "Hide
 * Inactive" rule (`filterByRecency` in `vir-sidebar.element.ts`) and reads the same inputs, all of
 * which are already server-side. The sidebar's search box is deliberately ignored — it's transient,
 * and it only ever widens what's on screen.
 *
 * Exported for tests.
 */
export function computeRepoPrRefreshTtlByRepo({
    targets,
    statusLookup,
    repoActivityLookup,
    onlyShowRecent,
    everHadPrPaths,
    nowMs,
}: Readonly<{
    targets: ReadonlyArray<RefreshTarget>;
    statusLookup: PaneStatusLookup;
    repoActivityLookup: RepoActivityLookup;
    /** Whether every account hides inactive repos. */
    onlyShowRecent: boolean;
    everHadPrPaths: ReadonlySet<string>;
    nowMs: number;
}>): Map<string, AnyDuration | undefined> {
    return new Map(
        Array.from(
            Map.groupBy(targets, repoActivityKey),
            ([
                key,
                groupTargets,
            ]) => {
                const hasLivePane = groupTargets.some((target) => {
                    return getEnumValues(PaneKind).some(
                        (kind) => livePaneStatuses[statusLookup(target.folder, kind)],
                    );
                });
                const isWorktreeGroup = groupTargets.some(
                    (target) => target.isWorktreeRoot || !!target.parentRepoPath,
                );
                const msSinceInteraction = nowMs - repoActivityLookup(key);
                const isActive =
                    hasLivePane ||
                    msSinceInteraction <
                        convertDuration(recentInteraction, {
                            milliseconds: true,
                        }).milliseconds;
                const isEligible = isActive || isWorktreeGroup || everHadPrPaths.has(key);
                const isVisible =
                    !onlyShowRecent ||
                    isWorktreeGroup ||
                    hasLivePane ||
                    msSinceInteraction <
                        convertDuration(sidebarRecencyWindow, {
                            milliseconds: true,
                        }).milliseconds;
                if (!isEligible || !isVisible) {
                    return [
                        key,
                        undefined,
                    ];
                }
                return [
                    key,
                    isActive ? hotRepoPrTtl : coldRepoPrTtl,
                ];
            },
        ),
    );
}

async function prepareSweep() {
    const requestId = ++refreshState.latestLayoutRequestId;
    const [
        settings,
        appState,
        onlyShowRecent,
    ] = await Promise.all([
        loadSettings().catch(() => undefined),
        loadAppState().catch(() => undefined),
        /** A repo is off screen only when no account's sidebar shows it. */
        getUserStore()
            .then((userStore) => userStore.doAllActiveUsersOnlyShowRecent())
            .catch(() => false),
    ]);
    if (!settings || !appState) {
        return undefined;
    }
    const targets = await enumerateTargets(appState);
    /** A pending refresh can fail, so only a published layout supersedes this read. */
    if (requestId < refreshState.publishedLayoutRequestId) {
        return undefined;
    }
    refreshState.publishedLayoutRequestId = requestId;
    const haveTargetsChanged = !check.deepEquals(refreshState.layout.targets, targets);
    /**
     * Publish the target list before the slow per-folder loop runs so `/folders` can return
     * placeholders for every configured folder immediately, without waiting for git to finish.
     */
    if (haveTargetsChanged) {
        refreshState.layout = createFolderLayout(targets);
    }
    return {
        settings,
        onlyShowRecent,
        /** Every account's activity, since the sweep refreshes what any of them shows. */
        readRepoActivity: getActivityLookup({
            user: undefined,
            kind: ActivityKind.Repo,
        }),
        targets,
        haveTargetsChanged,
    };
}

async function runSweep() {
    const sweep = await prepareSweep();
    if (!sweep) {
        return;
    }
    if (sweep.haveTargetsChanged) {
        persistCache();
    }
    await refreshSweepFolders(sweep);
}

async function refreshSweepFolders({
    settings,
    onlyShowRecent,
    readRepoActivity,
    targets,
}: Readonly<NonNullable<Awaited<ReturnType<typeof prepareSweep>>>>) {
    await clearExpiredAutoDisable();
    if (!targets.length) {
        pruneAndPersistFolderCache();
        return;
    }
    const statusLookup = await getPaneStatusLookup();
    const disabledGitHubPolling = isGitHubPollingDisabled(settings);
    const repoActivityByPath = new Map<string, number>();
    function repoActivityLookup(repoPath: string) {
        return getOrSetFromMap(repoActivityByPath, repoPath, () => readRepoActivity(repoPath));
    }
    const prScheduleAtMs = disabledGitHubPolling ? undefined : Date.now();
    const activityLookup = getActivityLookup({
        user: undefined,
        kind: ActivityKind.Folder,
    });
    const dueTargets = targets.filter((target) => {
        return isFolderRefreshDue({
            target,
            statusLookup,
            repoActivityLookup,
            folderActivityAtMs: activityLookup(target.folder),
            lastRefreshedAtMs: lastRefreshedAtMsByFolder.get(target.folder),
            nowMs: Date.now(),
        });
    });
    function findTargetsInDueRepos() {
        if (dueTargets.length === targets.length) {
            return targets;
        }
        const dueRepoPaths = new Set(dueTargets.map(repoActivityKey));
        return targets.filter((target) => dueRepoPaths.has(repoActivityKey(target)));
    }
    /**
     * Snapshot each repo's PR refresh interval at sweep start. Whatever is already cached is served
     * regardless; this only decides which repos spend a GraphQL call this time around.
     */
    const prRefreshTtlByRepo =
        prScheduleAtMs != undefined && dueTargets.length
            ? computeRepoPrRefreshTtlByRepo({
                  targets: findTargetsInDueRepos(),
                  statusLookup,
                  repoActivityLookup,
                  onlyShowRecent,
                  everHadPrPaths: everHadPrRepoPaths,
                  nowMs: prScheduleAtMs,
              })
            : undefined;
    if (prRefreshTtlByRepo) {
        await refreshDueRepoPrMaps({
            targets: dueTargets,
            prRefreshTtlByRepo,
        });
    }
    /**
     * Sequential on purpose: parallel refresh is what created the original 100% CPU problem.
     * `awaitedForEach` awaits each callback before invoking the next, so subprocess pressure stays
     * at one folder at a time.
     */
    await awaitedForEach(dueTargets, async (target) => {
        await refreshOnce({
            target,
            statusLookup,
            /** Disabled polling still serves the cached PRs. It only skips fetching new ones. */
            prRefreshTtl: prRefreshTtlByRepo?.get(repoActivityKey(target)),
        });
        await wait(perFolderDelay);
    });
    pruneAndPersistFolderCache();
}

function pruneAndPersistFolderCache() {
    /** An overlapping sweep can publish a changed worktree layout during the folder reads. */
    const stale = Array.from(cache.keys()).filter((path) => {
        return !refreshState.layout.targetsByNormalizedPath.has(normalizePath(path));
    });
    stale.forEach((path) => {
        cache.delete(path);
        publishedFolderInfoRequestIdByPath.delete(path);
        lastRefreshedAtMsByFolder.delete(path);
        forgetGitInfo(path);
    });
    /** Once per sweep rather than per folder: each write is the whole cache. */
    if (stale.length > 0 || refreshState.hasUnsavedChanges) {
        refreshState.hasUnsavedChanges = false;
        persistCache();
    }
}

/**
 * Re-enumerate targets right now and kick off a fresh sweep, in addition to (not replacing) the
 * scheduled background loop. The returned promise resolves once `refreshState.layout.targets`
 * reflects the new layout, so by the time this returns the next `/folders` call will see new
 * folders as placeholders. Git/PR fields fill in via the background sweep started here, which may
 * overlap with an already-scheduled sweep — that's fine: cache writes are last-write-wins,
 * `persistCache` chains its writes, and the duplicate per-folder git work is cheap. Endpoints that
 * mutate the worktree layout (create/delete) call this so the UI updates within one poll instead of
 * waiting up to a full sweep cycle.
 */
export async function refreshFolderInfoNow(): Promise<void> {
    const sweep = await prepareSweep();
    if (!sweep) {
        return;
    }
    persistCache();
    void refreshSweepFolders(sweep).catch(logSweepFailure);
}

/** Never let a sweep failure crash the process or end the loop; the next sweep tries again. */
function logSweepFailure(error: unknown): void {
    log.warning(`Folder sweep failed: ${extractErrorMessage(error)}`);
}

/**
 * Schedules the next sweep {@link sweepIdle} after the current one finishes. Recursive `setTimeout`
 * rather than `setInterval` so sweeps never overlap if one runs long.
 */
function scheduleNextSweep(): void {
    setTimeout(
        () => {
            runSweep().catch(logSweepFailure).finally(scheduleNextSweep);
        },
        convertDuration(sweepIdle, {
            milliseconds: true,
        }).milliseconds,
    );
}

/**
 * Load any previously-persisted cache from disk, then kick off the never-ending background refresh
 * loop. Safe to call multiple times; only the first call has any effect. Each sweep walks every
 * configured folder in serial, refreshing one at a time, then idles before starting the next sweep.
 * Callers should `await` this before serving requests so the first `/folders` call sees
 * last-session data rather than an empty list.
 */
export async function startFolderInfoRefreshLoop(): Promise<void> {
    if (refreshState.loopStarted) {
        return;
    }
    refreshState.loopStarted = true;
    const [
        initialState,
    ] = await Promise.all([
        loadAppState().catch(() => undefined),
        loadPersistedCache(),
        loadPersistedGithubCache(),
    ]);
    if (initialState) {
        loadSavedAutoDisable(initialState);
    }
    listenToGitInfoChanges(async ({folder}) => {
        if (refreshState.sweepingFolder && normalizePath(refreshState.sweepingFolder) === folder) {
            return;
        }
        await refreshCachedFolderInfo(folder);
    });
    runSweep().catch(logSweepFailure).finally(scheduleNextSweep);
}
