import {
    manualReviewStateShape,
    ManualReviewStatus,
    ManualReviewVerdict,
    reviewCommentShape,
    type ManualReviewState,
    type PullRequestBranch,
    type PullRequestRef,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    createBlockingInterval,
    extractErrorMessage,
    filterMap,
    getObjectTypedKeys,
    getOrSetFromMap,
    log,
    typedObjectFromEntries,
    type MaybePromise,
    type ReadonlyDeep,
    type UnknownObject,
} from '@augment-vir/common';
import {
    hasErrorCode,
    listManualReviewEntries,
    manualReviewSkillDir,
    manualReviewStatePath,
    readManualReviewFile,
    readManualReviewFileSnapshot,
    withManualReviewStateLock,
    writeFileAtomically,
    type ManualReviewFile,
} from 'agent-storm-util';
import {lstat} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {
    checkValidShape,
    defineShape,
    enumShape,
    intersectShape,
    optionalShape,
    partialShape,
    unknownShape,
} from 'object-shape-tester';
import {type ManualReviewTarget} from '../review-api.js';

/**
 * The folder a PR is reviewed in, whether Agent Storm's Review tab or the skill's `/manual-review
 * here` makes it.
 */
export function toReviewFolder({owner, repoName, number}: Readonly<PullRequestRef>) {
    return resolve(manualReviewSkillDir, owner, repoName, String(number));
}

/** The statuses a manual review records once it has posted an approval or change request. */
export const postedVerdictStatuses: Readonly<Record<ManualReviewStatus, boolean>> = {
    [ManualReviewStatus.Approved]: true,
    [ManualReviewStatus.RequestedChanges]: true,
    [ManualReviewStatus.Aborted]: false,
    [ManualReviewStatus.Commented]: false,
    [ManualReviewStatus.PostFailed]: false,
    [ManualReviewStatus.Started]: false,
};

const storedEntryShape = defineShape({
    lastUpdatedAt: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

/**
 * One review as a manual review records it. Every field is optional because agent-storm stores a
 * diff-pane comment on a branch before a manual review has recorded anything for it.
 */
export const manualReviewEntryShape = defineShape(
    intersectShape(
        partialShape(manualReviewStateShape),
        partialShape({
            prNumber: 0,
            prUrl: '',
            /** The login of whoever opened the PR. */
            author: '',
            /** The Build folder the review was started from, for a review of its checked-out branch. */
            originFolder: '',
            /** Only while `status` is `postFailed`: the verdict whose post failed. */
            failedVerdict: enumShape(ManualReviewVerdict),
            comments: [
                reviewCommentShape,
            ],
        }),
    ),
);

export type ManualReviewEntry = typeof manualReviewEntryShape.runtimeType;

export type ListedManualReviewEntry = ReturnType<
    typeof listManualReviewEntries<typeof manualReviewEntryShape>
>[number];

type ManualReviewEntryKey = Readonly<{
    repo: string;
    branch: string;
}>;

function createManualReviewEntryLookup(file: ReadonlyDeep<ManualReviewFile> | undefined) {
    const validatedEntries = new Map<unknown, ManualReviewEntry | undefined>();
    let repoKeysByLowercase: Map<string, string[]> | undefined;

    function findExactEntry({repo, branch}: ManualReviewEntryKey) {
        const branches = file?.[repo];
        const savedEntry =
            branches && Object.hasOwn(branches, branch) ? branches[branch] : undefined;
        if (savedEntry == undefined) {
            return undefined;
        }
        return getOrSetFromMap(validatedEntries, savedEntry, () => {
            return checkValidShape(savedEntry, manualReviewEntryShape) ? savedEntry : undefined;
        });
    }

    function findTargetEntry({
        owner,
        repoName,
        branchName,
        number,
        url,
    }: Readonly<ManualReviewTarget>) {
        function findMatchingEntry(repoKey: string) {
            const entry = findExactEntry({
                repo: repoKey,
                branch: branchName,
            });
            if (!entry) {
                return undefined;
            }
            const isDifferentPr =
                number && entry.prNumber
                    ? number !== entry.prNumber
                    : url && entry.prUrl && url !== entry.prUrl;
            return isDifferentPr ? undefined : entry;
        }

        const repoKey = `${owner}/${repoName}`;
        const exactMatch = findMatchingEntry(repoKey);
        if (exactMatch || !file) {
            return exactMatch;
        }
        repoKeysByLowercase ||= Map.groupBy(getObjectTypedKeys(file), (key) => {
            return key.toLowerCase();
        });
        const matches = filterMap(
            repoKeysByLowercase.get(repoKey.toLowerCase()) || [],
            findMatchingEntry,
            check.isDefined,
        );
        return check.isLengthExactly(matches, 1) ? matches[0] : undefined;
    }

    return {
        findExactEntry,
        findTargetEntry,
    };
}

const manualReviewEntryLookups = new WeakMap<
    ReadonlyDeep<ManualReviewFile>,
    ReturnType<typeof createManualReviewEntryLookup>
>();
const missingManualReviewLookup = createManualReviewEntryLookup(undefined);

function getManualReviewEntryLookup(file: ReadonlyDeep<ManualReviewFile>) {
    return getOrSetFromMap(manualReviewEntryLookups, file, () => {
        return createManualReviewEntryLookup(file);
    });
}

async function readManualReviewEntryLookup(statePath = manualReviewStatePath) {
    const file = await readManualReviewFileSnapshot(statePath).catch(() => undefined);
    return file ? getManualReviewEntryLookup(file) : missingManualReviewLookup;
}

export function findExactManualReviewEntry(
    file: ReadonlyDeep<ManualReviewFile>,
    key: ManualReviewEntryKey,
): ReadonlyDeep<ManualReviewEntry> | undefined {
    return getManualReviewEntryLookup(file).findExactEntry(key);
}

/** Undefined when there's no saved review for the target or the state file can't be read. */
export async function readManualReviewEntry(
    branch: Readonly<ManualReviewTarget>,
): Promise<ReadonlyDeep<ManualReviewEntry> | undefined> {
    return (await readManualReviewEntryLookup()).findTargetEntry(branch);
}

function toManualReviewState(entry: Readonly<ManualReviewEntry> | undefined) {
    return entry?.status && entry.isPending != undefined && entry.lastUpdatedAt != undefined
        ? ({
              status: entry.status,
              isPending: entry.isPending,
              lastUpdatedAt: entry.lastUpdatedAt,
              headSha: entry.headSha,
              folder: entry.folder,
          } satisfies ManualReviewState)
        : undefined;
}

/** Falls back to the recorded branch status when the PR's identity is unavailable. */
export async function readManualReviewState(branch: Readonly<ManualReviewTarget>) {
    return toManualReviewState((await readManualReviewEntryLookup()).findTargetEntry(branch));
}

export async function readManualReviewStateLookup(statePath?: string) {
    const {findTargetEntry} = await readManualReviewEntryLookup(statePath);
    return (branch: Readonly<ManualReviewTarget>) => toManualReviewState(findTargetEntry(branch));
}

/** Called with every entry whose status changed since the previous read of the state file. */
export type ManualReviewListener = (
    changedEntries: ReadonlyArray<ListedManualReviewEntry>,
) => MaybePromise<void>;

const manualReviewWatch: {
    listeners: ReadonlyArray<ManualReviewListener>;
    /** Undefined until the first successful read. */
    previousSnapshot:
        | Readonly<{
              file: ReadonlyDeep<ManualReviewFile>;
              cleanupEntries: ReadonlyArray<ListedManualReviewEntry>;
              entriesByKey: ReadonlyMap<string, ManualReviewEntry>;
          }>
        | undefined;
    /** Undefined while nothing listens. */
    stopPolling: (() => void) | undefined;
} = {
    listeners: [],
    previousSnapshot: undefined,
    stopPolling: undefined,
};

function toEntryKey({owner, repoName, branchName}: Readonly<PullRequestBranch>) {
    return `${owner}/${repoName}/${branchName}`;
}

/**
 * The PR URL of every review this process is running an action on, shared by every loaded copy of
 * this plugin's server bundle so a reloaded bundle doesn't settle a review an older one still
 * runs.
 */
const runningReviewsKey = Symbol.for('agent-storm-running-manual-reviews');
const storedRunningReviewUrls: unknown = Reflect.get(globalThis, runningReviewsKey);
const runningReviewUrls: Set<string> =
    storedRunningReviewUrls instanceof Set ? storedRunningReviewUrls : new Set<string>();
Reflect.set(globalThis, runningReviewsKey, runningReviewUrls);

/** Whether this process is running an action on the review of the PR at `prUrl`. */
export function isReviewRunning(prUrl: string) {
    return runningReviewUrls.has(prUrl);
}

/** The PR URL of every review whose unfinished start was settled to aborted. */
const interruptedStartUrls = new Set<string>();

/**
 * Whether the review of the PR at `prUrl` is aborted because its start never finished, such as when
 * Agent Storm restarted mid-start, rather than because the reviewer aborted it.
 */
export function wasStartInterrupted(prUrl: string) {
    return interruptedStartUrls.has(prUrl);
}

/** Another action, such as an automatic start, is already running on the review. */
export class ReviewBusyError extends Error {
    public override readonly name = 'ReviewBusyError';

    constructor(prUrl: string) {
        super(`The review of ${prUrl} is already busy. Try again once it finishes.`);
    }
}

/**
 * Runs `run` as the only action on the review of the PR at `prUrl` until it settles. Throws a
 * `ReviewBusyError` without running it while another action runs.
 */
export async function trackReviewRun<T>({
    prUrl,
    run,
}: Readonly<{
    prUrl: string;
    run: () => Promise<T>;
}>) {
    if (runningReviewUrls.has(prUrl)) {
        throw new ReviewBusyError(prUrl);
    }
    runningReviewUrls.add(prUrl);
    try {
        return await run();
    } finally {
        runningReviewUrls.delete(prUrl);
    }
}

/**
 * The status each pending status settles to once nothing runs it anymore, such as after Agent Storm
 * quit mid-run. A pending verdict is only recorded once its post succeeded, so it settles to that
 * posted status instead of going back to started, where submitting again would post twice.
 */
const settledPendingStatuses: Readonly<Record<ManualReviewStatus, ManualReviewStatus | undefined>> =
    {
        [ManualReviewStatus.Started]: ManualReviewStatus.Aborted,
        [ManualReviewStatus.Aborted]: ManualReviewStatus.Aborted,
        [ManualReviewStatus.Approved]: ManualReviewStatus.Approved,
        [ManualReviewStatus.RequestedChanges]: ManualReviewStatus.RequestedChanges,
        [ManualReviewStatus.Commented]: ManualReviewStatus.Commented,
        [ManualReviewStatus.PostFailed]: undefined,
    };

/**
 * Rewrites listed entries in the state file under its lock. `update` returns `undefined` to leave
 * an entry alone. An entry a run has rewritten since it was listed is skipped.
 */
async function updateUnchangedEntries({
    entries,
    update,
}: Readonly<{
    entries: ReadonlyArray<ListedManualReviewEntry>;
    update: (
        stored: Readonly<UnknownObject>,
        listed: Readonly<ListedManualReviewEntry>,
    ) => UnknownObject | undefined;
}>) {
    await withManualReviewStateLock({
        statePath: manualReviewStatePath,
        async callback() {
            const file = await readManualReviewFile(manualReviewStatePath);
            const changes = filterMap(
                entries,
                (listed) => {
                    const repoKey = `${listed.owner}/${listed.repoName}`;
                    const stored = file[repoKey]?.[listed.branchName];
                    const updatedEntry =
                        checkValidShape(stored, storedEntryShape) &&
                        stored.lastUpdatedAt === listed.entry.lastUpdatedAt
                            ? update(stored, listed)
                            : undefined;
                    return (
                        updatedEntry && {
                            repoKey,
                            branchUpdate: [
                                listed.branchName,
                                updatedEntry,
                            ] satisfies [
                                string,
                                UnknownObject,
                            ],
                        }
                    );
                },
                check.isDefined,
            );
            if (!changes.length) {
                return;
            }
            const updated = {
                ...file,
                ...typedObjectFromEntries(
                    [...Map.groupBy(changes, ({repoKey}) => repoKey)].map(
                        ([
                            repoKey,
                            repoChanges,
                        ]) => {
                            return [
                                repoKey,
                                {
                                    ...file[repoKey],
                                    ...typedObjectFromEntries(
                                        repoChanges.map(({branchUpdate}) => branchUpdate),
                                    ),
                                },
                            ];
                        },
                    ),
                ),
            };
            await writeFileAtomically({
                path: manualReviewStatePath,
                contents: `${JSON.stringify(updated, undefined, 4)}\n`,
            });
        },
    });
}

/**
 * Rewrites one review's entry in the state file under its lock. `repo` is `<owner>/<repo>`, matched
 * case-insensitively against the repos already in the file.
 */
export async function updateManualReviewEntry({
    repo,
    branchName,
    update,
}: Readonly<{
    repo: string;
    branchName: string;
    update: (stored: Readonly<UnknownObject> | undefined) => UnknownObject;
}>) {
    await withManualReviewStateLock({
        statePath: manualReviewStatePath,
        async callback() {
            const file = await readManualReviewFile(manualReviewStatePath);
            const repoKey =
                getObjectTypedKeys(file).find((key) => {
                    return key.toLowerCase() === repo.toLowerCase();
                }) || repo;
            const stored = file[repoKey]?.[branchName];
            await writeFileAtomically({
                path: manualReviewStatePath,
                contents: `${JSON.stringify(
                    {
                        ...file,
                        [repoKey]: {
                            ...file[repoKey],
                            [branchName]: update(
                                checkValidShape(stored, storedEntryShape) ? stored : undefined,
                            ),
                        },
                    },
                    undefined,
                    4,
                )}\n`,
            });
        },
    });
}

/** Settles pending entries that no action in this process is running anymore. */
async function settleAbandonedPendingEntries(entries: ReadonlyArray<ListedManualReviewEntry>) {
    const abandoned = entries.filter(({entry}) => {
        return (
            !!entry.isPending &&
            !!entry.status &&
            !!settledPendingStatuses[entry.status] &&
            !(entry.prUrl && isReviewRunning(entry.prUrl))
        );
    });
    if (!abandoned.length) {
        return;
    }
    await updateUnchangedEntries({
        entries: abandoned,
        update(stored, listed) {
            const settledStatus =
                listed.entry.status && settledPendingStatuses[listed.entry.status];
            return settledStatus && stored.isPending === true
                ? {
                      ...stored,
                      status: settledStatus,
                      isPending: false,
                  }
                : undefined;
        },
    });
    abandoned.forEach(({entry}) => {
        if (entry.prUrl && entry.status === ManualReviewStatus.Started) {
            interruptedStartUrls.add(entry.prUrl);
        }
    });
    log.info(
        `Settled pending manual reviews that nothing runs anymore: ${abandoned
            .map((listed) => listed.branchName)
            .join(', ')}`,
    );
}

/** A review in one of these still needs its folder, to read the PR in and to post from. */
export const folderReviewStatuses: Readonly<Record<ManualReviewStatus, boolean>> = {
    [ManualReviewStatus.Started]: true,
    [ManualReviewStatus.PostFailed]: true,
    [ManualReviewStatus.Approved]: false,
    [ManualReviewStatus.RequestedChanges]: false,
    [ManualReviewStatus.Commented]: false,
    [ManualReviewStatus.Aborted]: false,
};

/**
 * Whether `folder` still holds a checkout. Only a missing path counts as gone, so a folder that
 * can't be read for another reason keeps its review.
 */
async function isCheckout(folder: string) {
    try {
        await lstat(join(folder, '.git'));
        return true;
    } catch (error) {
        return !hasErrorCode(error, 'ENOENT') && !hasErrorCode(error, 'ENOTDIR');
    }
}

/**
 * Aborts unfinished reviews whose folder is no longer a checkout, such as one deleted by hand to
 * free disk space. Their entry would otherwise keep saying the review is in progress, which leaves
 * the Review pane unable to start it again and the skill's abort script unable to run in it.
 */
async function abortReviewsWithoutFolder(entries: ReadonlyArray<ListedManualReviewEntry>) {
    const checkoutProbes = new Map<string, Promise<boolean>>();
    const folderChecks = filterMap(
        entries,
        (listed) => {
            const {folder, status, isPending} = listed.entry;
            if (!folder || !status || !folderReviewStatuses[status] || isPending) {
                return undefined;
            }
            const probe = checkoutProbes.get(folder) || isCheckout(folder);
            checkoutProbes.set(folder, probe);
            return probe.then((exists) => {
                return exists ? undefined : listed;
            });
        },
        check.isDefined,
    );
    if (!folderChecks.length) {
        return;
    }
    const withoutFolder = (await Promise.all(folderChecks)).filter(check.isDefined);
    if (!withoutFolder.length) {
        return;
    }
    await updateUnchangedEntries({
        entries: withoutFolder,
        update(stored) {
            return {
                ...stored,
                status: ManualReviewStatus.Aborted,
                isPending: false,
                lastUpdatedAt: Date.now(),
            };
        },
    });
    log.info(
        `Aborted manual reviews whose folder is gone: ${withoutFolder
            .map((listed) => listed.branchName)
            .join(', ')}`,
    );
}

async function pollManualReviewFile(stopPolling: () => void) {
    if (manualReviewWatch.stopPolling !== stopPolling) {
        return;
    }
    try {
        const file = await readManualReviewFileSnapshot(manualReviewStatePath);
        const previousSnapshot = manualReviewWatch.previousSnapshot;
        const entries =
            previousSnapshot?.file === file
                ? undefined
                : listManualReviewEntries({
                      file,
                      entryShape: manualReviewEntryShape,
                  });
        const cleanupEntries =
            entries?.filter(({entry}) => {
                return entry.isPending || (entry.status && folderReviewStatuses[entry.status]);
            }) ||
            previousSnapshot?.cleanupEntries ||
            [];
        if (cleanupEntries.length) {
            await settleAbandonedPendingEntries(cleanupEntries).catch((error: unknown) => {
                log.warning(
                    `Failed to settle abandoned manual reviews: ${extractErrorMessage(error)}`,
                );
            });
            await abortReviewsWithoutFolder(cleanupEntries).catch((error: unknown) => {
                log.warning(
                    `Failed to abort manual reviews whose folder is gone: ${extractErrorMessage(error)}`,
                );
            });
        }
        /** A checkout can disappear while the saved review state stays the same. */
        if (manualReviewWatch.stopPolling !== stopPolling || !entries) {
            return;
        }
        const currentEntries = new Map<string, ManualReviewEntry>();
        const changedEntries: ListedManualReviewEntry[] = [];
        /** One pass builds the next snapshot and collects the changed entries together. */
        entries.forEach((listed) => {
            const key = toEntryKey(listed);
            currentEntries.set(key, listed.entry);
            if (!previousSnapshot) {
                return;
            }
            const previous = previousSnapshot.entriesByKey.get(key);
            if (
                !previous ||
                previous.status !== listed.entry.status ||
                previous.isPending !== listed.entry.isPending ||
                previous.lastUpdatedAt !== listed.entry.lastUpdatedAt
            ) {
                changedEntries.push(listed);
            }
        });
        manualReviewWatch.previousSnapshot = {
            file,
            cleanupEntries,
            entriesByKey: currentEntries,
        };
        if (!changedEntries.length) {
            return;
        }
        await Promise.all(
            manualReviewWatch.listeners.map(async (listener) => {
                try {
                    await listener(changedEntries);
                } catch (error) {
                    log.warning(
                        `A manual review state listener failed: ${extractErrorMessage(error)}`,
                    );
                }
            }),
        );
    } catch {
        /**
         * A failed read keeps the last good one, so the next poll doesn't take every entry for a
         * changed one.
         */
    }
}

/**
 * Calls `listener` whenever a manual review records a review's status. What the file held when the
 * first listener was added counts as unchanged. Returns a function that removes the listener, which
 * stops the polling once no listener is left.
 */
export function listenToManualReviewState(listener: ManualReviewListener) {
    manualReviewWatch.listeners = [
        ...manualReviewWatch.listeners,
        listener,
    ];
    if (!manualReviewWatch.stopPolling) {
        const interval = createBlockingInterval(
            async () => {
                await initialPoll;
                await pollManualReviewFile(interval.clearInterval);
            },
            {
                seconds: 2,
            },
        );
        manualReviewWatch.stopPolling = interval.clearInterval;
        const initialPoll = pollManualReviewFile(interval.clearInterval);
    }
    return () => {
        manualReviewWatch.listeners = manualReviewWatch.listeners.filter((existing) => {
            return existing !== listener;
        });
        if (!manualReviewWatch.listeners.length) {
            manualReviewWatch.stopPolling?.();
            manualReviewWatch.stopPolling = undefined;
            manualReviewWatch.previousSnapshot = undefined;
        }
    };
}
