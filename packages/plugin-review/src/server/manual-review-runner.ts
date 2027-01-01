import {
    ManualReviewStatus,
    ManualReviewVerdict,
    type PullRequestRef,
    type ReviewComment,
} from '@agent-storm/common';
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
import {fork} from 'node:child_process';
import {resolve} from 'node:path';
import {checkValidShape} from 'object-shape-tester';
import {ManualReviewAction} from '../review-api.js';
import {fetchFolderPr} from './github-pr.js';
import {resolveReviewFolder, runReviewInitCmd} from './github-review-queue.js';
import {detachInterruptedReview} from './interrupted-refresh.js';
import {
    ManualReviewProcessMethod,
    type ManualReviewProcessData,
    type ManualReviewProcessMessage,
} from './manual-review-process-call.js';
import {
    manualReviewEntryShape,
    toReviewFolder,
    trackReviewRun,
    updateManualReviewEntry,
} from './manual-review-state.js';
import {writeReviewExplanations} from './review-explanations.js';
import {dropStaleReviewFiles} from './stale-review-files.js';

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
 * How long a review's process gets before it's killed, so a stalled git call doesn't keep the PR
 * busy until Agent Storm restarts.
 */
const processTimeout = {
    hours: 1,
} as const satisfies AnyDuration;

/**
 * Runs one `ManualReview` method in a child process and resolves with the review copy's path from a
 * start. `manual-review` runs git synchronously, so in the server's own process a large repo's
 * fetch or checkout freezes every request until it finishes.
 *
 * Don't use a worker thread here: a TS rules config makes tsx start an esbuild process in the
 * thread, and Node never reaps a child process whose thread has ended.
 */
export function runInManualReviewProcess({
    onReviewStateChange,
    ...processData
}: Readonly<
    ManualReviewProcessData & {
        onReviewStateChange: OnReviewStateChange;
    }
>) {
    /** Saves state changes in the order the process sent them, and settles after the last one. */
    const queue = new PromiseQueue();
    return new Promise<string | undefined>((resolvePromise, reject) => {
        const child = fork(resolve(import.meta.dirname, 'manual-review-process.js'), {
            /** JSON would drop the `undefined` copy path that marks a finished run. */
            serialization: 'advanced',
        });
        const timeout = setTimeout(
            () => {
                child.kill();
                void queue.add(() => {
                    return Promise.resolve(
                        reject(new Error('The manual review process timed out.')),
                    );
                });
            },
            convertDuration(processTimeout, {
                milliseconds: true,
            }).milliseconds,
        );
        child.on('message', (message: ManualReviewProcessMessage) => {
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
        child.on('error', (error) => {
            void queue.add(() => Promise.resolve(reject(error)));
        });
        /**
         * A no-op after the outcome, which the queue settles first. Unlike `exit`, `close` comes
         * after every message.
         */
        child.on('close', (exitCode, signal) => {
            clearTimeout(timeout);
            void queue.add(() => {
                return Promise.resolve(
                    reject(new Error(`The manual review process stopped (${signal || exitCode}).`)),
                );
            });
        });
        child.send(processData satisfies ManualReviewProcessData);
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
 * retry. A successful post removes the versions of the diff comments that were sent.
 */
export function toStoredReviewEntry({
    stored,
    state,
    previousStatus,
    author,
    originFolder,
    verdict,
    sentCommentsById,
}: Readonly<{
    stored: Readonly<UnknownObject> | undefined;
    state: Readonly<ReviewState>;
    /** What a failed start puts back. */
    previousStatus: ManualReviewStatus | undefined;
    author: string;
    originFolder: string | undefined;
    verdict: ManualReviewVerdict | undefined;
    sentCommentsById: ReadonlyMap<string, ReadonlyArray<Readonly<ReviewComment>>> | undefined;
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
            sentCommentsById && state.status !== ReviewStatus.PostFailed
                ? entry?.comments?.filter(({id, path, line, body}) => {
                      return !sentCommentsById.get(id)?.some((sent) => {
                          return sent.path === path && sent.line === line && sent.body === body;
                      });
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
    run,
    ...ref
}: Readonly<
    PullRequestRef & {
        folder: string;
        /** Set for a submit, so a failed post records which verdict to retry. */
        verdict?: ManualReviewVerdict | undefined;
        run: (
            params: Readonly<{
                runInProcess: (
                    params: Readonly<
                        SelectFrom<ManualReviewProcessData, {repoDir: true; call: true}>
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
            const sentComments = verdict ? subject.entry?.comments : undefined;
            const sentCommentsById = sentComments?.length
                ? Map.groupBy(sentComments, ({id}) => id)
                : undefined;
            return await run({
                entry: subject.entry,
                originFolder: subject.originFolder,
                prUrl: subject.url,
                async runInProcess({repoDir, call}) {
                    return await runInManualReviewProcess({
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
                                        sentCommentsById,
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
        async run({runInProcess, entry, originFolder, prUrl}) {
            const reviewFolder = entry?.folder || toReviewFolder(params);
            const actions = {
                async [ManualReviewAction.Start]() {
                    if (entry?.status === ManualReviewStatus.Aborted) {
                        await detachInterruptedReview(reviewFolder);
                    }
                    const copyPath = await runInProcess({
                        /** Without a checkout of the PR's repo, the review copy comes from a clone. */
                        repoDir: originFolder || manualReviewSkillDir,
                        call: {
                            method: ManualReviewProcessMethod.Start,
                            pr: prUrl,
                        },
                    });
                    const copyFolder = copyPath || reviewFolder;
                    const headSha = (await findReviewEntry(params))?.headSha;
                    if (headSha) {
                        await dropStaleReviewFiles({
                            folder: copyFolder,
                            headSha,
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
                    await runInProcess({
                        repoDir: reviewFolder,
                        call: {
                            method: ManualReviewProcessMethod.Reset,
                        },
                    });
                    return reviewFolder;
                },
                async [ManualReviewAction.Abort]() {
                    await runInProcess({
                        repoDir: reviewFolder,
                        call: {
                            method: ManualReviewProcessMethod.Abort,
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
    await runTrustedReview({
        ...params,
        verdict,
        async run({runInProcess, entry}) {
            await runInProcess({
                repoDir: entry?.folder || toReviewFolder(params),
                call: {
                    method: ManualReviewProcessMethod.Submit,
                    options: {
                        verdict: forgeVerdicts[verdict],
                        extraComments:
                            entry?.comments?.map((comment) => {
                                return {
                                    ...comment,
                                    line: comment.line || undefined,
                                };
                            }) || [],
                    },
                },
            });
        },
    });
}
