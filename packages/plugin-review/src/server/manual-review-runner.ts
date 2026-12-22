import {ManualReviewStatus, ManualReviewVerdict, type PullRequestRef} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    log,
    PromiseQueue,
    type SelectFrom,
    type UnknownObject,
} from '@augment-vir/common';
import {
    findManualReviewEntry,
    isReviewFolder,
    manualReviewSkillDir,
    manualReviewStatePath,
    readManualReviewFile,
    readReviewTrust,
} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {
    ReviewStatus,
    ReviewVerdict,
    type OnReviewStateChange,
    type ReviewState,
} from 'manual-review';
import {resolve} from 'node:path';
import {Worker} from 'node:worker_threads';
import {checkValidShape} from 'object-shape-tester';
import {ManualReviewAction} from '../review-api.js';
import {fetchFolderPr} from './github-pr.js';
import {resolveReviewFolder, runReviewInitCmd} from './github-review-queue.js';
import {
    manualReviewEntryShape,
    toReviewFolder,
    trackReviewRun,
    updateManualReviewEntry,
} from './manual-review-state.js';
import {
    ManualReviewWorkerMethod,
    type ManualReviewWorkerData,
    type ManualReviewWorkerMessage,
} from './manual-review-worker-call.js';
import {writeReviewExplanations} from './review-explanations.js';
import {findStaleReviewFiles} from './stale-review-files.js';

/**
 * A failed start puts back whatever the review was before it, or counts as aborted when it had
 * none.
 */
const reviewStatuses: Readonly<Record<ReviewStatus, ManualReviewStatus | undefined>> = {
    [ReviewStatus.Started]: ManualReviewStatus.Started,
    [ReviewStatus.StartFailed]: undefined,
    [ReviewStatus.Approved]: ManualReviewStatus.Approved,
    [ReviewStatus.RequestedChanges]: ManualReviewStatus.RequestedChanges,
    [ReviewStatus.Commented]: ManualReviewStatus.Commented,
    [ReviewStatus.PostFailed]: ManualReviewStatus.PostFailed,
    [ReviewStatus.Aborted]: ManualReviewStatus.Aborted,
};

const forgeVerdicts: Readonly<Record<ManualReviewVerdict, ReviewVerdict>> = {
    [ManualReviewVerdict.Approve]: ReviewVerdict.Approve,
    [ManualReviewVerdict.RequestChanges]: ReviewVerdict.RequestChanges,
    [ManualReviewVerdict.Comment]: ReviewVerdict.Comment,
};

/**
 * How long a worker gets before it's terminated, so a stalled git call doesn't keep the PR busy
 * until Agent Storm restarts.
 */
const workerTimeout = {
    hours: 1,
} as const satisfies AnyDuration;

/**
 * Runs one `ManualReview` method in a worker thread and resolves with the review copy's path from a
 * start. `manual-review` runs git synchronously, so on the server's main thread a large repo's
 * fetch or checkout freezes every request until it finishes.
 */
function runInManualReviewWorker({
    onReviewStateChange,
    ...workerData
}: Readonly<
    ManualReviewWorkerData & {
        onReviewStateChange: OnReviewStateChange;
    }
>) {
    /** Saves state changes in the order the worker sent them, and settles after the last one. */
    const queue = new PromiseQueue();
    return new Promise<string | undefined>((resolvePromise, reject) => {
        const worker = new Worker(resolve(import.meta.dirname, 'manual-review-worker.js'), {
            workerData: workerData satisfies ManualReviewWorkerData,
        });
        const timeout = setTimeout(
            () => {
                void worker.terminate();
                void queue.add(() => {
                    return Promise.resolve(
                        reject(new Error('The manual review worker timed out.')),
                    );
                });
            },
            convertDuration(workerTimeout, {
                milliseconds: true,
            }).milliseconds,
        );
        worker.on('message', (message: ManualReviewWorkerMessage) => {
            if ('state' in message) {
                queue
                    .add(async () => {
                        await onReviewStateChange(message.state);
                    })
                    .catch((error: unknown) => {
                        log.warning(
                            `Failed to save the manual review's state: ${extractErrorMessage(error)}`,
                        );
                    });
            } else if ('copyPath' in message) {
                void queue.add(() => Promise.resolve(resolvePromise(message.copyPath)));
            } else {
                void queue.add(() => Promise.resolve(reject(new Error(message.errorMessage))));
            }
        });
        worker.on('error', (error) => {
            void queue.add(() => {
                return Promise.resolve(
                    reject(check.isError(error) ? error : new Error(extractErrorMessage(error))),
                );
            });
        });
        /** A no-op after the outcome, which the queue settles first. */
        worker.on('exit', (exitCode) => {
            clearTimeout(timeout);
            void queue.add(() => {
                return Promise.resolve(
                    reject(new Error(`The manual review worker exited with code ${exitCode}.`)),
                );
            });
        });
    });
}

async function findReviewEntry(ref: Readonly<PullRequestRef>) {
    return findManualReviewEntry({
        ...ref,
        file: await readManualReviewFile(manualReviewStatePath),
        entryShape: manualReviewEntryShape,
    })?.entry;
}

/**
 * Who opened the PR and where its review was started from. A Build folder must have the PR checked
 * out, since its path trust then counts as trusting the PR's source.
 */
async function findReviewSubject({
    folder,
    ...ref
}: Readonly<
    PullRequestRef & {
        folder: string;
    }
>) {
    if (!isReviewFolder(folder)) {
        const pullRequest = await fetchFolderPr({
            folder,
        });
        if (
            pullRequest?.owner.toLowerCase() !== ref.owner.toLowerCase() ||
            pullRequest.repoName.toLowerCase() !== ref.repoName.toLowerCase() ||
            pullRequest.number !== ref.number
        ) {
            throw new Error(
                `${folder} doesn't have ${ref.owner}/${ref.repoName}#${ref.number} checked out.`,
            );
        }
        return {
            author: pullRequest.author,
            url: pullRequest.url,
            originFolder: folder,
            entry: await findReviewEntry(ref),
        };
    }
    const entry = await findReviewEntry(ref);
    if (entry?.author && entry.prUrl) {
        return {
            author: entry.author,
            url: entry.prUrl,
            originFolder: entry.originFolder,
            entry,
        };
    }
    const {pullRequest: queuedPr} = await resolveReviewFolder({
        ...ref,
        createFolder: false,
    });
    return {
        author: queuedPr.author,
        url: queuedPr.url,
        originFolder: entry?.originFolder,
        entry,
    };
}

/**
 * Who opened the PR and whether its source and author are trusted. `folder` is the PR's review
 * folder, or the Build folder that has the PR checked out, whose path trust also trusts the
 * source.
 */
export async function readManualReviewTrust(
    params: Readonly<
        PullRequestRef & {
            folder: string;
        }
    >,
) {
    const subject = await findReviewSubject(params);
    return {
        ...subject,
        ...(await readReviewTrust({
            owner: params.owner,
            repoName: params.repoName,
            author: subject.author,
            originFolder: subject.originFolder,
        })),
    };
}

/**
 * The state file's entry for a review after it reports `state`. A failed post records `verdict` to
 * retry, and any other state after a submit removes the diff comments that were sent.
 */
export function toStoredReviewEntry({
    stored,
    state,
    previousStatus,
    author,
    originFolder,
    verdict,
    sentCommentIds,
}: Readonly<{
    stored: Readonly<UnknownObject> | undefined;
    state: Readonly<ReviewState>;
    /** What a failed start puts back. */
    previousStatus: ManualReviewStatus | undefined;
    author: string;
    originFolder: string | undefined;
    verdict: ManualReviewVerdict | undefined;
    sentCommentIds: ReadonlyArray<string> | undefined;
}>) {
    const entry = checkValidShape(stored, manualReviewEntryShape) ? stored : undefined;
    return {
        ...stored,
        status: reviewStatuses[state.status] || previousStatus || ManualReviewStatus.Aborted,
        isPending: state.isPending,
        lastUpdatedAt: Date.now(),
        prNumber: state.prNumber,
        prUrl: state.prUrl,
        headSha: state.headSha || entry?.headSha,
        folder: state.copyPath || entry?.folder,
        author,
        originFolder,
        failedVerdict: state.status === ReviewStatus.PostFailed ? verdict : undefined,
        comments:
            verdict && state.status !== ReviewStatus.PostFailed
                ? entry?.comments?.filter((comment) => {
                      return !sentCommentIds?.includes(comment.id);
                  })
                : entry?.comments,
    };
}

/**
 * Runs `run` with a `ManualReview` runner that records each state change in the state file, once
 * the PR's source and author are both trusted. Throws without running anything otherwise.
 */
async function runTrustedReview<T>({
    folder,
    verdict,
    sentCommentIds,
    run,
    ...ref
}: Readonly<
    PullRequestRef & {
        folder: string;
        /** Set for a submit, so a failed post records which verdict to retry. */
        verdict?: ManualReviewVerdict | undefined;
        /** Diff pane comments sent with a submit, removed once the review posts. */
        sentCommentIds?: ReadonlyArray<string> | undefined;
        run: (
            params: Readonly<{
                runInWorker: (
                    params: Readonly<
                        SelectFrom<ManualReviewWorkerData, {repoDir: true; call: true}>
                    >,
                ) => Promise<string | undefined>;
                entry: Awaited<ReturnType<typeof findReviewEntry>>;
                originFolder: string | undefined;
                prUrl: string;
            }>,
        ) => Promise<T>;
    }
>) {
    const subject = await readManualReviewTrust({
        ...ref,
        folder,
    });
    if (!subject.isSourceTrusted || !subject.isAuthorTrusted) {
        const untrusted = [
            !subject.isSourceTrusted && `${ref.owner}/${ref.repoName} (or all of ${ref.owner})`,
            !subject.isAuthorTrusted &&
                (subject.author ? `its author ${subject.author}` : 'its author'),
        ].filter(check.isTruthy);
        throw new Error(
            `Trust ${untrusted.join(' and ')} first. Until then, Agent Storm won't run ${subject.url}'s code.`,
        );
    }
    return await trackReviewRun({
        prUrl: subject.url,
        async run() {
            return await run({
                entry: subject.entry,
                originFolder: subject.originFolder,
                prUrl: subject.url,
                async runInWorker({repoDir, call}) {
                    return await runInManualReviewWorker({
                        repoDir,
                        call,
                        reviewCopiesDir: manualReviewSkillDir,
                        reviewFolder: subject.entry?.folder || toReviewFolder(ref),
                        async onReviewStateChange(state) {
                            await updateManualReviewEntry({
                                repo: state.repo,
                                branchName: state.headBranch,
                                update(stored) {
                                    return toStoredReviewEntry({
                                        stored,
                                        state,
                                        previousStatus: subject.entry?.status,
                                        author: subject.author,
                                        originFolder: subject.originFolder,
                                        verdict,
                                        sentCommentIds,
                                    });
                                },
                            });
                        },
                    });
                },
            });
        },
    });
}

/**
 * Starts, resets, or aborts the manual review of a PR, once its source and author are trusted.
 * `folder` is the PR's review folder, or the Build folder that has the PR checked out, whose review
 * runs in a copy so the folder itself is left alone. Start runs the review init command in its
 * copy. Both start and reset regenerate AI explanations for the files left to review.
 */
export async function runManualReview({
    action,
    ...params
}: Readonly<
    PullRequestRef & {
        folder: string;
        action: ManualReviewAction;
    }
>) {
    await runTrustedReview({
        ...params,
        async run({runInWorker, entry, originFolder, prUrl}) {
            const reviewFolder = entry?.folder || toReviewFolder(params);
            const actions = {
                async [ManualReviewAction.Start]() {
                    const copyPath = await runInWorker({
                        /** Without a checkout of the PR's repo, the review copy comes from a clone. */
                        repoDir: originFolder || manualReviewSkillDir,
                        call: {
                            method: ManualReviewWorkerMethod.Start,
                            pr: prUrl,
                        },
                    });
                    const copyFolder = copyPath || reviewFolder;
                    const headSha = (await findReviewEntry(params))?.headSha;
                    const staleFiles = headSha
                        ? await findStaleReviewFiles({
                              folder: copyFolder,
                              headSha,
                          })
                        : [];
                    if (staleFiles.length) {
                        log.warning(
                            `Resetting the manual review of ${params.owner}/${params.repoName}#${params.number}: its refresh left ${staleFiles.length} files the PR doesn't change.`,
                        );
                        await runInWorker({
                            repoDir: copyFolder,
                            call: {
                                method: ManualReviewWorkerMethod.Reset,
                            },
                        });
                    }
                    await runReviewInitCmd({
                        owner: params.owner,
                        repoName: params.repoName,
                        folder: copyFolder,
                    });
                    return copyFolder;
                },
                async [ManualReviewAction.Reset]() {
                    await runInWorker({
                        repoDir: reviewFolder,
                        call: {
                            method: ManualReviewWorkerMethod.Reset,
                        },
                    });
                    return reviewFolder;
                },
                async [ManualReviewAction.Abort]() {
                    await runInWorker({
                        repoDir: reviewFolder,
                        call: {
                            method: ManualReviewWorkerMethod.Abort,
                        },
                    });
                    return undefined;
                },
            } satisfies Record<ManualReviewAction, () => Promise<string | undefined>>;
            const folder = await actions[action]();
            if (folder) {
                /** Run in the background so the review's other actions aren't held up. */
                void writeReviewExplanations({
                    folder,
                    prUrl,
                });
            }
        },
    });
}

/**
 * Posts the PR's review with `verdict`, along with the comments typed into its copy and those
 * written in the Diff pane, once its source and author are trusted.
 */
export async function submitManualReview({
    verdict,
    ...params
}: Readonly<
    PullRequestRef & {
        folder: string;
        verdict: ManualReviewVerdict;
    }
>) {
    const comments = (await findReviewEntry(params))?.comments || [];
    await runTrustedReview({
        ...params,
        verdict,
        sentCommentIds: comments.map((comment) => comment.id),
        async run({runInWorker, entry}) {
            await runInWorker({
                repoDir: entry?.folder || toReviewFolder(params),
                call: {
                    method: ManualReviewWorkerMethod.Submit,
                    options: {
                        verdict: forgeVerdicts[verdict],
                        extraComments: comments.map((comment) => {
                            return {
                                ...comment,
                                line: comment.line || undefined,
                            };
                        }),
                    },
                },
            });
        },
    });
}
