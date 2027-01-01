// cspell:words numstat objectname unstaging pathspec pathspecs nowarn unidiff apng docx dylib filemode flac heic heif mkv odp ods odt pptx pyc sqlite tgz tiff ttf woff xlsx

import {
    GitDiffSide,
    GitFileChange,
    maxDiffFileBytes,
    maxDiffFileLines,
    maxDiffImageBytes,
    type PluginCallRequest,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    awaitedForEach,
    ensureError,
    extractErrorMessage,
    extractExtension,
    filterMap,
    retry,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {
    assertFolderTrusted,
    createNulRecordReader,
    extractCommandStderr,
    gitTimeout,
    hasErrorCode,
    readFolderGitEnv,
    runCommand,
} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {execFile} from 'node:child_process';
import {
    constants as fileSystemConstants,
    lstat,
    open,
    readlink,
    realpath,
    rm,
} from 'node:fs/promises';
import {dirname, isAbsolute, relative, resolve} from 'node:path';
import {buffer as readStreamBuffer} from 'node:stream/consumers';
import {finished} from 'node:stream/promises';
import {promisify} from 'node:util';
import {type diffApi, type GitDiffStatus} from '../diff-api.js';

/**
 * Buffer ceiling for these git calls. `git show` of a single blob is bounded by
 * {@link maxDiffFileBytes}. The status and numstat calls grow with the number of changed files and
 * can exceed Node's default buffer.
 */
const gitMaxBuffer = maxDiffFileBytes * 4;
const gitCommitPattern = /^[0-9a-f]+$/;

/**
 * How many leading bytes get scanned for a NUL when deciding whether a file is binary. Same
 * heuristic git uses — a text file has no NUL in its first block.
 */
const binarySniffBytes = 8000;

const newlineByte = 0x0a;
const emptyFileBuffer = Buffer.alloc(0);

/** Unified-diff context lines emitted on each side of a staged or unstaged hunk. */
const hunkContextLines = 3;

/** Fallback file mode for the `new file` / `deleted file` patch headers. */
const defaultFileMode = '100644';

async function runGitText(
    folder: string,
    args: ReadonlyArray<string>,
    {
        env,
        stdin,
    }: Readonly<
        PartialWithUndefined<{
            env: Readonly<NodeJS.ProcessEnv>;
            stdin: string;
        }>
    > = {},
) {
    const result = await runCommand('git', [...args], {
        stdin,
        cwd: folder,
        maxBuffer: gitMaxBuffer,
        env: env || (await readFolderGitEnv(folder)),
        timeout: gitTimeout,
    }).catch(() => undefined);
    return result?.stdout;
}

/**
 * Run a git command that is expected to succeed, surfacing git's own stderr on failure. Used for
 * the index-mutating calls, where a silent no-op would leave the user staring at an unchanged pane
 * with no explanation.
 *
 * Retried while `index.lock` is held: any other git process in the checkout (an agent's or an
 * editor's `git status`) holds it for the moment its own call takes, and a write that hits it fails
 * without changing anything.
 *
 * Refused in a folder that isn't trusted: writing the index runs its filter drivers, and with them
 * turned off, Git LFS files would be staged whole instead of as pointers.
 */
async function runGitOrThrow(
    folder: string,
    args: ReadonlyArray<string>,
    stdin?: string | undefined,
): Promise<void> {
    await assertFolderTrusted(folder);
    const failure = await retry(
        10,
        async () => {
            const stderr = await runCommand('git', [...args], {
                cwd: folder,
                maxBuffer: gitMaxBuffer,
                stdin,
                timeout: gitTimeout,
            }).then(
                () => undefined,
                (error: unknown) => extractCommandStderr(error),
            );
            /** Thrown only so `retry` tries again; every other failure is returned as final. */
            if (stderr?.includes('index.lock')) {
                throw new Error(stderr);
            }
            return stderr;
        },
        {
            interval: {
                milliseconds: 100,
            },
        },
    ).catch((error: unknown) => extractErrorMessage(error));
    if (failure) {
        throw new Error(`git ${args.find((arg) => !arg.startsWith('-'))} failed: ${failure}`);
    }
}

const gitFileChangesByStatusLetter: Readonly<Record<string, GitFileChange>> = {
    A: GitFileChange.Added,
    C: GitFileChange.Added,
    D: GitFileChange.Deleted,
    M: GitFileChange.Modified,
    R: GitFileChange.Renamed,
    '?': GitFileChange.Untracked,
};

/**
 * Map one column of `git status --porcelain`'s two-letter code to a change kind. Each column
 * describes a single tree comparison, so unlike the two-letter code there is nothing to collapse.
 */
export function changeFromStatusLetter(letter: string): GitFileChange {
    return gitFileChangesByStatusLetter[letter] || GitFileChange.Modified;
}

type StatusEntry = {
    path: string;
    oldPath: string | undefined;
    /** Index column: what a commit right now would record. Undefined when the index matches HEAD. */
    stagedChange: GitFileChange | undefined;
    /** Worktree column: what a commit right now would leave behind. */
    unstagedChange: GitFileChange | undefined;
};

const statusChangeKeys = {
    [GitDiffSide.Staged]: 'stagedChange',
    [GitDiffSide.Unstaged]: 'unstagedChange',
} as const satisfies Record<IndexSide, keyof StatusEntry>;

/**
 * Parse `git status --porcelain=v1 -z`. Renames and copies in either column add a NUL-terminated
 * original path after the status record. Working-tree renames expand into an addition and a
 * deletion for the per-path actions.
 */
function* parseStatus(raw: string) {
    const readRecord = createNulRecordReader(raw);
    const renameOrCopyLetters = [
        'R',
        'C',
    ];
    for (let record = readRecord(); record != undefined; record = readRecord()) {
        const indexLetter = record[0] || '';
        const worktreeLetter = record[1] || '';
        const hasStagedOriginal = renameOrCopyLetters.includes(indexLetter);
        const originalPath =
            hasStagedOriginal || renameOrCopyLetters.includes(worktreeLetter)
                ? readRecord()
                : undefined;
        yield {
            path: record.slice(3),
            oldPath: hasStagedOriginal ? originalPath : undefined,
            /**
             * `?` in the index column means untracked, which is an unstaged-only state — there is
             * nothing in the index to compare against yet.
             */
            stagedChange:
                indexLetter === ' ' || indexLetter === '?'
                    ? undefined
                    : changeFromStatusLetter(indexLetter),
            unstagedChange:
                worktreeLetter === ' '
                    ? undefined
                    : changeFromStatusLetter(worktreeLetter === 'R' ? 'A' : worktreeLetter),
        } satisfies StatusEntry;
        if (worktreeLetter === 'R' && originalPath) {
            yield {
                path: originalPath,
                oldPath: undefined,
                stagedChange: undefined,
                unstagedChange: GitFileChange.Deleted,
            } satisfies StatusEntry;
        }
    }
}

async function readStatusEntries(folder: string, side?: IndexSide) {
    const status = await runGitText(folder, [
        'status',
        '--porcelain=v1',
        '-z',
        side === GitDiffSide.Staged ? '--untracked-files=no' : '--untracked-files=all',
    ]);
    if (status == undefined) {
        throw new Error('Could not read Git status. Check that the checkout is available.');
    }
    return parseStatus(status);
}

async function hasUnbornHead(folder: string) {
    /** A malformed branch ref can also make Git report `(initial)`. */
    const headRef = await runGitText(folder, [
        'symbolic-ref',
        '--quiet',
        'HEAD',
    ]);
    const status = headRef
        ? await runGitText(folder, [
              'status',
              '--porcelain=v2',
              '--branch',
              '--untracked-files=no',
          ])
        : undefined;
    return status?.split(/\r?\n/, 1)[0] === '# branch.oid (initial)';
}

async function readChangedEntries({folder, side}: Readonly<{folder: string; side: IndexSide}>) {
    const changedEntries: StatusEntry[] = [];
    /**
     * Filters while pulling from the generator, so the whole status is never held as an extra
     * array.
     */
    for (const entry of await readStatusEntries(folder, side)) {
        if (entry[statusChangeKeys[side]] && entry.path) {
            changedEntries.push(entry);
        }
    }
    return changedEntries;
}

type NumstatCountsByPath = Map<
    GitDiffStatus['staged'][number]['path'],
    SelectFrom<GitDiffStatus['staged'][number], {insertions: true; deletions: true}>
>;

/** Renames put the old and new paths after an empty path in the numstat record. */
function addNumstatRecord(
    record: string,
    readRecord: ReturnType<typeof createNulRecordReader>,
    counts: NumstatCountsByPath,
) {
    const insertionsEnd = record.indexOf('\t');
    const deletionsEnd = record.indexOf('\t', insertionsEnd + 1);
    if (deletionsEnd < 0) {
        return;
    }
    const pathInRecord = record.slice(deletionsEnd + 1);
    if (!pathInRecord) {
        readRecord();
    }
    const path = pathInRecord || readRecord();
    if (path) {
        counts.set(path, {
            /** A binary file's numstat counts are both `-`. */
            insertions: Number(record.slice(0, insertionsEnd)) || 0,
            deletions: Number(record.slice(insertionsEnd + 1, deletionsEnd)) || 0,
        });
    }
}

function parseNumstat(raw: string) {
    const counts: NumstatCountsByPath = new Map();
    const readRecord = createNulRecordReader(raw);
    for (let record = readRecord(); record != undefined; record = readRecord()) {
        addNumstatRecord(record, readRecord, counts);
    }
    return counts;
}

enum StagedNumstatRenameMode {
    None = '--no-renames',
    Renames = '--find-renames',
    Copies = '--find-copies',
}

async function readStagedNumstat({
    folder,
    renameMode,
    env,
}: Readonly<{
    folder: string;
    renameMode: StagedNumstatRenameMode;
    env: Readonly<NodeJS.ProcessEnv> | undefined;
}>) {
    /** Status can override the rename limit that diff would otherwise use. */
    const renameLimit =
        renameMode === StagedNumstatRenameMode.None
            ? undefined
            : (
                  await runGitText(folder, [
                      'config',
                      '--type=int',
                      '--get',
                      'status.renameLimit',
                  ])
              )?.trim();
    return await runGitText(
        folder,
        [
            ...(renameLimit
                ? [
                      '-c',
                      `diff.renameLimit=${renameLimit}`,
                  ]
                : []),
            'diff',
            '--numstat',
            '-z',
            renameMode,
            '--cached',
            '--',
        ],
        {
            env,
        },
    );
}

export async function getDiffStatus(folder: string): Promise<GitDiffStatus> {
    const entries: StatusEntry[] = [];
    let stagedRenameMode: StagedNumstatRenameMode | undefined;
    let hasTrackedUnstagedChanges = false;
    /** One pass over a possibly huge status, with no intermediate array per derived value. */
    for (const entry of await readStatusEntries(folder)) {
        entries.push(entry);
        if (stagedRenameMode !== StagedNumstatRenameMode.Copies && entry.oldPath != undefined) {
            stagedRenameMode =
                entry.stagedChange === GitFileChange.Added
                    ? StagedNumstatRenameMode.Copies
                    : StagedNumstatRenameMode.Renames;
        } else if (stagedRenameMode == undefined && entry.stagedChange != undefined) {
            stagedRenameMode = StagedNumstatRenameMode.None;
        }
        hasTrackedUnstagedChanges ||=
            entry.unstagedChange != undefined && entry.unstagedChange !== GitFileChange.Untracked;
    }
    if (!entries.length) {
        return {
            staged: [],
            unstaged: [],
            pullRequest: [],
        };
    }
    const numstatEnv =
        stagedRenameMode === StagedNumstatRenameMode.None && hasTrackedUnstagedChanges
            ? await readFolderGitEnv(folder)
            : undefined;
    /** Git compares against an empty tree before the first commit when no commit is supplied. */
    const stagedNumstatRead = stagedRenameMode
        ? readStagedNumstat({
              folder,
              renameMode: stagedRenameMode,
              env: numstatEnv,
          })
        : undefined;
    const unstagedNumstatRead = hasTrackedUnstagedChanges
        ? runGitText(
              folder,
              [
                  'diff',
                  '--numstat',
                  '-z',
                  '--no-renames',
                  '--',
              ],
              {
                  env: numstatEnv,
              },
          )
        : undefined;
    const [
        stagedNumstatRaw,
        unstagedNumstatRaw,
    ] = await Promise.all([
        stagedNumstatRead,
        unstagedNumstatRead,
    ]);

    const stagedCounts = stagedNumstatRaw ? parseNumstat(stagedNumstatRaw) : undefined;
    const unstagedCounts = unstagedNumstatRaw ? parseNumstat(unstagedNumstatRaw) : undefined;
    const noLineCounts = {
        insertions: 0,
        deletions: 0,
    };
    const staged: GitDiffStatus['staged'] = [];
    const unstaged: GitDiffStatus['unstaged'] = [];
    entries.forEach((entry) => {
        if (entry.stagedChange) {
            staged.push({
                path: entry.path,
                change: entry.stagedChange,
                oldPath: entry.oldPath,
                ...(stagedCounts?.get(entry.path) || noLineCounts),
            });
        }
        if (entry.unstagedChange) {
            const lineCounts =
                entry.unstagedChange === GitFileChange.Untracked
                    ? noLineCounts
                    : unstagedCounts?.get(entry.path) || noLineCounts;
            unstaged.push({
                path: entry.path,
                change: entry.unstagedChange,
                oldPath: undefined,
                ...lineCounts,
            });
        }
    });

    return {
        staged,
        unstaged,
        pullRequest: [],
    };
}

function parsePullRequestDiff(raw: string) {
    const readRecord = createNulRecordReader(raw);
    const files: Omit<GitDiffStatus['pullRequest'][number], 'insertions' | 'deletions'>[] = [];
    const counts: NumstatCountsByPath = new Map();
    for (let record = readRecord(); record != undefined; record = readRecord()) {
        if (/^[0-9-]/.test(record)) {
            addNumstatRecord(record, readRecord, counts);
            continue;
        }
        /** A raw header ends with the same letter and score that `--name-status` emits. */
        const letter = record[record.lastIndexOf(' ') + 1] || '';
        const isRenameOrCopy = letter === 'R' || letter === 'C';
        const oldPath = isRenameOrCopy ? readRecord() : undefined;
        files.push({
            path: readRecord() || '',
            oldPath,
            change: changeFromStatusLetter(letter),
        });
    }
    return files.map((file) => {
        const count = counts.get(file.path);
        return {
            ...file,
            insertions: count?.insertions ?? 0,
            deletions: count?.deletions ?? 0,
        };
    });
}

type PullRequestComparison = Awaited<ReturnType<typeof diffCommits>>;
type PullRequestStatusEntry<Comparison> = Readonly<{
    headCommit: string;
    baseCommit: string;
    comparison: Comparison;
}>;

const maxCachedPullRequestStatuses = 64;
const pullRequestStatuses = new Map<string, PullRequestStatusEntry<PullRequestComparison>>();
const pendingPullRequestStatuses = new Map<
    string,
    PullRequestStatusEntry<Promise<PullRequestComparison>>
>();

function rememberPullRequestStatus(
    key: string,
    entry: PullRequestStatusEntry<PullRequestComparison>,
) {
    pullRequestStatuses.delete(key);
    pullRequestStatuses.set(key, entry);
    if (pullRequestStatuses.size > maxCachedPullRequestStatuses) {
        const oldestKey = pullRequestStatuses.keys().next().value;
        if (oldestKey != undefined) {
            pullRequestStatuses.delete(oldestKey);
        }
    }
}

/**
 * The files a PR into `baseBranch` changes, the way GitHub lists them: committed changes since the
 * merge base, so uncommitted work is left to {@link getDiffStatus}. The remote-tracking branch wins
 * over a local one because the PR merges into the remote, and a local base branch is often stale.
 */
export async function getPullRequestStatus({
    folder,
    baseBranch,
    headBranch,
}: Readonly<{
    folder: string;
    baseBranch: string;
    /** Defaults to `HEAD`. Set for a review folder, whose `HEAD` is the review branch. */
    headBranch?: string | undefined;
}>): Promise<GitDiffStatus> {
    const hasInvalidBranch = [
        baseBranch,
        headBranch,
    ].some((branch) => branch != undefined && (/[\r\n]/.test(branch) || branch.includes('\0')));
    const headRefs = headBranch
        ? [
              `refs/remotes/origin/${headBranch}`,
              `refs/heads/${headBranch}`,
          ]
        : [
              'HEAD',
          ];
    const refOutput = hasInvalidBranch
        ? ''
        : (await runGitText(
              folder,
              [
                  'cat-file',
                  '--batch-check=%(objectname)',
              ],
              {
                  stdin: [
                      ...headRefs,
                      `refs/remotes/origin/${baseBranch}`,
                      `refs/heads/${baseBranch}`,
                  ]
                      .map((ref) => `${ref}^{commit}\n`)
                      .join(''),
              },
          )) || '';
    /** A missing ref gets its own line ending in ` missing`, keeping the next result in place. */
    const resolvedCommits = refOutput.split(/\r?\n/).map((line) => {
        return gitCommitPattern.test(line) ? line : undefined;
    });
    const headCommit = headBranch ? resolvedCommits[0] || resolvedCommits[1] : resolvedCommits[0];
    const baseCommit = resolvedCommits[headRefs.length] || resolvedCommits[headRefs.length + 1];
    if (!baseCommit) {
        throw new Error(
            `Branch '${baseBranch}' isn't in this repo. Fetch it to see the PR's diff.`,
        );
    } else if (!headCommit) {
        throw new Error(
            headBranch
                ? `Branch '${headBranch}' isn't in this repo. Fetch it to see the PR's diff.`
                : `This branch shares no history with '${baseBranch}'.`,
        );
    }
    /**
     * A complete comparison only depends on the two commits, so the diff pane can poll it without
     * re-running `merge-base` and diff (seconds in a big repo).
     */
    const key = `${folder}\0${baseBranch}\0${headBranch || ''}`;
    const cached = pullRequestStatuses.get(key);
    const matching = cached || pendingPullRequestStatuses.get(key);
    if (matching?.headCommit === headCommit && matching.baseCommit === baseCommit) {
        if (cached) {
            rememberPullRequestStatus(key, cached);
            return cached.comparison.status;
        }
        return (await matching.comparison).status;
    }
    pullRequestStatuses.delete(key);
    const entry = {
        headCommit,
        baseCommit,
        comparison: diffCommits({
            folder,
            baseBranch,
            baseCommit,
            headCommit,
        }),
    };
    pendingPullRequestStatuses.set(key, entry);
    try {
        const comparison = await entry.comparison;
        if (comparison.hasLineCounts && pendingPullRequestStatuses.get(key) === entry) {
            rememberPullRequestStatus(key, {
                ...entry,
                comparison,
            });
        }
        return comparison.status;
    } finally {
        if (pendingPullRequestStatuses.get(key) === entry) {
            pendingPullRequestStatuses.delete(key);
        }
    }
}

async function diffCommits({
    folder,
    baseBranch,
    baseCommit,
    headCommit,
}: Readonly<{folder: string; baseBranch: string; baseCommit: string; headCommit: string}>) {
    const mergeBase =
        baseCommit === headCommit
            ? baseCommit
            : (
                  await runGitText(folder, [
                      'merge-base',
                      baseCommit,
                      headCommit,
                  ])
              )?.trim();
    if (!mergeBase) {
        throw new Error(`This branch shares no history with '${baseBranch}'.`);
    }
    const diff =
        mergeBase === headCommit
            ? {
                  raw: '',
                  hasLineCounts: true,
              }
            : await readCommitDiffOutput(folder, [
                  '-z',
                  '--find-renames',
                  mergeBase,
                  headCommit,
                  '--',
              ]);
    if (diff == undefined) {
        throw new Error(`Failed to diff this branch against '${baseBranch}'.`);
    }
    return {
        status: {
            staged: [],
            unstaged: [],
            pullRequest: parsePullRequestDiff(diff.raw),
            pullRequestBase: mergeBase,
            pullRequestHead: headCommit,
        } satisfies GitDiffStatus,
        hasLineCounts: diff.hasLineCounts,
    };
}

async function readCommitDiffOutput(folder: string, args: ReadonlyArray<string>) {
    const combined = await runGitText(folder, [
        'diff',
        '--raw',
        '--numstat',
        ...args,
    ]);
    if (combined != undefined) {
        return {
            raw: combined,
            hasLineCounts: true,
        };
    }

    /** A missing blob can break numstat even though Git can still list the changed paths. */
    const [
        nameStatus,
        numstat,
    ] = await Promise.all([
        runGitText(folder, [
            'diff',
            '--name-status',
            ...args,
        ]),
        runGitText(folder, [
            'diff',
            '--numstat',
            ...args,
        ]),
    ]);
    return nameStatus == undefined
        ? undefined
        : {
              raw: nameStatus + (numstat || ''),
              hasLineCounts: numstat != undefined,
          };
}

/**
 * Guard against a client asking for a path outside the repo (`../../.ssh/id_rsa`), including
 * through a symlinked folder inside it. Git only ever hands out repo-relative paths, so anything
 * absolute or escaping upward is rejected outright.
 */
async function resolveRepoPath({
    folder,
    repoRelativePath,
}: Readonly<{folder: string; repoRelativePath: string}>) {
    if (!repoRelativePath || repoRelativePath.includes('\0') || isAbsolute(repoRelativePath)) {
        return undefined;
    }
    const resolved = resolve(folder, repoRelativePath);
    if (
        !doesPathContain({
            potentialParentPath: folder,
            potentialChildPath: resolved,
        })
    ) {
        return undefined;
    }
    const parent = dirname(resolved);
    /**
     * Only the parent is resolved: a symlink the repo tracks can point anywhere, and staging or
     * discarding it acts on the link itself.
     */
    const realParent = await realpath(parent).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    });
    return !realParent ||
        parent === folder ||
        doesPathContain({
            potentialParentPath: await realpath(folder),
            potentialChildPath: realParent,
            options: {
                allowSelf: true,
            },
        })
        ? resolved
        : undefined;
}

/**
 * Throws unless Git lists `path` itself as untracked. Ignored files, `.git`, and a folder that only
 * holds untracked files all throw. A path that is already gone passes: there is nothing left to
 * delete.
 */
async function assertUntrackedPath({
    folder,
    path,
    absolutePath,
}: Readonly<{folder: string; path: string; absolutePath: string}>) {
    const untrackedPaths = await runGitText(folder, [
        '--literal-pathspecs',
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        path,
    ]);
    if (untrackedPaths?.split('\0').includes(path) || !(await readPathStats(absolutePath))) {
        return;
    }
    throw new Error(`Refusing to delete ${path} because Git doesn't list it as untracked.`);
}

function looksBinary(contents: Readonly<Buffer>): boolean {
    return (
        contents.byteLength <= binarySniffBytes ? contents : contents.subarray(0, binarySniffBytes)
    ).includes(0);
}

class GitBlobReadLimitError extends Error {
    public override readonly name = 'GitBlobReadLimitError';

    constructor() {
        super("Git output exceeded the Diff pane's size limit.");
    }
}

const execGitFile = promisify(execFile);

async function readGitBuffer({
    folder,
    args,
    stdin,
    maxBuffer = gitMaxBuffer,
}: Readonly<
    {folder: string; args: ReadonlyArray<string>} & PartialWithUndefined<{
        stdin: string;
        maxBuffer: number;
    }>
>) {
    const running = execGitFile('git', args, {
        cwd: folder,
        maxBuffer,
        encoding: 'buffer',
        timeout: convertDuration(gitTimeout, {
            milliseconds: true,
        }).milliseconds,
    });
    const input = stdin == undefined ? undefined : running.child.stdin;
    if (!input) {
        return (await running).stdout;
    }
    const writing = finished(input, {
        cleanup: true,
        readable: false,
    });
    input.end(stdin);
    const [result] = await Promise.all([
        running,
        writing,
    ]);
    return result.stdout;
}

/**
 * Reads a blob by Git revision spec (`HEAD:path`, `:path`). Oversized output throws
 * {@link GitBlobReadLimitError}. Other read failures return `undefined`.
 */
async function readBlob({folder, spec}: Readonly<{folder: string; spec: string}>) {
    /** Not {@link runCommand}, which decodes output as text and would mangle a binary blob. */
    return await readGitBuffer({
        folder,
        args: [
            'show',
            spec,
            '--',
        ],
    }).catch((error: unknown) => {
        if (hasErrorCode(error, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
            throw new GitBlobReadLimitError();
        }
        return undefined;
    });
}

function readBatchBlob({
    output,
    offset,
    spec,
}: Readonly<{output: Readonly<Buffer>; offset: number; spec: string}>) {
    const headerEnd = output.indexOf(newlineByte, offset);
    if (headerEnd < 0) {
        return undefined;
    }
    const header = output.toString('utf8', offset, headerEnd);
    const start = headerEnd + 1;
    if (header === `${spec} missing`) {
        return {
            buffer: undefined,
            nextOffset: start,
        };
    }
    const sizeText = /^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1];
    if (sizeText == undefined) {
        /** Fall back to `git show` for its text rendering of trees and commits. */
        return undefined;
    }
    const size = Number(sizeText);
    if (size > gitMaxBuffer) {
        throw new GitBlobReadLimitError();
    }
    const end = start + size;
    return output[end] === newlineByte
        ? {
              buffer: output.subarray(start, end),
              nextOffset: end + 1,
          }
        : undefined;
}

async function readBlobPair({
    folder,
    oldSpec,
    newSpec,
}: Readonly<{folder: string; oldSpec: string; newSpec: string}>) {
    /** Batch input uses line breaks to separate revision specs. */
    if (/[\r\n]/.test(oldSpec) || /[\r\n]/.test(newSpec)) {
        return undefined;
    }
    const stdin = `${oldSpec}\n${newSpec}\n`;
    const output = await readGitBuffer({
        folder,
        args: [
            'cat-file',
            '--batch',
        ],
        stdin,
        /** Missing-object headers echo the input spec. */
        maxBuffer: gitMaxBuffer * 2 + Buffer.byteLength(stdin) + 256,
    }).catch((error: unknown) => {
        /** Node preserves the captured bytes, which can include an oversized blob's size header. */
        return hasErrorCode(error, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') &&
            check.hasKey(error, 'stdout') &&
            Buffer.isBuffer(error.stdout)
            ? error.stdout
            : undefined;
    });
    if (!output) {
        return undefined;
    }
    const oldSide = readBatchBlob({
        output,
        offset: 0,
        spec: oldSpec,
    });
    const newSide =
        oldSide &&
        readBatchBlob({
            output,
            offset: oldSide.nextOffset,
            spec: newSpec,
        });
    return oldSide && newSide?.nextOffset === output.byteLength
        ? {
              oldBuffer: oldSide.buffer,
              newBuffer: newSide.buffer,
          }
        : undefined;
}

/** Whether a blob exists at the given revision spec, distinguishing "empty" from "absent". */
async function blobExists({
    folder,
    spec,
}: Readonly<{folder: string; spec: string}>): Promise<boolean> {
    return await runCommand(
        'git',
        [
            'cat-file',
            '-e',
            spec,
        ],
        {
            cwd: folder,
            timeout: gitTimeout,
        },
    )
        .then(() => true)
        .catch(() => false);
}

/** Git reads a leading `0:` after `:` as the index stage. */
const indexSpecPrefix = ':0:';

type SidePaths = {
    /** Revision spec for the diff's old side, or undefined when that side is the working tree. */
    oldSpec: string;
    /** Revision spec for the new side; undefined means read the working-tree file. */
    newSpec: string | undefined;
};

/**
 * The two things a diff of `side` compares. Staged is `HEAD` → index, unstaged is index → working
 * tree, and pull request is `baseCommit` → `headCommit`. A rename only needs its pre-rename path on
 * the sides that start from a commit, because the index already holds the file under its new name
 * by the time the worktree diff is taken.
 */
const specsForSide: Readonly<
    Record<
        GitDiffSide,
        (
            params: Readonly<
                SelectFrom<
                    PluginCallRequest<typeof diffApi, 'readFile'>,
                    {path: true; oldPath: true; baseCommit: true; headCommit: true}
                >
            >,
        ) => SidePaths
    >
> = {
    [GitDiffSide.Staged]({path, oldPath}) {
        return {
            oldSpec: `HEAD:${oldPath || path}`,
            newSpec: `${indexSpecPrefix}${path}`,
        };
    },
    [GitDiffSide.Unstaged]({path}) {
        return {
            oldSpec: `${indexSpecPrefix}${path}`,
            newSpec: undefined,
        };
    },
    [GitDiffSide.PullRequest]({path, oldPath, baseCommit, headCommit}) {
        /** Checked because it lands in front of a `git show` argument. */
        if (!baseCommit || !gitCommitPattern.test(baseCommit)) {
            throw new Error('A pull request diff needs the commit it compares against.');
        } else if (headCommit && !gitCommitPattern.test(headCommit)) {
            throw new Error('A pull request diff needs a valid head commit.');
        } else {
            return {
                oldSpec: `${baseCommit}:${oldPath || path}`,
                newSpec: `${headCommit || 'HEAD'}:${path}`,
            };
        }
    },
};

/** The sides the index sits on, which are the only ones a stage or discard can change. */
type IndexSide = Exclude<GitDiffSide, GitDiffSide.PullRequest>;

function assertIndexSide(side: GitDiffSide): asserts side is IndexSide {
    if (side === GitDiffSide.PullRequest) {
        throw new Error('Committed changes cannot be staged or discarded.');
    }
}

async function resolveDiffReadPaths({
    folder,
    path,
    oldPath,
    side,
    baseCommit,
    headCommit,
}: Readonly<{
    folder: string;
    path: string;
    oldPath: string | undefined;
    side: GitDiffSide;
    baseCommit: string | undefined;
    headCommit?: string | undefined;
}>) {
    const workingPath = await resolveRepoPath({
        folder,
        repoRelativePath: path,
    });
    if (
        !workingPath ||
        (oldPath &&
            oldPath !== path &&
            !(await resolveRepoPath({
                folder,
                repoRelativePath: oldPath,
            })))
    ) {
        throw new Error('Refusing to read a path outside the repo.');
    }

    return {
        folder,
        specs: specsForSide[side]({
            path,
            oldPath,
            baseCommit,
            headCommit,
        }),
        workingPath,
    };
}

async function readWorkingBuffer({
    path,
    byteLimit,
}: Readonly<{path: string; byteLimit: number | undefined}>) {
    try {
        await using file =
            !fileSystemConstants.O_NOFOLLOW && (await lstat(path)).isSymbolicLink()
                ? undefined
                : await open(
                      path,
                      fileSystemConstants.O_RDONLY | fileSystemConstants.O_NOFOLLOW,
                  ).catch((error: unknown) => {
                      if (hasErrorCode(error, 'ELOOP')) {
                          return undefined;
                      }
                      throw ensureError(error);
                  });
        if (!file) {
            /** Git stores the target path as the symlink's blob. */
            return await readlink(path, {
                encoding: 'buffer',
            });
        } else if (byteLimit == undefined) {
            return await file.readFile();
        } else {
            /** The stream includes its end offset, giving us one byte to detect an oversized file. */
            return await readStreamBuffer(
                file.createReadStream({
                    autoClose: false,
                    end: byteLimit,
                }),
            );
        }
    } catch (error) {
        /** Git reports a tracked file replaced by a directory as deleted. */
        if (
            hasErrorCode(error, 'ENOENT') ||
            hasErrorCode(error, 'ENOTDIR') ||
            hasErrorCode(error, 'EISDIR')
        ) {
            return undefined;
        }
        throw ensureError(error);
    }
}

async function readSideBuffers({
    folder,
    specs,
    workingPath,
    workingFileByteLimit,
}: Readonly<
    Awaited<ReturnType<typeof resolveDiffReadPaths>> & {workingFileByteLimit?: number | undefined}
>) {
    if (specs.newSpec != undefined) {
        const pair = await readBlobPair({
            folder,
            oldSpec: specs.oldSpec,
            newSpec: specs.newSpec,
        });
        if (pair) {
            return pair;
        }
    }
    const [
        oldBuffer,
        newBuffer,
    ] = await Promise.all([
        readBlob({
            folder,
            spec: specs.oldSpec,
        }),
        specs.newSpec == undefined
            ? readWorkingBuffer({
                  path: workingPath,
                  byteLimit: workingFileByteLimit,
              })
            : readBlob({
                  folder,
                  spec: specs.newSpec,
              }),
    ]);
    return {
        oldBuffer,
        newBuffer,
    };
}

/** A final newline leaves an empty line that counts toward the limit. */
function exceedsLineLimit(buffer: Readonly<Buffer>) {
    if (buffer.byteLength < maxDiffFileLines) {
        return false;
    }
    let offset = 0;
    for (let newlineCount = 0; newlineCount < maxDiffFileLines; newlineCount++) {
        const newline = buffer.indexOf(newlineByte, offset);
        if (newline < 0) {
            return false;
        }
        offset = newline + 1;
    }
    return true;
}

/**
 * Formats the Diff pane shows as pictures. Deliberately raster-only: an SVG diffs usefully as text,
 * and `looksBinary` already lets it through as one.
 */
const imageMimeTypes: Readonly<Record<string, string>> = {
    '.apng': 'image/apng',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
};

/**
 * Formats that are binary even when their leading {@link binarySniffBytes} bytes contain no NUL, so
 * the sniff alone would hand the pane megabytes of garbled text to render. PDF is the case that
 * motivated the list: it opens with an ASCII header and object table, and a small one can be NUL-
 * free from end to end. Raster formats no browser will render (TIFF, HEIC) belong here too rather
 * than in {@link imageMimeTypes}.
 */
const binaryExtensions = new Set([
    '.7z',
    '.avi',
    '.bin',
    '.bz2',
    '.class',
    '.dll',
    '.dmg',
    '.doc',
    '.docx',
    '.dylib',
    '.eot',
    '.exe',
    '.flac',
    '.gz',
    '.heic',
    '.heif',
    '.iso',
    '.jar',
    '.mkv',
    '.mov',
    '.mp3',
    '.mp4',
    '.node',
    '.odp',
    '.ods',
    '.odt',
    '.ogg',
    '.otf',
    '.pdf',
    '.ppt',
    '.pptx',
    '.psd',
    '.pyc',
    '.rar',
    '.so',
    '.sqlite',
    '.tar',
    '.tgz',
    '.tif',
    '.tiff',
    '.ttf',
    '.wav',
    '.webm',
    '.woff',
    '.woff2',
    '.xls',
    '.xlsx',
    '.xz',
    '.zip',
]);

/**
 * Inlined as a `data:` URL rather than served from an endpoint: the old side is a git blob, which
 * has no path a browser could request it from. Empty means the side doesn't exist — an added image
 * has no old blob, a deleted one has no new file.
 */
function toImageDataUrl({
    buffer,
    mimeType,
}: Readonly<{buffer: Readonly<Buffer>; mimeType: string}>): string | undefined {
    return buffer.byteLength ? `data:${mimeType};base64,${buffer.toString('base64')}` : undefined;
}

export async function getDiffFileContents(
    params: Readonly<PluginCallRequest<typeof diffApi, 'readFile'>>,
) {
    const readPaths = await resolveDiffReadPaths({
        ...params,
        oldPath: params.oldPath || undefined,
        baseCommit: params.baseCommit || undefined,
        headCommit: params.headCommit || undefined,
    });

    const extension = extractExtension(params.path).extension.toLowerCase();
    const imageMimeType = imageMimeTypes[extension];
    const binaryByExtension = binaryExtensions.has(extension);
    const buffers =
        binaryByExtension && !imageMimeType
            ? undefined
            : await readSideBuffers({
                  ...readPaths,
                  workingFileByteLimit: params.allowLarge
                      ? undefined
                      : Math.max(maxDiffFileBytes, imageMimeType ? maxDiffImageBytes : 0),
              }).catch((error: unknown) => {
                  if (error instanceof GitBlobReadLimitError && !params.allowLarge) {
                      return undefined;
                  }
                  throw ensureError(error);
              });
    if (buffers == undefined) {
        return {
            oldContent: '',
            newContent: '',
            isImage: false,
            tooLargeOrBinary: true,
            canShowAnyway: false,
        };
    }
    const pinnedBlobPresence =
        params.side === GitDiffSide.PullRequest && params.headCommit
            ? {
                  hasOldBlob: buffers.oldBuffer != undefined,
                  hasNewBlob: buffers.newBuffer != undefined,
              }
            : {};
    const {oldBuffer = emptyFileBuffer, newBuffer = emptyFileBuffer} = buffers;
    if (
        imageMimeType &&
        oldBuffer.byteLength <= maxDiffImageBytes &&
        newBuffer.byteLength <= maxDiffImageBytes
    ) {
        return {
            ...pinnedBlobPresence,
            oldContent: '',
            newContent: '',
            isImage: true,
            oldImage: toImageDataUrl({
                buffer: oldBuffer,
                mimeType: imageMimeType,
            }),
            newImage: toImageDataUrl({
                buffer: newBuffer,
                mimeType: imageMimeType,
            }),
            tooLargeOrBinary: false,
            /** Nothing is being withheld, so there is nothing to re-request. */
            canShowAnyway: false,
        };
    }

    const binary = binaryByExtension || looksBinary(oldBuffer) || looksBinary(newBuffer);
    const withheld =
        binary ||
        (!params.allowLarge &&
            (oldBuffer.byteLength > maxDiffFileBytes ||
                newBuffer.byteLength > maxDiffFileBytes ||
                exceedsLineLimit(oldBuffer) ||
                exceedsLineLimit(newBuffer)));

    return {
        ...pinnedBlobPresence,
        oldContent: withheld ? '' : oldBuffer.toString('utf8'),
        newContent: withheld ? '' : newBuffer.toString('utf8'),
        isImage: false,
        tooLargeOrBinary: withheld,
        canShowAnyway: withheld && !binary,
    };
}

const pathspecInputArgs = [
    '--pathspec-from-file=-',
    '--pathspec-file-nul',
];

/** Moves a change across the index, including both paths of a rename. */
const movePathsFromSide: Readonly<
    Record<IndexSide, (params: Readonly<{folder: string; pathspecInput: string}>) => Promise<void>>
> = {
    async [GitDiffSide.Unstaged]({folder, pathspecInput}) {
        /** `-A` is what makes this also stage a deletion rather than only content changes. */
        await runGitOrThrow(
            folder,
            [
                '--literal-pathspecs',
                'add',
                '-A',
                ...pathspecInputArgs,
            ],
            pathspecInput,
        );
    },
    async [GitDiffSide.Staged]({folder, pathspecInput}) {
        const restoreArgs = [
            '--literal-pathspecs',
            'restore',
            '--staged',
            ...pathspecInputArgs,
        ];
        /**
         * `restore --staged` needs a HEAD to restore the index entry from. In a repo with no
         * commits yet there is none, and dropping the index entry entirely is the equivalent
         * operation.
         */
        await runGitOrThrow(folder, restoreArgs, pathspecInput).catch(async (error: unknown) => {
            if (!(await hasUnbornHead(folder))) {
                throw ensureError(error);
            }
            const emptyTree = (
                await runGitText(
                    folder,
                    [
                        'hash-object',
                        '-t',
                        'tree',
                        '--stdin',
                    ],
                    {
                        stdin: '',
                    },
                )
            )?.trim();
            if (!emptyTree) {
                throw ensureError(error);
            }
            await runGitOrThrow(
                folder,
                [
                    ...restoreArgs,
                    `--source=${emptyTree}`,
                ],
                pathspecInput,
            );
        });
    },
};

function findRenameSourcePath(entry: Readonly<StatusEntry>, side: IndexSide) {
    return entry[statusChangeKeys[side]] === GitFileChange.Renamed ? entry.oldPath : undefined;
}

async function readBatchRestorePaths({
    folder,
    paths,
}: Readonly<{folder: string; paths: ReadonlyArray<string>}>) {
    const resolvedPaths = paths.map((path) => resolve(folder, path));
    const remainingPaths = new Set(resolvedPaths);
    const restorePathsByPath = new Map<string, string[]>();
    const entries = await readStatusEntries(folder, GitDiffSide.Staged);
    for (const entry of entries) {
        if (!entry.stagedChange || !entry.path) {
            continue;
        }
        const resolvedPath = resolve(folder, entry.path);
        if (!remainingPaths.delete(resolvedPath)) {
            continue;
        }
        const originalPath = findRenameSourcePath(entry, GitDiffSide.Staged);
        restorePathsByPath.set(
            resolvedPath,
            originalPath
                ? [
                      entry.path,
                      originalPath,
                  ]
                : [entry.path],
        );
        if (!remainingPaths.size) {
            break;
        }
    }
    return resolvedPaths.flatMap((path, index) => {
        return restorePathsByPath.get(path) || [assertWrap.isDefined(paths[index])];
    });
}

async function moveIndexPaths({
    folder,
    paths,
    side,
}: Readonly<{folder: string; paths: ReadonlyArray<string>; side: IndexSide}>) {
    if (!paths.length) {
        return;
    } else if (
        (
            await Promise.all(
                paths.map(async (path) => {
                    return await resolveRepoPath({
                        folder,
                        repoRelativePath: path,
                    });
                }),
            )
        ).includes(undefined)
    ) {
        throw new Error('Refusing to stage an invalid repo path.');
    }
    await movePathsFromSide[side]({
        folder,
        pathspecInput: `${paths.join('\0')}\0`,
    });
}

export async function setFileStaged({
    folder,
    path,
    side,
}: Readonly<PluginCallRequest<typeof diffApi, 'stageFile'>>) {
    assertIndexSide(side);
    await moveIndexPaths({
        folder,
        paths:
            side === GitDiffSide.Staged
                ? await readBatchRestorePaths({
                      folder,
                      paths: [path],
                  })
                : [path],
        side,
    });
}

export async function setFilesStaged({
    folder,
    targets,
}: Readonly<PluginCallRequest<typeof diffApi, 'stageFiles'>>) {
    const batchStarts = filterMap(
        targets,
        ({side}, index) => (index === 0 || targets[index - 1]?.side !== side ? index : undefined),
        check.isDefined,
    );
    await awaitedForEach(batchStarts, async (start, batchIndex) => {
        const target = assertWrap.isDefined(targets[start]);
        const end = batchStarts[batchIndex + 1] ?? targets.length;
        if (end - start === 1) {
            await setFileStaged({
                ...target,
                folder,
            });
            return;
        }
        const {side} = target;
        assertIndexSide(side);
        const paths = targets.slice(start, end).map(({path}) => path);
        await moveIndexPaths({
            folder,
            side,
            paths:
                side === GitDiffSide.Staged
                    ? await readBatchRestorePaths({
                          folder,
                          paths,
                      })
                    : paths,
        });
    });
}

async function readPathStats(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT') && !hasErrorCode(error, 'ENOTDIR')) {
            throw error;
        }
        return undefined;
    }
}

async function checkRenameSource({
    folder,
    originalPath,
    renamedPath,
}: Readonly<{folder: string; originalPath: string; renamedPath: string}>) {
    const originalAbsolutePath = await resolveRepoPath({
        folder,
        repoRelativePath: originalPath,
    });
    if (!originalAbsolutePath) {
        throw new Error('Refusing to restore a path outside the repo.');
    }
    const root = resolve(folder);
    for (let parent = dirname(originalAbsolutePath); parent !== root; parent = dirname(parent)) {
        const info = await readPathStats(parent);
        if (info && !info.isDirectory()) {
            throw new Error(
                `Cannot restore ${originalPath} because ${relative(root, parent)} occupies a parent directory.`,
            );
        }
    }

    const info = await readPathStats(originalAbsolutePath);
    if (!info) {
        return false;
    } else if (
        /** On a case-insensitive filesystem, the old spelling can resolve to the renamed file. */
        !info.isDirectory() &&
        originalAbsolutePath.toLowerCase() === resolve(folder, renamedPath).toLowerCase() &&
        (await runGitText(folder, [
            '--literal-pathspecs',
            '-c',
            'core.ignoreCase=false',
            'ls-files',
            '--others',
            '-z',
            '--',
            originalPath,
        ])) === ''
    ) {
        return true;
    } else {
        throw new Error(
            `Cannot discard the rename because its original path ${originalPath} already exists.`,
        );
    }
}

const discardSources = {
    [GitDiffSide.Staged]: {
        specPrefix: 'HEAD:',
        entryArgs: [
            'ls-tree',
            '-z',
            'HEAD',
        ],
    },
    [GitDiffSide.Unstaged]: {
        specPrefix: indexSpecPrefix,
        entryArgs: [
            'ls-files',
            '-z',
        ],
    },
} satisfies Record<IndexSide, Readonly<{specPrefix: string; entryArgs: ReadonlyArray<string>}>>;

async function hasDiscardSource({
    folder,
    path,
    side,
}: Readonly<{folder: string; path: string; side: IndexSide}>) {
    if (
        await blobExists({
            folder,
            spec: `${discardSources[side].specPrefix}${path}`,
        })
    ) {
        return true;
    }
    /** Git can still list a tracked path when its blob is missing. */
    const entries = await runGitText(folder, [
        '--literal-pathspecs',
        ...discardSources[side].entryArgs,
        '--',
        path,
    ]);
    if (
        entries === '' ||
        (entries == undefined && side === GitDiffSide.Staged && (await hasUnbornHead(folder)))
    ) {
        return false;
    }
    throw new Error(`Could not read the Git version of ${path}.`);
}

/**
 * Throw away one file's changes on both sides of the index at once. Restores both paths of a staged
 * rename if its original location is clear.
 *
 * - In `HEAD`: one `restore` puts both the index entry and the working tree copy back.
 * - Only in the index (a staged new file): drop the index entry, then delete the file — there is no
 *   `HEAD` state to restore it to.
 * - Neither: delete the file if Git lists it as untracked, else throw.
 */
export async function discardFileChanges({
    folder,
    path,
}: Readonly<PluginCallRequest<typeof diffApi, 'discardFile'>>) {
    const absolutePath = await resolveRepoPath({
        folder,
        repoRelativePath: path,
    });
    if (!absolutePath) {
        throw new Error('Refusing to discard a path outside the repo.');
    }
    const paths = await readBatchRestorePaths({
        folder,
        paths: [path],
    });
    const originalPath = paths[1];
    const aliasedOriginalPath =
        originalPath &&
        (await checkRenameSource({
            folder,
            originalPath,
            renamedPath: path,
        }))
            ? originalPath
            : undefined;
    if (
        originalPath ||
        (await hasDiscardSource({
            folder,
            path,
            side: GitDiffSide.Staged,
        }))
    ) {
        await runGitOrThrow(folder, [
            '--literal-pathspecs',
            'restore',
            '--staged',
            ...(aliasedOriginalPath ? [] : ['--worktree']),
            '--source=HEAD',
            '--',
            ...paths,
        ]);
        /** Git can delete the restored file when both worktree paths resolve to the same file. */
        if (aliasedOriginalPath) {
            await runGitOrThrow(folder, [
                '--literal-pathspecs',
                'restore',
                '--worktree',
                '--',
                aliasedOriginalPath,
            ]);
        }
        return;
    }
    if (
        await hasDiscardSource({
            folder,
            path,
            side: GitDiffSide.Unstaged,
        })
    ) {
        await runGitOrThrow(folder, [
            '--literal-pathspecs',
            'rm',
            '--cached',
            '--force',
            '--',
            path,
        ]);
    } else {
        await assertUntrackedPath({
            folder,
            path,
            absolutePath,
        });
    }
    await rm(absolutePath, {
        force: true,
        recursive: true,
    });
}

/** {@link setFileStaged} for every file on one side of the current Git status. */
export async function setSideStaged({
    folder,
    side,
}: Readonly<{folder: string; side: GitDiffSide}>): Promise<void> {
    assertIndexSide(side);
    const entries = await readChangedEntries({
        folder,
        side,
    });
    const paths: string[] = [];
    entries.forEach((entry) => {
        paths.push(entry.path);
        const originalPath = findRenameSourcePath(entry, side);
        if (originalPath) {
            paths.push(originalPath);
        }
    });
    await moveIndexPaths({
        folder,
        paths,
        side,
    });
}

/**
 * Throw away one file's unstaged changes, leaving anything staged for it in place. The index entry
 * is the state to return to when there is one; without it — an untracked file, or one whose
 * deletion is already staged — there is nothing to restore, so the file goes.
 */
async function discardUnstagedFileChanges({
    folder,
    path,
}: Readonly<{folder: string; path: string}>): Promise<void> {
    const absolutePath = await resolveRepoPath({
        folder,
        repoRelativePath: path,
    });
    if (!absolutePath) {
        throw new Error('Refusing to discard a path outside the repo.');
    } else if (
        await hasDiscardSource({
            folder,
            path,
            side: GitDiffSide.Unstaged,
        })
    ) {
        await runGitOrThrow(folder, [
            '--literal-pathspecs',
            'restore',
            '--worktree',
            '--',
            path,
        ]);
        return;
    } else {
        await assertUntrackedPath({
            folder,
            path,
            absolutePath,
        });
    }
    await rm(absolutePath, {
        force: true,
        recursive: true,
    });
}

/**
 * {@link discardUnstagedFileChanges} for every file `git status` reports as unstaged. Each restore
 * can take `index.lock`.
 */
export async function discardUnstagedChanges(folder: string): Promise<void> {
    const entries = await readChangedEntries({
        folder,
        side: GitDiffSide.Unstaged,
    });
    await awaitedForEach(entries, async ({path}) => {
        await discardUnstagedFileChanges({
            folder,
            path,
        });
    });
}

/**
 * Split text into lines without the synthetic empty entry a trailing newline produces, and report
 * whether that newline was there. Unified diffs need both: the line list to emit, and the `\ No
 * newline at end of file` marker when it's missing.
 */
function toLines(content: string): {lines: string[]; endsWithNewline: boolean} {
    if (!content) {
        return {
            lines: [],
            endsWithNewline: true,
        };
    }
    const endsWithNewline = content.endsWith('\n');
    return {
        lines: (endsWithNewline ? content.slice(0, -1) : content).split('\n'),
        endsWithNewline,
    };
}

const noNewlineMarker = String.raw`\ No newline at end of file`;

function quoteGitPatchPath(path: string) {
    /** Git's octal escapes represent individual bytes of the path. */
    const escaped = Array.from(Buffer.from(path, 'utf8'), (byte) => {
        const character = String.fromCodePoint(byte);
        return character >= ' ' && character <= '~' && character !== '"' && character !== '\\'
            ? character
            : `\\${byte.toString(8).padStart(3, '0')}`;
    }).join('');
    return `"${escaped}"`;
}

type HunkPatchSide = Readonly<{
    content: string;
    fromLine: number;
    toLine: number;
    exists: boolean;
}>;

/**
 * Build a one-hunk unified diff for the given line ranges. The ranges address the same two
 * documents the client is displaying, so the patch describes exactly the change the user clicked on
 * — no more, no less. Feeding it to `git apply --cached` moves only that change across the index.
 */
function buildHunkPatch({
    path,
    oldSide,
    newSide,
    mode,
    contextLines,
}: Readonly<{
    path: string;
    oldSide: HunkPatchSide;
    newSide: HunkPatchSide;
    mode: string;
    contextLines: number;
}>): string {
    const old = toLines(oldSide.content);
    const fresh = toLines(newSide.content);

    const contextStart = Math.max(0, oldSide.fromLine - contextLines);
    const contextEnd = Math.min(old.lines.length, oldSide.toLine + contextLines);
    const oldCount = contextEnd - contextStart;
    const newCount =
        oldCount - (oldSide.toLine - oldSide.fromLine) + (newSide.toLine - newSide.fromLine);

    const leadingContext = old.lines.slice(contextStart, oldSide.fromLine);
    const removed = old.lines.slice(oldSide.fromLine, oldSide.toLine);
    const added = fresh.lines.slice(newSide.fromLine, newSide.toLine);
    const trailingContext = old.lines.slice(oldSide.toLine, contextEnd);

    /**
     * A missing trailing newline has to be marked against whichever side's final line lands in the
     * hunk. When the last emitted line is shared context both sides agree by definition — a line
     * that differs only in its trailing newline can't be context.
     */
    const oldEndsInHunk = contextEnd === old.lines.length && !old.endsWithNewline;
    const newEndsInHunk = newSide.toLine === fresh.lines.length && !fresh.endsWithNewline;
    const markAfterTrailingContext = trailingContext.length > 0 && oldEndsInHunk;

    const body = [
        ...leadingContext.map((line) => ` ${line}`),
        ...removed.map((line) => `-${line}`),
        ...(removed.length > 0 && trailingContext.length === 0 && oldEndsInHunk
            ? [noNewlineMarker]
            : []),
        ...added.map((line) => `+${line}`),
        ...(added.length > 0 && trailingContext.length === 0 && newEndsInHunk
            ? [noNewlineMarker]
            : []),
        ...trailingContext.map((line) => ` ${line}`),
        ...(markAfterTrailingContext ? [noNewlineMarker] : []),
    ];

    /** Unified diffs address an empty range by its preceding line, so a 0-count start isn't +1'd. */
    const oldStart = oldCount === 0 ? contextStart : contextStart + 1;
    const newStart = newCount === 0 ? contextStart : contextStart + 1;

    const quotedOldPath = quoteGitPatchPath(`a/${path}`);
    const quotedNewPath = quoteGitPatchPath(`b/${path}`);
    const newFileExists = newSide.exists || removed.length < old.lines.length || added.length > 0;
    const oldHeaderPath = oldSide.exists ? quotedOldPath : '/dev/null';
    const newHeaderPath = newFileExists ? quotedNewPath : '/dev/null';

    return [
        `diff --git ${quotedOldPath} ${quotedNewPath}`,
        ...(oldSide.exists ? [] : [`new file mode ${mode}`]),
        ...(newFileExists ? [] : [`deleted file mode ${mode}`]),
        `--- ${oldHeaderPath}`,
        `+++ ${newHeaderPath}`,
        `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
        ...body,
        '',
    ].join('\n');
}

/** Use the committed mode when a staged deletion has removed the index entry. */
async function readHunkFileMode({
    folder,
    path,
    committedPath,
    newFilePath,
}: Readonly<{
    folder: string;
    path: string;
    committedPath: string | undefined;
    newFilePath: string | undefined;
}>) {
    const indexEntry = await runGitText(folder, [
        '--literal-pathspecs',
        'ls-files',
        '--stage',
        '--',
        path,
    ]);
    const entry =
        indexEntry ||
        (committedPath &&
            (await runGitText(folder, [
                '--literal-pathspecs',
                'ls-tree',
                'HEAD',
                '--',
                committedPath,
            ])));
    const mode = entry?.trim().split(' ')[0];
    if (mode || !newFilePath) {
        return mode || defaultFileMode;
    }

    const fileStats = await lstat(newFilePath);
    if (fileStats.isSymbolicLink()) {
        return '120000';
    } else if (!fileStats.isFile() || !(fileStats.mode & fileSystemConstants.S_IXUSR)) {
        return defaultFileMode;
    }
    const fileModeSetting = await runGitText(folder, [
        'config',
        '--bool',
        '--default',
        'true',
        '--get',
        'core.filemode',
    ]);
    if (fileModeSetting == undefined) {
        throw new Error('Could not read Git file mode setting.');
    }
    return fileModeSetting.trim() === 'true' ? '100755' : defaultFileMode;
}

/**
 * Reverse-apply one hunk so the change it describes is gone rather than moved. Which trees that
 * touches depends on where the hunk lives: an unstaged hunk only exists in the working tree, so
 * reverting it there is enough. A staged one is already in the index, and reverting it only there
 * would leave the same edit sitting unstaged in the working tree — `--index` takes it out of both.
 *
 * `--index` requires the working tree to match the index for those lines, so a file that is
 * partially staged and then edited again fails the apply instead of silently discarding the wrong
 * version.
 */
const discardApplyArgsBySide: Readonly<Record<IndexSide, ReadonlyArray<string>>> = {
    [GitDiffSide.Unstaged]: [],
    [GitDiffSide.Staged]: ['--index'],
};

type HunkRequest = Readonly<PluginCallRequest<typeof diffApi, 'stageHunk'>>;

/** The two sides' current contents turned into a one-hunk patch describing just the given range. */
async function buildSideHunkPatch({
    folder,
    path,
    oldPath,
    side,
    fromOldLine,
    toOldLine,
    fromNewLine,
    toNewLine,
    contextLines,
    reverse,
}: HunkRequest & Readonly<{contextLines: number; reverse: boolean}>): Promise<string> {
    const readPaths = await resolveDiffReadPaths({
        folder,
        path,
        oldPath: oldPath || undefined,
        side,
        baseCommit: undefined,
    });
    const {oldBuffer, newBuffer} = await readSideBuffers(readPaths);
    if ((oldBuffer && looksBinary(oldBuffer)) || (newBuffer && looksBinary(newBuffer))) {
        throw new Error('Cannot change part of a binary file.');
    }

    const [
        oldSideExists,
        newSideExists,
        mode,
    ] = await Promise.all([
        oldBuffer != undefined ||
            blobExists({
                folder,
                spec: readPaths.specs.oldSpec,
            }),
        newBuffer != undefined ||
            (readPaths.specs.newSpec != undefined &&
                blobExists({
                    folder,
                    spec: readPaths.specs.newSpec,
                })),
        oldBuffer == undefined || newBuffer == undefined
            ? readHunkFileMode({
                  folder,
                  path,
                  committedPath: side === GitDiffSide.Staged ? oldPath || path : undefined,
                  newFilePath:
                      side === GitDiffSide.Unstaged && newBuffer != undefined
                          ? readPaths.workingPath
                          : undefined,
              })
            : defaultFileMode,
    ]);

    const oldSide = {
        content: oldBuffer?.toString('utf8') || '',
        fromLine: fromOldLine,
        toLine: toOldLine,
        exists: oldSideExists,
    };
    const newSide = {
        content: newBuffer?.toString('utf8') || '',
        fromLine: fromNewLine,
        toLine: toNewLine,
        exists: newSideExists,
    };
    return buildHunkPatch({
        path,
        oldSide: reverse ? newSide : oldSide,
        newSide: reverse ? oldSide : newSide,
        mode,
        contextLines,
    });
}

export async function moveHunkAcrossIndex(request: HunkRequest): Promise<void> {
    const side = request.side;
    assertIndexSide(side);
    const patch = await buildSideHunkPatch({
        ...request,
        contextLines: hunkContextLines,
        reverse: side === GitDiffSide.Staged,
    });
    await runGitOrThrow(
        request.folder,
        [
            'apply',
            '--cached',
            '--whitespace=nowarn',
            '-',
        ],
        patch,
    );
}

/** Throw away one hunk's change. See {@link discardApplyArgsBySide} for which trees it touches. */
export async function discardHunkChanges(request: HunkRequest): Promise<void> {
    const side = request.side;
    assertIndexSide(side);
    const patch = await buildSideHunkPatch({
        ...request,
        contextLines: 0,
        reverse: true,
    });
    await runGitOrThrow(
        request.folder,
        [
            'apply',
            '--whitespace=nowarn',
            '--unidiff-zero',
            ...discardApplyArgsBySide[side],
            '-',
        ],
        patch,
    );
}
