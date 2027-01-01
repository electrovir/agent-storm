// cspell:words unpushed

import {
    ThreadStatus as AiThreadStatus,
    busyPaneStatuses,
    finishedPrStatuses,
    GitHubPollingDisableReason,
    ManualReviewStatus,
    PaneStatus,
    PrReviewNotReadyReason,
    PrStatus,
    RawPrState,
    RawReviewDecision,
    ThreadOrigin,
    WatchModeStatus,
    type FolderInfo,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {type PluginServerHost, type RepoSlug} from '@agent-storm/core/server';
import {assertWrap, check, waitUntil} from '@augment-vir/assert';
import {
    awaitedFilter,
    ensureError,
    extractErrorMessage,
    filterMap,
    getEnumValues,
    getObjectTypedEntries,
    getObjectTypedKeys,
    getOrSetFromMap,
    log,
    omitObjectKeys,
    pickObjectKeys,
    PromiseQueue,
    removeDuplicates,
    typedObjectFromEntries,
    wait,
    type MaybePromise,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {
    createNulRecordReader,
    gitTimeout,
    instanceName,
    isFolderTrusted,
    isReviewFolder,
    normalizePath,
    reviewBranchPrefix,
    runCommand,
    runGhCommand,
    tryGit,
    userDataDir,
    writeFileAtomically,
} from 'agent-storm-util';
import {convertDuration, createFullDateInUserTimezone, toLocaleString} from 'date-vir';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readFile, readlink, rm, stat, writeFile} from 'node:fs/promises';
import {availableParallelism} from 'node:os';
import {join, resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {
    checkValidShape,
    defineShape,
    enumShape,
    nullableShape,
    parseJsonWithShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {isSafeBranchName} from './branch-name.js';
import {GitHubPollingPausedError, isGitHubRateLimitError} from './github-pr.js';
import {listenToAssigneeQueue} from './github-review-queue.js';
import {
    listenToManualReviewState,
    postedVerdictStatuses,
    readManualReviewState,
    type ListedManualReviewEntry,
} from './manual-review-state.js';
import {hasReviewableChanges} from './push-review.js';
import {isManualReviewHereCopy} from './review-folders.js';
import {buildNotRunningMessage, readReviewBuild, readReviewHost} from './review-host.js';
import {readReviewThreadStatus} from './review-threads.js';
import {findReviewedCheckouts} from './reviewed-checkouts.js';
import {
    fetchPrCheck,
    formatPrCheck,
    hasNewPrWork,
    PrNeed,
    readBranchChangeKey,
    reviewRequestNoteMarker,
    runGhIn,
    ThreadStatus,
    watchPrWorkShape,
    type PrCheck,
} from './watch-pr-check.js';

/** Which folders watch mode is on in, and where each one's watch stands. */
const watchModeStatePath = resolve(userDataDir, 'watch-mode.json');
/** What watch mode's AI passes follow, pointed at from each pass's prompt. */
const watchModeInstructionsPath = resolve(import.meta.dirname, 'watch-mode-instructions.md');
/** Each watched folder's latest pass: its tasks and PR check, for the AI to read. */
const watchModePassDir = resolve(userDataDir, 'watch-mode');

/** Work an AI pass can be handed. The order is the order the pass does it in. */
enum WatchTask {
    MergeConflict = 'merge conflict',
    Tests = 'tests',
    Comments = 'comments',
    MergeBlocked = 'merge blocked',
    StuckChecks = 'stuck checks',
    MergeGuards = 'merge guards',
    LinearTicket = 'Linear ticket',
}

const watchTaskOrder = getEnumValues(WatchTask);

const needTasks: Record<PrNeed, WatchTask | undefined> = {
    [PrNeed.MergeConflict]: WatchTask.MergeConflict,
    [PrNeed.Comments]: WatchTask.Comments,
    [PrNeed.Tests]: WatchTask.Tests,
    /** Re-requested in code, before any pass. */
    [PrNeed.ReRequestReview]: undefined,
    [PrNeed.MergeBlocked]: WatchTask.MergeBlocked,
};

const watchPassResultShape = defineShape({
    isExited: false,
});

const watchStateShape = defineShape(
    recordShape({
        keys: '',
        values: unknownShape(),
    }),
);

const watchEntryShape = defineShape({
    isEnabled: false,
    status: enumShape(WatchModeStatus),
    /** Why watch mode stopped or paused, or what it is waiting on. */
    message: '',
    /** Pushes since a human last stepped in. */
    pushCount: 0,
    /** The array's default holds one placeholder; {@link defaultEntry} starts it empty. */
    pushLog: [''],
    /** ISO time of the latest human review or comment already counted. */
    lastHumanActivityAt: '',
    /** False until the first check after watch mode is turned on. */
    hasChecked: false,
    /** Consecutive checks that found checks pending and nothing else to do. */
    pendingPolls: 0,
    /** Whether the PR's checks were still running at the last check that asked GitHub. */
    hasPendingChecks: false,
    /**
     * The PR state, from {@link createIdleStateKey}, that the last pass pushed nothing for. No pass
     * is sent again until the PR moves on from it.
     */
    idleStateKey: '',
    /** The PR's base commit when `idleStateKey` was set. */
    idleBaseSha: '',
    /** Unix milliseconds when `idleStateKey` was set. */
    idleAt: 0,
    failureCount: 0,
    /** Passes in a row whose Watch thread failed before finishing. */
    exitedPassCount: 0,
    /**
     * The PR whose closing or merge stopped watch mode, 0 otherwise. Watch mode turns back on once
     * the branch has a different open PR.
     */
    closedPrNumber: 0,
    /** Unix milliseconds. */
    lastCheckAt: 0,
    /** Unix milliseconds of the last pass sent to check whether a merge guard's condition is met. */
    mergeGuardCheckAt: 0,
    /**
     * The local HEAD and the app's shared PR polling's fingerprint of the PR, as of the last full
     * check. Checks skip asking GitHub about the PR while it holds still.
     */
    prChangeKey: '',
    /** Unix milliseconds of the last check that asked GitHub about the PR itself. */
    fullCheckAt: 0,
    /**
     * The watching message that a pause for GitHub or for the folder's busy AI tabs replaced. A
     * check that finds the PR unchanged puts it back rather than asking GitHub about the PR again.
     * Empty when the pause replaced anything else, since that needs a full check to pick back up.
     */
    resumeMessage: '',
    /**
     * ISO time watch mode pushed code the viewer hasn't reviewed, empty once the viewer approves or
     * requests changes after it. Every reply a pass posts is a review by the viewer's own account,
     * and GitHub silently drops an account's pending review request when that account reviews, so
     * the request is made again on each check until the viewer answers it.
     */
    viewerReviewOwedAt: '',
    /** Why `viewerReviewOwedAt` is set, for the review request's note. */
    viewerReviewOwedReason: '',
    /** The `viewerReviewOwedAt` whose review request already left its note on the PR. */
    viewerReviewNotedAt: '',
    /** The Watch pass being run or checked. */
    pass: nullableShape({
        /** Unix milliseconds. */
        sentAt: 0,
        headSha: '',
        tasks: [enumShape(WatchTask)],
        work: nullableShape(watchPrWorkShape),
        /** Saved once the thread ends so a failed PR read can resume the same pass. */
        result: nullableShape(watchPassResultShape),
    }),
});

type WatchEntry = typeof watchEntryShape.runtimeType;

export type WatchModeDeps = SelectFrom<PluginServerHost, {listFolderPrStatuses: true}>;

const watchState: {
    entries: Readonly<Record<string, Readonly<WatchEntry>>>;
    lastSavedContents: string | undefined;
    /** Folders with a run in progress, so a slow run is never overlapped by the next one. */
    runningFolders: Map<string, AbortController>;
    deps: WatchModeDeps | undefined;
} = {
    entries: {},
    lastSavedContents: undefined,
    runningFolders: new Map(),
    deps: undefined,
};

const gitHubPauseReasons: Readonly<Record<GitHubPollingDisableReason, string>> = {
    [GitHubPollingDisableReason.RateLimited]: "GitHub's rate limit is used up",
    [GitHubPollingDisableReason.Unauthenticated]:
        'GitHub rejected the sign-in. Run `gh auth login`',
    [GitHubPollingDisableReason.Unavailable]: 'The GitHub CLI did not return a response',
};

const maxPushCount = 10;
/**
 * Passes that may run at once across all watched folders, scaled to the CPU's core count. A merge
 * to a shared base branch can give every watched PR a conflict together, and each pass then rebases
 * and reinstalls dependencies, which pinned the CPU when they all ran at once.
 */
const maxRunningPassCount = Math.max(4, Math.floor(availableParallelism() / 4));
/** Folders whose pass has passed the running-pass limit check but isn't recorded on its entry yet. */
const startingPassFolders = new Set<string>();
const maxPendingPolls = 36;

/**
 * The shape's default, minus the placeholders a shape default carries for its array and nullable
 * fields.
 */
const defaultEntry: Readonly<WatchEntry> = {
    ...watchEntryShape.default,
    pushLog: [],
    pass: undefined,
};

/**
 * Why watch mode keeps a folder's PR from being ready to review: a pass is running, or the PR's
 * checks, which can fail or bring review comments for a pass to address, are still running.
 * Undefined while watch mode is off or idle.
 */
export function getWatchModeReviewNotReadyReason(folder: string) {
    const entry = watchState.entries[folder];
    if (!entry?.isEnabled) {
        return undefined;
    } else if (entry.status === WatchModeStatus.Working) {
        return PrReviewNotReadyReason.WatchModeWorking;
    } else if (entry.hasPendingChecks) {
        return PrReviewNotReadyReason.ChecksRunning;
    } else {
        return undefined;
    }
}

/** Spares each sidebar read from rebuilding a folder's info while its entry is unchanged. */
const watchModeInfoByEntry = new WeakMap<Readonly<WatchEntry>, Readonly<FolderInfo['watchMode']>>();
const offWatchModeInfo = Object.freeze({
    status: WatchModeStatus.Off,
    message: '',
    sessionId: '',
});

/** What the sidebar shows for a folder. */
export function getWatchModeInfo(folder: string) {
    const entry = watchState.entries[folder];
    if (!entry) {
        return offWatchModeInfo;
    }
    const cached = watchModeInfoByEntry.get(entry);
    if (cached) {
        return cached;
    }
    const status = entry.isEnabled ? entry.status : WatchModeStatus.Off;
    const message = status === entry.status ? entry.message : '';
    const watchMode =
        status === WatchModeStatus.Off && isSettledStop(message)
            ? offWatchModeInfo
            : Object.freeze({
                  status,
                  message,
                  sessionId: '',
              });
    watchModeInfoByEntry.set(entry, watchMode);
    return watchMode;
}

/**
 * Stops that leave nothing for the user to do, so the sidebar shows no watch icon for them. Matches
 * on the stored message so entries saved before this check existed are covered too.
 */
function isSettledStop(message: string) {
    return (
        !message ||
        message === reviewCopyStopMessage ||
        message === defaultBranchStopMessage ||
        /^(?:Merged PR #\d+\.|PR #\d+ was )/.test(message)
    );
}

/** Keeps a slow save from landing after, and overwriting, a newer one. */
const saveQueue = new PromiseQueue();

async function saveEntries() {
    const contents = JSON.stringify(watchState.entries, undefined, 4);
    try {
        await saveQueue.add(async () => {
            if (contents === watchState.lastSavedContents) {
                return;
            }
            await writeFileAtomically({
                path: watchModeStatePath,
                contents,
            });
            watchState.lastSavedContents = contents;
        });
    } catch (error) {
        log.warning(`Failed to save watch mode state: ${extractErrorMessage(error)}`);
    }
}

async function updateEntry(folder: string, update: Readonly<Partial<WatchEntry>>) {
    const nextEntry: Readonly<WatchEntry> = {
        ...(watchState.entries[folder] || defaultEntry),
        ...update,
    };
    watchState.entries = {
        ...watchState.entries,
        [folder]: nextEntry,
    };
    await saveEntries();
    return nextEntry;
}

async function pauseWatching({
    folder,
    entry,
    message,
}: Readonly<{folder: string; entry: Readonly<WatchEntry>; message: string}>) {
    if (
        watchState.entries[folder] !== entry ||
        (entry.status === WatchModeStatus.Paused && entry.message === message)
    ) {
        return;
    }
    await updateEntry(folder, {
        status: WatchModeStatus.Paused,
        message,
        resumeMessage:
            entry.status === WatchModeStatus.Watching ? entry.message : entry.resumeMessage,
    });
}

async function stopWatching({
    folder,
    message,
    closedPrNumber,
}: Readonly<{folder: string; message: string; closedPrNumber?: number | undefined}>) {
    if (closedPrNumber && !watchState.entries[folder]?.isEnabled) {
        return;
    }
    await updateEntry(folder, {
        isEnabled: false,
        status: WatchModeStatus.Off,
        message,
        pass: undefined,
        closedPrNumber: closedPrNumber || 0,
    });
}

const watchFoldersByEntries = new WeakMap<
    typeof watchState.entries,
    Readonly<{
        enabledFolders: ReadonlyArray<string>;
        stoppedEntriesByFolder: ReadonlyMap<string, Readonly<WatchEntry>>;
    }>
>();

function readWatchFolders() {
    const entries = watchState.entries;
    return getOrSetFromMap(watchFoldersByEntries, entries, () => {
        const enabledFolders: string[] = [];
        const stoppedEntriesByFolder = new Map<string, Readonly<WatchEntry>>();
        getObjectTypedKeys(entries).forEach((folder) => {
            const entry = entries[folder];
            if (entry?.isEnabled) {
                enabledFolders.push(folder);
            } else if (entry?.closedPrNumber) {
                stoppedEntriesByFolder.set(folder, entry);
            }
        });
        return {
            enabledFolders,
            stoppedEntriesByFolder,
        };
    });
}

/**
 * Status rows already known to have a normalized path, so repeated passes over the same cached rows
 * skip `normalizePath`.
 */
const canonicalPrStatusRows = new WeakSet<
    ReturnType<WatchModeDeps['listFolderPrStatuses']>[number]
>();

/**
 * Turns watch mode back on in each folder it stopped in because the PR closed or merged, once the
 * folder list finds a different open PR on the branch.
 */
async function resumeFoldersWithNewPr(deps: Readonly<WatchModeDeps>) {
    const {stoppedEntriesByFolder} = readWatchFolders();
    if (!stoppedEntriesByFolder.size) {
        return;
    }
    const foldersByPath = new Map<
        string,
        ReturnType<WatchModeDeps['listFolderPrStatuses']>[number]
    >();
    /** Stops scanning the folder list as soon as every stopped folder has its status. */
    for (const info of deps.listFolderPrStatuses()) {
        const isCanonical = canonicalPrStatusRows.has(info);
        const path = isCanonical ? info.path : normalizePath(info.path);
        if (!isCanonical && path === info.path) {
            canonicalPrStatusRows.add(info);
        }
        if (stoppedEntriesByFolder.has(path) && !foldersByPath.has(path)) {
            foldersByPath.set(path, info);
            if (foldersByPath.size === stoppedEntriesByFolder.size) {
                break;
            }
        }
    }
    let resuming: Promise<void>[] | undefined;
    stoppedEntriesByFolder.forEach((entry, folder) => {
        const info = foldersByPath.get(folder);
        if (!info || finishedPrStatuses[info.prStatus] || watchState.entries[folder] !== entry) {
            return;
        }
        const prNumber = Number(info.prUrl?.split('/').at(-1));
        if (prNumber && prNumber !== entry.closedPrNumber) {
            resuming ||= [];
            resuming.push(
                resumeFolderForPr({
                    folder,
                    prNumber,
                }),
            );
        }
    });
    if (resuming) {
        await Promise.all(resuming);
    }
}

async function resumeFolderForPr({folder, prNumber}: Readonly<{folder: string; prNumber: number}>) {
    log.info(`Watching ${folder} again for its new PR #${prNumber}.`);
    await setWatchMode({
        folder,
        isEnabled: true,
    });
}

export async function setWatchMode({
    folder: folderPath,
    isEnabled,
}: Readonly<{
    folder: string;
    isEnabled: boolean;
}>) {
    const folder = normalizePath(folderPath);
    watchState.runningFolders.get(folder)?.abort();
    if (isEnabled) {
        await updateEntry(folder, {
            ...defaultEntry,
            isEnabled: true,
            status: WatchModeStatus.Watching,
            message: 'Checking the PR.',
        });
        void runFolder(folder);
    } else {
        /** A pass already running finishes in its tab; it just isn't followed up. */
        await stopWatching({
            folder,
            message: '',
        });
    }
}

const reviewCopyStopMessage = 'This is a manual-review copy, not a branch to watch.';
const defaultBranchStopMessage = "This is the repo's default branch, so there is no PR to open.";

/** An unreadable settings file leaves automatic watch mode on, like the setting's default. */
async function isAutoWatchModeDisabled() {
    return !!(
        await readReviewHost()
            .loadSettings()
            .catch(() => undefined)
    )?.disableAutoWatchMode;
}

/**
 * Turns watch mode on in the checkout a `/manual-review here` review came from, once the review's
 * approval or change request posts.
 */
async function watchNewlyReviewedCheckouts({
    deps,
    changedEntries,
}: Readonly<{
    deps: Readonly<WatchModeDeps>;
    changedEntries: ReadonlyArray<ListedManualReviewEntry>;
}>) {
    const candidates = filterMap(
        changedEntries,
        ({entry: {folder, isPending, status}, owner, repoName, branchName}) => {
            if (
                !folder ||
                isPending ||
                !status ||
                !postedVerdictStatuses[status] ||
                !isReviewFolder(folder)
            ) {
                return undefined;
            }
            return {
                owner,
                repoName,
                branchName,
                folder,
            };
        },
        check.isDefined,
    );
    if (!candidates.length || (await isAutoWatchModeDisabled())) {
        return;
    }
    const hereCopyBranches = await awaitedFilter(candidates, ({folder}) => {
        return isManualReviewHereCopy(folder);
    });
    await Promise.all(
        (
            await findReviewedCheckouts({
                deps,
                branches: hereCopyBranches,
            })
        ).map(async (folder) => {
            if (folder && !watchState.entries[folder]?.isEnabled) {
                await setWatchMode({
                    folder,
                    isEnabled: true,
                });
            }
        }),
    );
}

/** The ring status a posted verdict leaves its PR in until GitHub's own answer replaces it. */
const postedVerdictPrStatuses: Readonly<Record<ManualReviewStatus, PrStatus | undefined>> = {
    [ManualReviewStatus.Approved]: PrStatus.Approved,
    [ManualReviewStatus.RequestedChanges]: PrStatus.ChangesRequested,
    [ManualReviewStatus.Aborted]: undefined,
    [ManualReviewStatus.Commented]: undefined,
    [ManualReviewStatus.PostFailed]: undefined,
    [ManualReviewStatus.Started]: undefined,
};

/**
 * Shows a just-posted verdict on the rings of every folder with that PR without asking GitHub, and
 * checks the watched ones right away, so watch mode doesn't sit on "waiting for your review" until
 * its next scheduled check.
 */
async function applyPostedVerdicts({
    deps,
    changedEntries,
}: Readonly<{
    deps: Readonly<WatchModeDeps>;
    changedEntries: ReadonlyArray<ListedManualReviewEntry>;
}>) {
    const verdictEntries = filterMap(
        changedEntries,
        ({entry, ...branch}) => {
            const status = entry.status && postedVerdictPrStatuses[entry.status];
            if (entry.isPending || !entry.prUrl || !status) {
                return undefined;
            }
            return {
                ...branch,
                prUrl: entry.prUrl,
                status,
            };
        },
        check.isDefined,
    );
    if (!verdictEntries.length) {
        return;
    }
    const foldersByPrUrl = new Map<
        string,
        ReturnType<WatchModeDeps['listFolderPrStatuses']>[number][]
    >();
    verdictEntries.forEach(({prUrl}) => {
        if (!foldersByPrUrl.has(prUrl)) {
            foldersByPrUrl.set(prUrl, []);
        }
    });
    /** Only the folders on a verdict's PR are collected, so every other folder is skipped ungrouped. */
    deps.listFolderPrStatuses().forEach((folder) => {
        foldersByPrUrl.get(folder.prUrl || '')?.push(folder);
    });
    await Promise.all(
        verdictEntries.flatMap(({owner, repoName, branchName, prUrl, status}) => {
            return (foldersByPrUrl.get(prUrl) || []).map(async ({path, prStatus, prBaseBranch}) => {
                /** Unresolved threads outrank an approval, as they do in GitHub's own status. */
                if (status !== PrStatus.Approved || prStatus !== PrStatus.UnresolvedComments) {
                    await readReviewHost().recordFolderPrStatus({
                        folder: path,
                        slug: {
                            owner,
                            name: repoName,
                        },
                        branchName,
                        prInfo: {
                            url: prUrl,
                            status,
                            baseBranch: prBaseBranch || undefined,
                        },
                    });
                }
                await runFolder(path, {
                    resetCheckTimes: true,
                });
            });
        }),
    );
}

/**
 * Turns watch mode on in the sidebar checkout of each PR in the Assignee list. Only a folder watch
 * mode has never tracked qualifies, so turning watch mode off, or it stopping on its own, sticks.
 */
async function watchAssignedCheckouts({
    deps,
    pullRequests,
}: Readonly<{
    deps: Readonly<WatchModeDeps>;
    pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>;
}>) {
    if (await isAutoWatchModeDisabled()) {
        return;
    }
    const folders = await findReviewedCheckouts({
        deps,
        branches: pullRequests.filter((pullRequest) => pullRequest.branchName),
    });
    const foldersToWatch = new Set<string>();
    folders.forEach((checkoutPath) => {
        if (!checkoutPath) {
            return;
        }
        const folder = normalizePath(checkoutPath);
        const entry = watchState.entries[folder];
        /**
         * A stop for being on a review branch says nothing about the user's wishes, and the
         * checkout is back on the PR's branch by the time it's found here.
         */
        if (!entry || (!entry.isEnabled && entry.message === reviewCopyStopMessage)) {
            foldersToWatch.add(folder);
        }
    });
    if (foldersToWatch.size) {
        await Promise.all(
            Array.from(foldersToWatch, (folder) => {
                return setWatchMode({
                    folder,
                    isEnabled: true,
                });
            }),
        );
    }
}

/**
 * Turns watch mode on in a worktree whose branch just got its first PR. Only a folder watch mode
 * has never tracked qualifies, so turning watch mode off, or it stopping on its own, sticks.
 */
async function watchNewWorktreePr(info: Readonly<FolderInfo>) {
    const folder = normalizePath(info.path);
    if (
        !info.parentRepoPath ||
        !info.prUrl ||
        finishedPrStatuses[info.prStatus] ||
        isReviewFolder(folder) ||
        (await isAutoWatchModeDisabled()) ||
        watchState.entries[folder]
    ) {
        return;
    }
    log.info(`Watching ${folder} for its new PR ${info.prUrl}.`);
    await setWatchMode({
        folder,
        isEnabled: true,
    });
}

/** Undefined when git fails. */
async function runGit(folder: string, args: ReadonlyArray<string>) {
    return (await tryGit(folder, args))?.trim();
}

/** How the checkout differs from the PR's head commit. */
async function readLocalState({
    folder,
    branch,
    headSha,
    signal,
}: Readonly<{
    folder: string;
    branch: string;
    headSha: string;
    signal: AbortSignal;
}>) {
    signal.throwIfAborted();
    const {headSha: checkoutHead, status} = await readCheckoutState({
        folder,
        signal,
    });
    signal.throwIfAborted();
    const isDirty = /(?:^|\n)(?!# )[^\n]/.test(
        assertWrap.isDefined(status, `git status failed in ${folder}.`),
    );
    const localHeadSha = headSha
        ? assertWrap.isDefined(checkoutHead, `Couldn't read HEAD in ${folder}.`)
        : checkoutHead || '';
    if (!headSha || localHeadSha === headSha) {
        return {
            isDirty,
            aheadCount: 0,
            behindCount: 0,
            localHeadSha,
        };
    }
    const compareArgs = [
        'rev-list',
        '--left-right',
        '--count',
        `${localHeadSha}...${headSha}`,
    ];
    const localCounts = await runGit(folder, compareArgs);
    if (localCounts == undefined) {
        signal.throwIfAborted();
        /** The PR's head commit may have been pushed from elsewhere, so it isn't always local yet. */
        await runGit(folder, [
            'fetch',
            '--quiet',
            'origin',
            branch,
        ]);
        signal.throwIfAborted();
    }
    const counts = assertWrap
        .isDefined(
            localCounts || (await runGit(folder, compareArgs)),
            `Couldn't compare ${folder} with the PR's head commit.`,
        )
        .split(/\s+/)
        .map(Number);
    return {
        isDirty,
        aheadCount: counts[0] || 0,
        behindCount: counts[1] || 0,
        localHeadSha,
    };
}

async function readCheckoutState({
    folder,
    forFingerprint,
    signal,
}: Readonly<
    {
        folder: string;
    } & PartialWithUndefined<{
        forFingerprint: boolean;
        signal: AbortSignal;
    }>
>) {
    const statusArgs = [
        'status',
        '--porcelain=v2',
        ...(forFingerprint ? ['--untracked-files=all'] : []),
    ];
    const statusWithBranch = await runGit(folder, [
        ...statusArgs,
        '--branch',
        '--no-ahead-behind',
    ]);
    signal?.throwIfAborted();
    /**
     * Stored fingerprints omit branch headers, so a change to the upstream doesn't count as an
     * edit.
     */
    const [
        headSha,
        status,
    ] =
        statusWithBranch == undefined
            ? await Promise.all([
                  runGit(folder, [
                      'rev-parse',
                      'HEAD',
                  ]),
                  runGit(
                      folder,
                      forFingerprint
                          ? statusArgs
                          : [
                                'status',
                                '--porcelain',
                            ],
                  ),
              ])
            : [
                  /^# branch\.oid ([0-9a-f]+)$/m.exec(statusWithBranch)?.[1],
                  forFingerprint
                      ? statusWithBranch.replace(/^# branch\.[^\n]*(?:\n|$)/gm, '')
                      : statusWithBranch,
              ];
    return {
        headSha,
        status,
    };
}

async function readUntrackedFileFingerprint(path: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    try {
        const info = await lstat(path);
        if (info.isSymbolicLink()) {
            return `link:${await readlink(path)}`;
        } else if (!info.isFile()) {
            return undefined;
        }
        const file = await open(
            path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const digest = createHash('sha256').setEncoding('hex');
        await pipeline(
            file.createReadStream({
                signal,
            }),
            digest,
        );
        const value: unknown = digest.read();
        return check.isString(value) ? value : undefined;
    } catch {
        signal?.throwIfAborted();
        return undefined;
    }
}

async function readUntrackedState(folder: string, signal?: AbortSignal) {
    /** `git status` quotes unusual paths, while `ls-files -z` preserves them verbatim. */
    const paths = await tryGit(folder, [
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
    ]);
    if (!paths) {
        return undefined;
    }
    const fingerprints: [
        path: string,
        fingerprint: string | undefined,
    ][] = [];
    /** The reader hands out one path at a time, so the path list is never split into an array. */
    const readPath = createNulRecordReader(paths);
    for (let path = readPath(); path != undefined; path = readPath()) {
        fingerprints.push([
            path,
            await readUntrackedFileFingerprint(join(folder, path), signal),
        ]);
    }
    return JSON.stringify(fingerprints);
}

/** Fingerprints staged and working changes, including the contents of untracked files. */
export async function createLocalStateKey(folder: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const {headSha, status} = await readCheckoutState({
        folder,
        forFingerprint: true,
        signal,
    });
    signal?.throwIfAborted();
    const hasTrackedChanges = status == undefined || /(?:^|\n)(?!\? )[^\n]/.test(status);
    const hasUntrackedFiles = status != undefined && /(?:^|\n)\? /.test(status);
    const [
        trackedDiff,
        untrackedState,
    ] = await Promise.all([
        hasTrackedChanges
            ? runGit(folder, [
                  'diff',
                  'HEAD',
              ])
            : '',
        hasUntrackedFiles ? readUntrackedState(folder, signal) : undefined,
    ]);
    signal?.throwIfAborted();
    const digest = createHash('sha256')
        .update(headSha || '')
        .update('\n')
        .update(status || '')
        .update('\n')
        .update(trackedDiff || '');
    if (untrackedState) {
        digest.update('\n').update(untrackedState);
    }
    return digest.digest('hex');
}

export async function readDefaultBranch(folder: string) {
    const originHead = await runGit(folder, [
        'rev-parse',
        '--abbrev-ref',
        'origin/HEAD',
    ]);
    return (originHead || '').replace(/^origin\//, '');
}

/**
 * A force-push can skip the review diff when the base changed and the commit subjects still match
 * in order. An amend on the same base can also keep its subject, so it still needs a review diff.
 * Git failures leave the push for the review diff too.
 */
async function isRebaseOnlyPush({
    folder,
    baseBranch,
    oldHeadSha,
    newHeadSha,
}: Readonly<{
    folder: string;
    baseBranch: string;
    oldHeadSha: string;
    newHeadSha: string;
}>) {
    if (!isSafeBranchName(baseBranch)) {
        log.warning(
            `Treating a push to ${folder} as real: unsafe base branch name ${JSON.stringify(baseBranch)}.`,
        );
        return false;
    }
    const isFetched =
        (await runGit(folder, [
            'fetch',
            '--quiet',
            'origin',
            baseBranch,
        ])) != undefined;
    const isFastForward =
        (await runGit(folder, [
            'merge-base',
            '--is-ancestor',
            oldHeadSha,
            newHeadSha,
        ])) != undefined;
    if (!isFetched || isFastForward) {
        return false;
    }
    const baseRef = `origin/${baseBranch}`;
    const heads = [
        oldHeadSha,
        newHeadSha,
    ];
    const [
        oldSubjects,
        newSubjects,
    ] = await Promise.all(
        heads.map(async (headSha) => {
            return await runGit(folder, [
                'log',
                '--format=%s',
                `${baseRef}..${headSha}`,
            ]);
        }),
    );
    if (!newSubjects || oldSubjects !== newSubjects) {
        return false;
    }
    const [
        oldBase,
        newBase,
    ] = await Promise.all(
        heads.map(async (headSha) => {
            return await runGit(folder, [
                'merge-base',
                baseRef,
                headSha,
            ]);
        }),
    );
    return !!oldBase && !!newBase && oldBase !== newBase;
}

/**
 * A Markdown list of the commits a push added, one `<short sha> <subject>` per item. Leaves out
 * commits a rebase only replayed and commits that came from the base branch. Empty when git fails.
 */
async function listPushedCommits({
    folder,
    baseBranch,
    oldHeadSha,
    newHeadSha,
}: Readonly<{
    folder: string;
    baseBranch: string;
    oldHeadSha: string;
    newHeadSha: string;
}>) {
    return (
        (await runGit(folder, [
            'log',
            '--format=- %h %s',
            '--no-merges',
            '--cherry-pick',
            '--right-only',
            `${oldHeadSha}...${newHeadSha}`,
            `^origin/${baseBranch}`,
        ])) || ''
    );
}

/**
 * Requests review from `logins`, then re-reads the request and repeats it for anyone it no longer
 * lists. A review by the requesting account that GitHub files moments before, such as the note
 * {@link requestReviews} leaves, can clear the account's own request after GitHub accepted it, and
 * no removal event shows on the PR. Its return type is annotated because it calls itself.
 */
async function requestReviewersUntilHeld({
    folder,
    reviewersPath,
    logins,
    checksLeft,
    shouldStart,
}: Readonly<{
    folder: string;
    reviewersPath: string;
    logins: ReadonlyArray<string>;
    checksLeft: number;
    shouldStart: () => boolean;
}>): Promise<void> {
    if (!shouldStart()) {
        return;
    }
    await runGhIn(
        folder,
        [
            'api',
            '-X',
            'POST',
            reviewersPath,
            ...logins.flatMap((login) => {
                return [
                    '-f',
                    `reviewers[]=${login}`,
                ];
            }),
        ],
        shouldStart,
    );
    if (!checksLeft || !shouldStart()) {
        return;
    }
    await wait({
        seconds: 10,
    });
    if (!shouldStart()) {
        return;
    }
    const requestedLogins = (
        await runGhIn(
            folder,
            [
                'api',
                reviewersPath,
                '--jq',
                '.users[].login',
            ],
            shouldStart,
        )
    ).split('\n');
    const droppedLogins = logins.filter((login) => !requestedLogins.includes(login));
    if (droppedLogins.length) {
        await requestReviewersUntilHeld({
            folder,
            reviewersPath,
            logins: droppedLogins,
            checksLeft: checksLeft - 1,
            shouldStart,
        });
    }
}

/**
 * Also leaves a file comment on the PR's first file with `reason`, for the reviewers to resolve.
 * The comment goes first: GitHub files it as a review by the account posting it, and that review
 * clears the account's own request when the account is one of the reviewers.
 */
async function requestReviews({
    folder,
    slug,
    prCheck,
    logins,
    reason,
    isRepeat,
    onNotePosted,
    shouldStart,
}: Readonly<{
    folder: string;
    slug: Readonly<RepoSlug>;
    prCheck: Readonly<PrCheck>;
    logins: ReadonlyArray<string>;
    reason: string;
    /** Skips the note, which an earlier request for the same reason already left. */
    isRepeat?: boolean | undefined;
    onNotePosted?: (() => MaybePromise<void>) | undefined;
    shouldStart: () => boolean;
}>) {
    if (!shouldStart()) {
        return;
    }
    /** GitHub rejects a review request for the PR's author. */
    const newReviewers = logins.filter((login) => {
        return login !== prCheck.authorLogin && !prCheck.requestedReviewers.includes(login);
    });
    if (!newReviewers.length) {
        return;
    }
    try {
        const firstFile = isRepeat
            ? undefined
            : parseJsonWithShape(
                  await runGhIn(
                      folder,
                      [
                          'api',
                          `repos/${slug.owner}/${slug.name}/pulls/${prCheck.number}/files?per_page=1`,
                          '--jq',
                          '{filename: .[0].filename}',
                      ],
                      shouldStart,
                  ),
                  defineShape({
                      filename: nullableShape(''),
                  }),
              ).filename;
        if (firstFile && shouldStart()) {
            await runGhIn(
                folder,
                [
                    'api',
                    '-X',
                    'POST',
                    `repos/${slug.owner}/${slug.name}/pulls/${prCheck.number}/comments`,
                    '-f',
                    `body=${[
                        [
                            'AI: Re-requested review from ',
                            newReviewers.map((login) => '@' + login).join(', '),
                            ': ',
                            reason,
                        ].join(''),
                        reviewRequestNoteMarker,
                    ].join('\n\n')}`,
                    '-f',
                    `commit_id=${prCheck.headSha}`,
                    '-f',
                    `path=${firstFile}`,
                    '-f',
                    'subject_type=file',
                ],
                shouldStart,
            );
            if (onNotePosted && shouldStart()) {
                await onNotePosted();
            }
        }
    } catch (error) {
        if (shouldStart()) {
            log.warning(
                `Failed to explain the review request on ${prCheck.url}: ${extractErrorMessage(error)}`,
            );
        }
    }
    const outcome = await requestReviewersUntilHeld({
        folder,
        reviewersPath: `repos/${slug.owner}/${slug.name}/pulls/${prCheck.number}/requested_reviewers`,
        logins: newReviewers,
        checksLeft: isRepeat ? 0 : 3,
        shouldStart,
    }).catch(ensureError);
    if (outcome instanceof Error && shouldStart()) {
        throw outcome;
    }
}

/** Squash when the repo allows it, else a merge commit, else rebase. */
async function mergePr({
    folder,
    prCheck,
    entry,
}: Readonly<{folder: string; prCheck: Readonly<PrCheck>; entry: Readonly<WatchEntry>}>) {
    try {
        const settings = await runGhIn(folder, [
            'repo',
            'view',
            '--json',
            'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed',
        ]);
        if (watchState.entries[folder] !== entry) {
            return false;
        }
        const allowed = parseJsonWithShape(
            settings,
            defineShape({
                squashMergeAllowed: false,
                mergeCommitAllowed: false,
                rebaseMergeAllowed: false,
            }),
        );
        const method = allowed.squashMergeAllowed
            ? '--squash'
            : allowed.mergeCommitAllowed
              ? '--merge'
              : '--rebase';
        /** Pinned to the head commit that was checked, so a push that lands meanwhile isn't merged. */
        await runGhCommand({
            cwd: folder,
            args: [
                'pr',
                'merge',
                String(prCheck.number),
                method,
                '--match-head-commit',
                prCheck.headSha,
            ],
            shouldStart() {
                return watchState.entries[folder] === entry;
            },
        });
        return true;
    } catch (error) {
        if (watchState.entries[folder] === entry) {
            throw error;
        }
        return false;
    }
}

/** Linear identifiers in the PR's title, branch, or body, for the AI to confirm. */
function* findTicketCandidates(prCheck: Readonly<PrCheck> | undefined, branch: string) {
    for (const text of [
        prCheck?.title || '',
        branch,
    ]) {
        for (const match of text.matchAll(/\b[a-z]+-\d+/gi)) {
            yield match[0].toUpperCase();
        }
    }
    for (const match of (prCheck?.body || '').matchAll(
        /linear\.app\/\S*?\/issue\/([a-z]+-\d+)/gi,
    )) {
        yield assertWrap.isDefined(match[1]).toUpperCase();
    }
}

type WatchPassRequest = Readonly<{
    folder: string;
    tasks: ReadonlyArray<WatchTask>;
    prCheck: Readonly<PrCheck>;
    branch: string;
}>;

async function writePassFile({folder, tasks, prCheck, branch}: WatchPassRequest) {
    const passDir = join(watchModePassDir, createHash('sha256').update(folder).digest('hex'));
    /**
     * A new path every pass. With the same path each time, a long-running Watch thread answered
     * from the copy it read in an earlier pass instead of reading the file again.
     */
    const passFilePath = join(passDir, `${Date.now()}.md`);
    await rm(passDir, {
        recursive: true,
        force: true,
    });
    await mkdir(passDir, {
        recursive: true,
    });
    await writeFile(
        passFilePath,
        [
            '# Watch mode pass',
            '',
            `checkout: ${folder}`,
            `branch: ${branch}`,
            '',
            '## Tasks',
            '',
            ...tasks.map((task) => {
                if (task !== WatchTask.LinearTicket) {
                    return `- ${task}`;
                }
                const ticketCandidates = removeDuplicates([
                    ...findTicketCandidates(prCheck, branch),
                ]);
                const ticketNote = ticketCandidates.length
                    ? `candidates to confirm: ${ticketCandidates.join(', ')}`
                    : 'no candidates found';
                return `- ${task}: ${ticketNote}`;
            }),
            '',
            '## PR check',
            '',
            formatPrCheck(prCheck),
            '',
        ].join('\n'),
    );
    return passFilePath;
}

function hasWatchPassCapacity() {
    let remainingPasses = maxRunningPassCount - startingPassFolders.size;
    if (remainingPasses <= 0) {
        return false;
    }
    for (const folder in watchState.entries) {
        if (!Object.hasOwn(watchState.entries, folder)) {
            continue;
        }
        const entry = watchState.entries[folder];
        if (
            entry?.isEnabled &&
            entry.status === WatchModeStatus.Working &&
            entry.pass &&
            !entry.pass.result
        ) {
            remainingPasses--;
            if (!remainingPasses) {
                return false;
            }
        }
    }
    return true;
}

async function startPass({folder, tasks, prCheck, branch}: WatchPassRequest) {
    const entry = watchState.entries[folder];
    if (!entry?.isEnabled) {
        return;
    }
    function isCurrent() {
        return watchState.entries[folder] === entry;
    }
    try {
        const threadStatus = await readReviewThreadStatus({
            folder,
            origin: ThreadOrigin.Watch,
        });
        if (!isCurrent()) {
            return;
        } else if (threadStatus === PaneStatus.Stalled) {
            await updateEntry(folder, {
                status: WatchModeStatus.Paused,
                message: "Waiting for you to answer the Watch thread's request.",
            });
            return;
        } else if (busyPaneStatuses[threadStatus]) {
            await updateEntry(folder, {
                status: WatchModeStatus.Working,
                message: 'Waiting for the Watch thread to finish what it is doing.',
            });
            return;
        }
        if (!hasWatchPassCapacity()) {
            await updateEntry(folder, {
                status: WatchModeStatus.Watching,
                message: "Waiting for other folders' watch passes to finish.",
            });
            return;
        }
        startingPassFolders.add(folder);
        const orderedTasks = watchTaskOrder.filter((task) => tasks.includes(task));
        const passFilePath = await writePassFile({
            folder,
            tasks: orderedTasks,
            prCheck,
            branch,
        });
        if (!isCurrent()) {
            return;
        }
        const build = await readReviewBuild();
        if (!isCurrent()) {
            return;
        }
        await build.sendToPluginThread({
            cwd: folder,
            origin: ThreadOrigin.Watch,
            prUrl: prCheck.url,
            text: `Agent Storm watch mode pass for: ${orderedTasks.join(', ')}. Read this pass's new file ${passFilePath} and follow ${watchModeInstructionsPath} for its tasks and PR check. Re-read that file every pass, since it changes.`,
        });
        if (isCurrent()) {
            await updateEntry(folder, {
                status: WatchModeStatus.Working,
                message: `Working on: ${orderedTasks.join(', ')}.`,
                pass: {
                    sentAt: Date.now(),
                    headSha: prCheck.headSha,
                    tasks: orderedTasks,
                    work: pickObjectKeys(prCheck, getObjectTypedKeys(watchPrWorkShape.default)),
                },
            });
        }
    } catch (error) {
        if (isCurrent()) {
            throw error;
        }
    } finally {
        startingPassFolders.delete(folder);
    }
}

/** How a pass stands given its Watch thread's status. Undefined while the pass is still running. */
const passResults: Readonly<
    Record<PaneStatus, (sentAt: number) => typeof watchPassResultShape.runtimeType | undefined>
> = {
    [PaneStatus.Busy]() {
        return undefined;
    },
    [PaneStatus.Stalled]() {
        return undefined;
    },
    [PaneStatus.Exited]() {
        return {
            isExited: true,
        };
    },
    [PaneStatus.None]() {
        return {
            isExited: true,
        };
    },
    [PaneStatus.Idle](sentAt) {
        /** The turn may not have registered as busy yet right after the prompt went in. */
        return Date.now() - sentAt <
            convertDuration(
                {
                    seconds: 30,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
            ? undefined
            : {
                  isExited: false,
              };
    },
};

/** Undefined while the pass is still running. */
async function readPassResult({folder, sentAt}: Readonly<{folder: string; sentAt: number}>) {
    const status = await readReviewThreadStatus({
        folder,
        origin: ThreadOrigin.Watch,
    });
    return passResults[status](sentAt);
}

/**
 * Compacts the Watch thread once a pass ends, since the next pass starts from a fresh PR check and
 * needs none of this one's working detail.
 */
async function compactWatchThread({
    folder,
    isCurrent,
}: Readonly<{
    folder: string;
    isCurrent: () => boolean;
}>) {
    const build = await readReviewBuild();
    if (!isCurrent()) {
        return;
    }
    const thread = await build.findPluginThread({
        cwd: folder,
        origin: ThreadOrigin.Watch,
    });
    /** The next pass pauses on the request too, so there's no need to stop watch mode over it. */
    if (!isCurrent() || !thread || thread.status === AiThreadStatus.NeedsApproval) {
        return;
    }
    const currentBuild = await readReviewBuild();
    if (!isCurrent()) {
        return;
    }
    await currentBuild.compactThread(thread.id);
    try {
        await waitUntil.isTrue(
            async () => {
                return (
                    !isCurrent() ||
                    !busyPaneStatuses[
                        await readReviewThreadStatus({
                            folder,
                            origin: ThreadOrigin.Watch,
                        })
                    ]
                );
            },
            {
                interval: {
                    seconds: 2,
                },
                timeout: {
                    minutes: 3,
                },
            },
        );
    } catch {
        /** A slow compaction only delays the next pass, which waits for the thread to finish. */
    }
}

/**
 * Everything whose change could give a pass that found nothing to push something new to work on.
 * Pending checks count only as a yes or no, so a pass that ended while they were pending gets one
 * more look once they all finish.
 */
function createIdleStateKey(prCheck: Readonly<PrCheck>) {
    return JSON.stringify([
        prCheck.headSha,
        /** A conflict the last pass couldn't resolve can change when the base moves. */
        prCheck.isConflicted ? prCheck.baseSha : '',
        prCheck.needs,
        prCheck.failingChecks,
        prCheck.unresolvedThreads.map((thread) => `${thread.id} ${thread.status}`),
        prCheck.pendingCount > 0,
        prCheck.humanActivityAt,
    ]);
}

function findAnsweredAssignees({
    assignees,
    changesRequestedBy,
    unresolvedThreads,
}: Readonly<
    SelectFrom<PrCheck, {assignees: true; changesRequestedBy: true; unresolvedThreads: true}>
>) {
    const requestedAssignees = assignees.filter((login) => changesRequestedBy.includes(login));
    if (!requestedAssignees.length) {
        return requestedAssignees;
    }
    const remainingAssignees = new Set(requestedAssignees);
    const allAnswered = unresolvedThreads.some((thread) => {
        return (
            thread.status === ThreadStatus.AwaitingHuman &&
            remainingAssignees.delete(thread.openedBy) &&
            !remainingAssignees.size
        );
    });
    return allAnswered
        ? requestedAssignees
        : requestedAssignees.filter((login) => !remainingAssignees.has(login));
}

/** A manual review in one of these holds back the merge until it's done. */
const inProgressReviewStatuses: Readonly<Record<ManualReviewStatus, boolean>> = {
    [ManualReviewStatus.Started]: true,
    [ManualReviewStatus.PostFailed]: true,
    [ManualReviewStatus.Approved]: false,
    [ManualReviewStatus.RequestedChanges]: false,
    [ManualReviewStatus.Commented]: false,
    [ManualReviewStatus.Aborted]: false,
};

/** Undefined for a PR that's still open. */
const closedPrStates: Readonly<
    Record<RawPrState, {description: string; prStatus: PrStatus} | undefined>
> = {
    [RawPrState.Open]: undefined,
    [RawPrState.Merged]: {
        description: 'merged',
        prStatus: PrStatus.Merged,
    },
    [RawPrState.Closed]: {
        description: 'closed',
        prStatus: PrStatus.Closed,
    },
};

const gitCannotStartMessage = 'Git could not start.';

/**
 * GitHub can drop the viewer's review request with no removal event on the PR, so the request for
 * an answered thread is made again on each check rather than once.
 */
const viewerThreadAnswerReason =
    'watch mode answered your review threads and is waiting on your reply. Your threads are left open for you to resolve.';

/**
 * When git can't start, such as at macOS's per-user process limit, every folder reads as having no
 * branch and no remote.
 */
async function canStartGit() {
    return await runCommand(
        'git',
        [
            '--version',
        ],
        {
            timeout: gitTimeout,
        },
    ).then(
        () => true,
        () => false,
    );
}

async function checkFolder({
    folder,
    entry,
    finishedPass,
    isPassExited,
    signal,
}: Readonly<{
    folder: string;
    entry: Readonly<WatchEntry>;
    finishedPass: WatchEntry['pass'];
    /** The pass's thread failed, so it may not have finished its tasks and they get sent again. */
    isPassExited: boolean;
    signal: AbortSignal;
}>) {
    if (!(await isFolderTrusted(folder))) {
        await stopWatching({
            folder,
            message: "This folder isn't trusted, so its Watch thread can't run.",
        });
        return;
    }
    const host = readReviewHost();
    const [
        branch,
        slug,
    ] = await Promise.all([
        host.getCurrentBranch(folder),
        host.getRepoSlug(folder),
    ]);
    if ((!branch || !slug) && !(await canStartGit())) {
        throw new Error(gitCannotStartMessage);
    }
    signal.throwIfAborted();
    if (!branch) {
        /** Usually a rebase in progress, which puts the branch back once it finishes. */
        await pauseWatching({
            folder,
            entry,
            message: 'Waiting for HEAD to be back on a branch.',
        });
        return;
    } else if (!isSafeBranchName(branch)) {
        log.warning(`Not watching ${folder}: unsafe branch name ${JSON.stringify(branch)}.`);
        await stopWatching({
            folder,
            message: 'The branch name has characters watch mode does not allow.',
        });
        return;
    } else if (isReviewFolder(folder) || branch.startsWith(reviewBranchPrefix)) {
        await stopWatching({
            folder,
            message: reviewCopyStopMessage,
        });
        return;
    } else if (!slug) {
        await stopWatching({
            folder,
            message: 'This checkout has no GitHub remote.',
        });
        return;
    }
    const openPrChangeKey = await readBranchChangeKey({
        owner: slug.owner,
        repoName: slug.name,
        branch,
    });
    const prChangeKey = openPrChangeKey
        ? [
              await createLocalStateKey(folder, signal),
              openPrChangeKey,
          ].join(' ')
        : '';
    signal.throwIfAborted();
    /**
     * The batched change check reads less than a full check does, such as no thread reactions, so a
     * full check still runs now and then. A skipped check still counts toward the stuck-checks
     * limit, since the change key covers the rollup state and so changes once the checks finish.
     */
    if (
        prChangeKey &&
        prChangeKey === entry.prChangeKey &&
        !finishedPass &&
        (entry.status === WatchModeStatus.Watching || !!entry.resumeMessage) &&
        Date.now() - entry.fullCheckAt <
            convertDuration(
                {
                    minutes: 15,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
    ) {
        if (entry.resumeMessage || entry.pendingPolls) {
            await updateEntry(folder, {
                pendingPolls: entry.pendingPolls && entry.pendingPolls + 1,
                ...(entry.resumeMessage
                    ? {
                          status: WatchModeStatus.Watching,
                          message: entry.resumeMessage,
                          resumeMessage: '',
                      }
                    : {}),
            });
        }
        return;
    }
    signal.throwIfAborted();
    const {prCheck, viewerLogin} = await fetchPrCheck({
        folder,
        owner: slug.owner,
        repoName: slug.name,
        branch,
    });
    const unsyncedLocal = await readLocalState({
        folder,
        branch,
        headSha: prCheck?.headSha || '',
        signal,
    });
    signal.throwIfAborted();
    /** A checkout with nothing of its own to lose catches up to a PR pushed from somewhere else. */
    const local =
        unsyncedLocal.behindCount &&
        !unsyncedLocal.aheadCount &&
        !unsyncedLocal.isDirty &&
        (await runGit(folder, [
            'merge',
            '--ff-only',
            '--quiet',
            prCheck?.headSha || '',
        ])) != undefined
            ? await readLocalState({
                  folder,
                  branch,
                  headSha: prCheck?.headSha || '',
                  signal,
              })
            : unsyncedLocal;
    const isFirstCheck = !entry.hasChecked;
    const ticketTasks =
        isFirstCheck && findTicketCandidates(prCheck, branch).next().done
            ? [WatchTask.LinearTicket]
            : [];
    const isNewPush = !!finishedPass && !!prCheck && prCheck.headSha !== finishedPass.headSha;
    /**
     * Another checkout, such as a reviewer's own watch mode, can push this branch while the pass
     * runs. That push leaves this checkout behind instead of on the new head.
     */
    const isPassPush = isNewPush && unsyncedLocal.localHeadSha === prCheck.headSha;
    await updateEntry(folder, {
        hasPendingChecks: !!prCheck?.pendingCount,
        hasChecked: true,
        failureCount: 0,
        prChangeKey,
        fullCheckAt: Date.now(),
        resumeMessage: '',
    });
    signal.throwIfAborted();

    if (!prCheck) {
        const defaultBranch = await readDefaultBranch(folder);
        signal.throwIfAborted();
        if (branch === defaultBranch) {
            await stopWatching({
                folder,
                message: defaultBranchStopMessage,
            });
            return;
        }
        /** Starts over, since the PR this branch gets has nothing to do with an earlier branch's. */
        await updateEntry(folder, {
            ...defaultEntry,
            isEnabled: true,
            status: WatchModeStatus.Paused,
            message: 'Waiting for this branch to have an open PR.',
            lastCheckAt: Date.now(),
        });
        return;
    }
    const closedState = closedPrStates[prCheck.state];
    if (closedState) {
        await stopWatching({
            folder,
            message: `PR #${prCheck.number} was ${closedState.description}.`,
            closedPrNumber: prCheck.number,
        });
        return;
    }

    const hasNewHumanActivity = prCheck.humanActivityAt > entry.lastHumanActivityAt;
    /**
     * Passes don't wait for CI, so a push that only fixes the checks broken by watch mode's own
     * previous push finishes that push rather than starting a new one.
     */
    const isCiFixUp =
        isPassPush &&
        !hasNewHumanActivity &&
        !!entry.pushLog.length &&
        finishedPass.tasks.every((task) => task === WatchTask.Tests);
    const pushCount =
        (hasNewHumanActivity ? 0 : entry.pushCount) + (isPassPush && !isCiFixUp ? 1 : 0);
    const pushLog = [
        ...(hasNewHumanActivity ? [] : entry.pushLog),
        ...(isPassPush
            ? [
                  `${prCheck.headSha.slice(0, 7)}: ${finishedPass.tasks.join(', ')}`,
              ]
            : []),
    ];
    const needTaskList = prCheck.needs.map((need) => needTasks[need]).filter(check.isTruthy);
    const passWork = finishedPass?.work;
    const hasNewPassWork =
        !!finishedPass &&
        (needTaskList.some((task) => !finishedPass.tasks.includes(task)) ||
            (!!passWork &&
                hasNewPrWork({
                    current: prCheck,
                    previous: passWork,
                })));
    const isPassIdle = !!finishedPass && !isNewPush && !isPassExited && !hasNewPassWork;
    const currentIdleStateKey = isPassIdle ? createIdleStateKey(prCheck) : undefined;
    const idleStateKey = currentIdleStateKey || (hasNewPassWork ? '' : entry.idleStateKey);
    const idleBaseSha = isPassIdle ? prCheck.baseSha : entry.idleBaseSha;
    const idleAt = isPassIdle ? Date.now() : entry.idleAt;
    await updateEntry(folder, {
        pass: undefined,
        pushCount,
        pushLog,
        idleStateKey,
        idleBaseSha,
        idleAt,
        lastHumanActivityAt: hasNewHumanActivity
            ? prCheck.humanActivityAt
            : entry.lastHumanActivityAt,
    });
    signal.throwIfAborted();
    /** Someone who hasn't reviewed the PR yet will read all of it anyway, pushes included. */
    const hasViewerReviewed = !!prCheck.viewerReviewedAt;
    /**
     * Assignees resolve their own threads, so the all-resolved re-request below never reaches them.
     * A pass that answered their threads, with a code push or only a reply asking them something,
     * hands the PR back to them instead.
     */
    const answeredAssignees = finishedPass?.tasks.includes(WatchTask.Comments)
        ? findAnsweredAssignees(prCheck)
        : [];
    const isCodePush =
        isPassPush &&
        (hasViewerReviewed || !!answeredAssignees.length) &&
        !(await isRebaseOnlyPush({
            folder,
            baseBranch: prCheck.baseBranch,
            oldHeadSha: finishedPass.headSha,
            newHeadSha: prCheck.headSha,
        })) &&
        (await hasReviewableChanges({
            folder,
            baseBranch: prCheck.baseBranch,
            oldHeadSha: finishedPass.headSha,
            newHeadSha: prCheck.headSha,
        }));
    const pushedCommits = isCodePush
        ? await listPushedCommits({
              folder,
              baseBranch: prCheck.baseBranch,
              oldHeadSha: finishedPass.headSha,
              newHeadSha: prCheck.headSha,
          })
        : '';
    signal.throwIfAborted();
    /** The viewer can approve a pass's push before the pass ends and this check sees it. */
    const isHeadJudgedByViewer = prCheck.viewerVerdictSha === prCheck.headSha;
    const isPushToReview = isCodePush && hasViewerReviewed && !isHeadJudgedByViewer;
    const viewerReviewOwed = isPushToReview
        ? {
              at: prCheck.checkedAt,
              reason: [
                  `watch mode pushed ${prCheck.headSha.slice(0, 7)}, which changed code you have not reviewed`,
                  pushedCommits ? `:\n\n${pushedCommits}` : '.',
              ].join(''),
          }
        : hasViewerReviewed &&
            !isHeadJudgedByViewer &&
            entry.viewerReviewOwedAt &&
            prCheck.viewerVerdictAt < entry.viewerReviewOwedAt
          ? {
                at: entry.viewerReviewOwedAt,
                reason: entry.viewerReviewOwedReason,
            }
          : prCheck.isViewerReReviewDue
            ? {
                  at: prCheck.checkedAt,
                  reason: 'none of the threads from your changes-requested review is still unresolved, so it is ready for another look.',
              }
            : prCheck.isViewerThreadAnswerDue
              ? {
                    at:
                        entry.viewerReviewOwedReason === viewerThreadAnswerReason
                            ? entry.viewerReviewOwedAt
                            : prCheck.checkedAt,
                    reason: viewerThreadAnswerReason,
                }
              : undefined;
    let reviewRequestEntry = await updateEntry(folder, {
        viewerReviewOwedAt: viewerReviewOwed?.at || '',
        viewerReviewOwedReason: viewerReviewOwed?.reason || '',
        viewerReviewNotedAt:
            entry.viewerReviewNotedAt === viewerReviewOwed?.at ? entry.viewerReviewNotedAt : '',
    });
    function isReviewRequestCurrent() {
        return reviewRequestEntry.isEnabled && watchState.entries[folder] === reviewRequestEntry;
    }
    const isViewerRequestOwed = !!viewerReviewOwed || prCheck.isViewerRequestDropped;
    if (isViewerRequestOwed) {
        await requestReviews({
            folder,
            slug,
            prCheck,
            logins: [viewerLogin],
            reason: viewerReviewOwed?.reason || '',
            /**
             * A dropped request is still in the viewer's queue as far as they know, so needs no new
             * note.
             */
            isRepeat:
                prCheck.isViewerRequestDropped ||
                reviewRequestEntry.viewerReviewNotedAt === viewerReviewOwed?.at,
            async onNotePosted() {
                reviewRequestEntry = await updateEntry(folder, {
                    viewerReviewNotedAt: viewerReviewOwed?.at || '',
                });
            },
            shouldStart: isReviewRequestCurrent,
        });
    }
    /** The request above handles the viewer whenever it is made. */
    const answeredLogins = answeredAssignees.filter((login) => {
        return !isViewerRequestOwed || login !== viewerLogin;
    });
    if (answeredLogins.length) {
        await requestReviews({
            folder,
            slug,
            prCheck,
            logins: answeredLogins,
            reason: [
                [
                    isCodePush
                        ? `watch mode pushed ${prCheck.headSha.slice(0, 7)} to address your requested changes.`
                        : 'watch mode replied to your requested changes and needs your answer.',
                    'Your threads are left open for you to resolve.',
                ].join(' '),
                pushedCommits,
            ]
                .filter(check.isTruthy)
                .join('\n\n'),
            shouldStart: isReviewRequestCurrent,
        });
    }
    const threadedReReviewLogins = prCheck.reReviewLogins.filter((login) => {
        return !prCheck.summaryOnlyReReviewLogins.includes(login);
    });
    if (threadedReReviewLogins.length) {
        await requestReviews({
            folder,
            slug,
            prCheck,
            logins: threadedReReviewLogins,
            reason: 'none of the threads from your changes-requested review is still unresolved, so it is ready for another look.',
            shouldStart: isReviewRequestCurrent,
        });
    }
    if (prCheck.summaryOnlyReReviewLogins.length) {
        await requestReviews({
            folder,
            slug,
            prCheck,
            logins: prCheck.summaryOnlyReReviewLogins,
            reason: [
                'your changes-requested review has only a summary comment and no file or line comments.',
                'A summary comment cannot be resolved, so watch mode cannot tell when your feedback is addressed and treats the review as ready for another look.',
                'Please leave each piece of feedback as a file or line comment instead, so each one stays open until it is resolved.',
            ].join(' '),
            shouldStart: isReviewRequestCurrent,
        });
    }

    if (!isReviewRequestCurrent()) {
        return;
    } else if (pushCount >= maxPushCount || pushLog.length >= maxPushCount * 2) {
        /**
         * CI fix-ups don't count toward `maxPushCount`, so this catches a run of them that never
         * ends.
         */
        await stopWatching({
            folder,
            message: [
                `Stopped after ${pushLog.length} pushes without a human stepping in.`,
                prCheck.failingChecks.length
                    ? `Still failing: ${prCheck.failingChecks.join(', ')}.`
                    : '',
                `Pushes: ${pushLog.join('; ')}.`,
            ]
                .filter(check.isTruthy)
                .join(' '),
        });
        return;
    } else if (local.behindCount > 0) {
        /**
         * A rebase resets the local branch onto the new base before its force-push lands, which
         * reads as diverged until the push catches the PR up.
         */
        await updateEntry(folder, {
            status: WatchModeStatus.Watching,
            message:
                'Waiting for the local branch to catch up with the PR. If it has truly diverged, sync it by hand.',
        });
        return;
    } else if (local.isDirty || local.aheadCount > 0) {
        /**
         * Passes commit and push only their own work, and any push would publish unpushed commits
         * too, so the user's local work holds every pass and the merge until it is pushed or gone.
         */
        await updateEntry(folder, {
            status: WatchModeStatus.Watching,
            message:
                "Waiting for this checkout's uncommitted changes or unpushed commits to be pushed or discarded. Watch mode only pushes its own work.",
        });
        return;
    } else if (prCheck.isAwaitingViewerReview) {
        await updateEntry(folder, {
            status: WatchModeStatus.Watching,
            message: 'Waiting for your review. The PR is in your Review tab.',
        });
        return;
    }

    /**
     * A failure the last pass blamed on the base can be fixed there later, and a re-run keeps
     * testing the old base, so a base that moved on gets another pass now and then.
     */
    const isBaseRetryDue =
        needTaskList.includes(WatchTask.Tests) &&
        prCheck.baseSha !== idleBaseSha &&
        Date.now() - idleAt >=
            convertDuration(
                {
                    hours: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds;
    if (
        needTaskList.length &&
        !isBaseRetryDue &&
        idleStateKey &&
        idleStateKey === (currentIdleStateKey || createIdleStateKey(prCheck))
    ) {
        await updateEntry(folder, {
            status: WatchModeStatus.Watching,
            message: `The last pass found nothing to push for: ${needTaskList.join(', ')}. Waiting for the PR to change. Check the Watch thread.`,
        });
        return;
    } else if (needTaskList.length) {
        await startPass({
            folder,
            tasks: [
                ...needTaskList,
                ...ticketTasks,
            ],
            prCheck,
            branch,
        });
        return;
    } else if (prCheck.isReadyToMerge) {
        const mergeEntry = watchState.entries[folder];
        if (!mergeEntry?.isEnabled) {
            return;
        }
        const defaultBranch = await readDefaultBranch(folder);
        /**
         * The review runs in its own checkout, so passes can keep pushing fixes under it. Only the
         * merge waits for the verdict, and only while the PR still needs it: once GitHub counts the
         * PR approved and no longer requests the viewer's review, an unfinished review holds
         * nothing.
         */
        const manualReview =
            prCheck.reviewDecision !== RawReviewDecision.Approved ||
            prCheck.requestedReviewers.includes(viewerLogin)
                ? await readManualReviewState({
                      owner: slug.owner,
                      repoName: slug.name,
                      branchName: branch,
                      number: prCheck.number,
                      url: prCheck.url,
                  })
                : undefined;
        if (watchState.entries[folder] !== mergeEntry) {
            return;
        } else if (defaultBranch && prCheck.baseBranch !== defaultBranch) {
            /** Merging a stacked PR would land it in its parent's branch instead. */
            await updateEntry(folder, {
                status: WatchModeStatus.Watching,
                message: `Ready to merge once its base branch ${prCheck.baseBranch} merges.`,
            });
            return;
        } else if (
            manualReview &&
            (manualReview.isPending || inProgressReviewStatuses[manualReview.status])
        ) {
            await updateEntry(folder, {
                status: WatchModeStatus.Watching,
                message: 'Ready to merge once your manual review of this branch is finished.',
            });
            return;
        }
        const isMerged = await mergePr({
            folder,
            prCheck,
            entry: mergeEntry,
        });
        if (!isMerged) {
            return;
        } else if (watchState.entries[folder] === mergeEntry) {
            await stopWatching({
                folder,
                message: `Merged PR #${prCheck.number}.`,
                closedPrNumber: prCheck.number,
            });
        }
        await readReviewHost().recordFolderPrStatus({
            folder,
            slug,
            branchName: branch,
            prInfo: {
                url: prCheck.url,
                status: PrStatus.Merged,
            },
        });
        return;
    } else if (ticketTasks.length) {
        await startPass({
            folder,
            tasks: ticketTasks,
            prCheck,
            branch,
        });
        return;
    } else if (
        prCheck.unresolvedThreads.some((thread) => thread.status === ThreadStatus.LeftForHuman) &&
        Date.now() - entry.mergeGuardCheckAt >=
            convertDuration(
                {
                    hours: 3,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
    ) {
        /** Guards usually wait on a deploy or another PR, which takes hours, and each pass costs AI. */
        await updateEntry(folder, {
            mergeGuardCheckAt: Date.now(),
        });
        await startPass({
            folder,
            tasks: [WatchTask.MergeGuards],
            prCheck,
            branch,
        });
        return;
    }

    const pendingPolls =
        prCheck.pendingCount && !prCheck.isBlockedOnHuman ? entry.pendingPolls + 1 : 0;
    if (pendingPolls >= maxPendingPolls) {
        await updateEntry(folder, {
            pendingPolls: 0,
        });
        await startPass({
            folder,
            tasks: [WatchTask.StuckChecks],
            prCheck,
            branch,
        });
        return;
    }
    await updateEntry(folder, {
        status: WatchModeStatus.Watching,
        pendingPolls,
        message: prCheck.isViewerReReviewDue
            ? 'Every thread from your changes request is resolved. Waiting for you to review again.'
            : prCheck.isViewerThreadAnswerDue
              ? 'Your review threads were answered. Waiting for you to reply to or resolve them.'
              : prCheck.isAwaitingThreadAnswer
                ? 'Waiting on a human to answer or 👍 a review thread.'
                : prCheck.pendingCount
                  ? 'Waiting on checks.'
                  : 'Waiting on reviews.',
    });
}

async function runFolder(
    folder: string,
    {resetCheckTimes}: Readonly<{resetCheckTimes?: boolean | undefined}> = {},
) {
    const storedEntry = watchState.entries[folder];
    /** A run can publish its own PR status change while checking the folder. */
    if (!watchState.deps || !storedEntry?.isEnabled || watchState.runningFolders.has(folder)) {
        return;
    }
    const cancellation = new AbortController();
    watchState.runningFolders.set(folder, cancellation);
    try {
        const entry = resetCheckTimes
            ? await updateEntry(folder, {
                  lastCheckAt: 0,
                  fullCheckAt: 0,
              })
            : storedEntry;
        if (watchState.entries[folder] !== entry) {
            return;
        }
        const passResult =
            entry.pass &&
            (entry.pass.result ||
                (await readPassResult({
                    folder,
                    sentAt: entry.pass.sentAt,
                }).catch(ensureError)));
        if (watchState.entries[folder] !== entry) {
            return;
        } else if (passResult instanceof Error) {
            throw passResult;
        }
        const gitHubPause = readReviewHost().readGitHubPause();
        const pauseMessage = gitHubPause
            ? `Paused until ${toLocaleString(createFullDateInUserTimezone(gitHubPause.resumeAtMs), {
                  hour: 'numeric',
                  minute: '2-digit',
              })}: ${gitHubPauseReasons[gitHubPause.reason]}.`
            : '';
        const isNewPassResult = !!passResult && !entry.pass.result;
        if (entry.pass && !passResult) {
            return;
        } else if (isNewPassResult && passResult.isExited && entry.exitedPassCount) {
            await stopWatching({
                folder,
                message: 'The Watch thread failed during two passes in a row.',
            });
            return;
        } else if (pauseMessage) {
            /** A finished pass stays recorded, so the check after the pause still counts its push. */
            await pauseWatching({
                folder,
                entry,
                message: pauseMessage,
            });
            return;
        } else if (
            !isNewPassResult &&
            Date.now() - entry.lastCheckAt <
                convertDuration(
                    {
                        minutes: 5,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds
        ) {
            return;
        } else if (await readReviewHost().isFolderBusyInPlugins(folder)) {
            /**
             * Another tab may be mid-rebase or mid-push, so the branch can look broken until it
             * finishes. A finished pass stays recorded so its push is still counted afterward.
             */
            await pauseWatching({
                folder,
                entry,
                message: "Waiting for this folder's AI tabs to finish.",
            });
            return;
        } else if (watchState.entries[folder] !== entry) {
            return;
        } else if (isNewPassResult) {
            const entryAfterPass = await updateEntry(folder, {
                pass: {
                    ...entry.pass,
                    result: passResult,
                },
                exitedPassCount: passResult.isExited ? entry.exitedPassCount + 1 : 0,
            });
            /** A failed thread has nothing to compact, and the next pass restarts it. */
            if (!passResult.isExited && watchState.entries[folder] === entryAfterPass) {
                await compactWatchThread({
                    folder,
                    isCurrent() {
                        return watchState.entries[folder] === entryAfterPass;
                    },
                }).catch((error: unknown) => {
                    log.warning(
                        `Failed to compact the Watch thread for ${folder}: ${extractErrorMessage(error)}`,
                    );
                });
            }
            if (watchState.entries[folder] !== entryAfterPass) {
                return;
            }
        }
        const checkedEntry = await updateEntry(folder, {
            lastCheckAt: Date.now(),
        });
        if (watchState.entries[folder] !== checkedEntry) {
            return;
        }
        await checkFolder({
            folder,
            entry: checkedEntry,
            /** A restart can make a pass look exited after it already pushed. */
            finishedPass: entry.pass,
            isPassExited: !!passResult?.isExited,
            signal: cancellation.signal,
        });
    } catch (error) {
        if (cancellation.signal.aborted) {
            return;
        }
        const entry = watchState.entries[folder];
        if (error instanceof GitHubPollingPausedError) {
            if (entry?.isEnabled) {
                await pauseWatching({
                    folder,
                    entry,
                    message: `${error.message} Watch will retry.`,
                });
            }
            return;
        }
        const failureCount = (entry?.failureCount || 0) + 1;
        const message = extractErrorMessage(error);
        if (isGitHubRateLimitError(error)) {
            /** The next run shows the pause. */
            await readReviewHost().pauseGitHubForRateLimit(message);
            return;
        }
        log.warning(`Watch mode failed for ${folder}: ${message}`);
        if (message.startsWith('PTY daemon')) {
            /** The local PTY daemon stalling says nothing about the PR, so the next run retries. */
            return;
        } else if (message === gitCannotStartMessage) {
            /** Neither does git failing to start. */
            return;
        } else if (message === buildNotRunningMessage) {
            /** Nor does Build being down, such as after its server part failed to start. */
            return;
        } else if (failureCount >= 2) {
            await stopWatching({
                folder,
                message: `Stopped after an error: ${message}`,
            });
        } else {
            await updateEntry(folder, {
                failureCount,
            });
        }
    } finally {
        watchState.runningFolders.delete(folder);
    }
}

async function loadEntries() {
    const contents = await readFile(watchModeStatePath, 'utf8').catch(() => undefined);
    if (!contents) {
        return {};
    }
    try {
        const stored: unknown = JSON.parse(contents);
        return checkValidShape(stored, watchStateShape)
            ? typedObjectFromEntries(
                  getObjectTypedEntries(stored).flatMap(
                      ([
                          folder,
                          entry,
                      ]) => {
                          /** Entries saved before a field existed get its default. */
                          const withDefaults = checkValidShape(entry, watchStateShape)
                              ? {
                                    ...defaultEntry,
                                    /** Passes ran in an AI tab whose id the shape no longer has. */
                                    ...omitObjectKeys(entry, [
                                        'watchSessionId',
                                    ]),
                                }
                              : entry;
                          return checkValidShape(withDefaults, watchEntryShape)
                              ? [
                                    [
                                        folder,
                                        withDefaults,
                                    ] as const,
                                ]
                              : [];
                      },
                  ),
              )
            : {};
    } catch (error) {
        log.warning(`Ignoring unreadable watch mode state: ${extractErrorMessage(error)}`);
        return {};
    }
}

/**
 * Turns watch mode back on for folders it used to stop on its own and now keeps watching: after
 * passes in a row pushed nothing, when only the user's review was left, on a detached HEAD, and on
 * a branch with no open PR.
 */
async function resumeIdleStoppedFolders() {
    if (await isAutoWatchModeDisabled()) {
        return;
    }
    await Promise.all(
        getObjectTypedEntries(watchState.entries)
            .filter(
                ([
                    ,
                    entry,
                ]) => {
                    return (
                        !entry.isEnabled &&
                        [
                            'passes in a row pushed nothing',
                            'Only your review is left',
                            'HEAD is detached',
                            'This branch has no open PR',
                        ].some((message) => entry.message.includes(message))
                    );
                },
            )
            .map(async ([folder]) => {
                const isFolder = await stat(folder)
                    .then((stats) => stats.isDirectory())
                    .catch(() => false);
                if (isFolder) {
                    await setWatchMode({
                        folder,
                        isEnabled: true,
                    });
                }
            }),
    );
}

/**
 * Agent-storm's built-in `/watch-pr`: polls each watched folder's PR, merges it once it's ready,
 * and hands the work it can't do in code to an AI pass in the folder's Watch thread. Survives
 * server restarts, picking a pass that was running back up where it left off. Resolves to a
 * function that stops it.
 */
export async function startWatchMode(deps: Readonly<WatchModeDeps>) {
    watchState.deps = deps;
    watchState.entries = await loadEntries();
    watchState.lastSavedContents = undefined;
    await resumeIdleStoppedFolders();
    /**
     * A named instance is a debug copy using the user's own GitHub login. Watching PRs it wasn't
     * asked to would push to and merge the user's real PRs.
     */
    const stopListeners = [
        readReviewHost().listenToFolderPrChanges((info) => {
            void runFolder(normalizePath(info.path), {
                resetCheckTimes: true,
            }).catch((error: unknown) => {
                log.warning(
                    `Failed to check ${info.path} after its PR changed: ${extractErrorMessage(error)}`,
                );
            });
        }),
        listenToManualReviewState(async (changedEntries) => {
            await applyPostedVerdicts({
                deps,
                changedEntries,
            });
        }),
        ...(instanceName
            ? []
            : [
                  listenToManualReviewState(async (changedEntries) => {
                      await watchNewlyReviewedCheckouts({
                          deps,
                          changedEntries,
                      });
                  }),
                  listenToAssigneeQueue(async (pullRequests) => {
                      await watchAssignedCheckouts({
                          deps,
                          pullRequests,
                      });
                  }),
                  readReviewHost().listenToNewFolderPrs((info) => {
                      void watchNewWorktreePr(info).catch((error: unknown) => {
                          log.warning(
                              `Failed to start watch mode for ${info.path}'s new PR: ${extractErrorMessage(error)}`,
                          );
                      });
                  }),
              ]),
    ];
    const interval = setInterval(
        () => {
            readWatchFolders().enabledFolders.forEach((folder) => {
                void runFolder(folder);
            });
            void resumeFoldersWithNewPr(deps).catch((error: unknown) => {
                log.warning(
                    `Failed to resume watch mode for new PRs: ${extractErrorMessage(error)}`,
                );
            });
        },
        convertDuration(
            {
                seconds: 10,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    return () => {
        clearInterval(interval);
        stopListeners.forEach((stopListener) => stopListener());
    };
}
