import {
    busyPaneStatuses,
    createFolderReviewPrompt,
    createManualReviewPrompt,
    finishedPrStatuses,
    ManualReviewStatus,
    ThreadOrigin,
    type PullRequestRef,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {
    awaitedForEach,
    extractErrorMessage,
    log,
    removeDuplicates,
    wait,
} from '@augment-vir/common';
import {tryGit} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {readdir} from 'node:fs/promises';
import {
    listenToAssigneeQueue,
    listenToReviewQueue,
    readAssigneeQueue,
    readReviewQueue,
    resolveReviewFolder,
} from './github-review-queue.js';
import {
    readManualReviewEntry,
    readManualReviewState,
    toReviewFolder,
} from './manual-review-state.js';
import {readReviewHost} from './review-host.js';
import {readReviewThreadStatus} from './review-threads.js';
import {findReviewedCheckouts} from './watch-mode.js';

/** An unreadable settings file leaves automatic reviews on, like the setting's default. */
async function isAutoManualReviewDisabled() {
    return !!(
        await readReviewHost()
            .loadSettings()
            .catch(() => undefined)
    )?.disableAutoManualReview;
}

export type ReviewAutoStartDeps = {
    /** Sends `prompt` to the folder's review thread, starting one when it has none. */
    sendToReviewThread(
        params: Readonly<{folder: string; prompt: string; prUrl: string}>,
    ): Promise<unknown>;
    /** Runs the repo's review init command in the review folder's shell tab. */
    runReviewInitCmd(pullRequest: Readonly<PullRequestRef>): Promise<void>;
};

const autoStartState: {
    /** PRs already looked at since the server started, so each is only tried once. */
    triedUrls: ReadonlyArray<string>;
    /**
     * `<url>@<head sha>` of each outdated review restarted or being checked, so each head is tried
     * once.
     */
    restartedHeads: ReadonlyArray<string>;
    /** Each PR's latest launch from the Reviewer or Assignee list, by URL. */
    launches: Map<string, Readonly<{startedAt: number; isLaunching: boolean}>>;
    /** The latest setup target and deadline for each PR still waiting to run its init command. */
    reviewInitWaits: Map<
        string,
        Readonly<{pullRequest: Readonly<ReviewQueuePr>; deadline: number}>
    >;
    /** Each PR's resent failed verdicts since the server started, by URL. */
    failedPostRetries: Readonly<Record<string, {count: number; sentAt: number}>>;
    /** How many times each PR's failed review start has been launched again, by URL. */
    failedStartRetries: Readonly<Record<string, number>>;
} = {
    triedUrls: [],
    restartedHeads: [],
    launches: new Map(),
    reviewInitWaits: new Map(),
    failedPostRetries: {},
    failedStartRetries: {},
};

/**
 * How many times a failed verdict post or review start is tried again before it's left for the
 * reviewer to retry.
 */
const maxFailedRetries = 3;

/** How long a launch gets to record a new review before the queue tries the same start again. */
const retryGap = {
    milliseconds: 600_000,
} as const satisfies AnyDuration;

/** A verdict posted since the last launch can start another review before the retry gap. */
function canLaunchReview(url: string, verdictAt?: number) {
    const launch = autoStartState.launches.get(url);
    return (
        !launch ||
        (!launch.isLaunching &&
            ((verdictAt != undefined && verdictAt > launch.startedAt) ||
                Date.now() - launch.startedAt > retryGap.milliseconds))
    );
}

/**
 * Starts a manual review of every PR in the Reviewer or Assignee list without one, so each is ready
 * by the time it's opened, and of every Build folder's branch that just got a PR. A reviewed PR
 * whose review is requested again gets its review restarted. Runs whether or not any frontend is
 * open. Returns a function that stops it.
 */
export function startReviewAutoStart(deps: Readonly<ReviewAutoStartDeps>) {
    const stopListeners = [
        readReviewHost().listenToNewFolderPrs(({path, branch, prUrl, prStatus}) => {
            if (
                !branch ||
                !prUrl ||
                finishedPrStatuses[prStatus] ||
                autoStartState.triedUrls.includes(prUrl)
            ) {
                return;
            }
            autoStartState.triedUrls = [
                ...autoStartState.triedUrls,
                prUrl,
            ];
            void autoStartBuildReview({
                folder: path,
                branchName: branch,
                prUrl,
                deps,
            });
        }),
        listenToReviewQueue(createQueueListener(deps)),
        listenToAssigneeQueue(createQueueListener(deps)),
    ];
    /**
     * The queues only poll GitHub once something reads them. Polling starts before the read's pane
     * lookup, so a failing lookup can be ignored.
     */
    readReviewQueue().catch(() => undefined);
    readAssigneeQueue().catch(() => undefined);
    return () => {
        stopListeners.forEach((stopListener) => stopListener());
    };
}

/**
 * Restarts a finished review only when the viewer's review request is new since the list's previous
 * update, or when the verdict is older than {@link postedVerdictListingLag}. Posting a verdict
 * clears the request on GitHub, but the search can keep listing it for an update or two, which
 * would otherwise restart the review that was just posted. The age check catches a request made
 * again before the list's next update, which never leaves the list.
 */
function createQueueListener(deps: Readonly<ReviewAutoStartDeps>) {
    const queueState: {
        /** Undefined until the list's first update. */
        awaitingUrls: ReadonlyArray<string> | undefined;
    } = {
        awaitingUrls: undefined,
    };
    return (pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => {
        const previousAwaitingUrls = queueState.awaitingUrls;
        queueState.awaitingUrls = pullRequests
            .filter((pr) => pr.isAwaitingViewerReview)
            .map((pr) => pr.url);
        /** A PR from outside the repo would put a stranger's code and text in front of the AI. */
        const reviewablePrs = pullRequests.filter((pr) => {
            return pr.isAuthorTrusted && !pr.isViewerAuthor && !pr.isDraft;
        });
        const candidates = reviewablePrs
            .map((pr) => {
                return {
                    pullRequest: pr,
                    isReRequested:
                        !!previousAwaitingUrls &&
                        pr.isAwaitingViewerReview &&
                        !previousAwaitingUrls.includes(pr.url),
                };
            })
            .filter(({pullRequest, isReRequested}) => {
                return (
                    isReRequested ||
                    pullRequest.isAwaitingViewerReview ||
                    !autoStartState.triedUrls.includes(pullRequest.url) ||
                    (autoStartState.launches.has(pullRequest.url) &&
                        canLaunchReview(pullRequest.url))
                );
            });
        autoStartState.triedUrls = removeDuplicates([
            ...autoStartState.triedUrls,
            ...candidates.map(({pullRequest}) => pullRequest.url),
        ]);
        /** Starting an AI takes a while, and the queue's next update shouldn't wait on it. */
        void awaitedForEach(candidates, async ({pullRequest, isReRequested}) => {
            await autoStartReview({
                pullRequest,
                isReRequested,
                deps,
            });
        });
        void awaitedForEach(reviewablePrs, async (pullRequest) => {
            await restartOutdatedReview({
                pullRequest,
                deps,
            });
            await retryFailedPost({
                pullRequest,
                deps,
            });
        });
    };
}

/**
 * The review's checkout when it was staged from an older head commit than the PR's current one and
 * the reviewer hasn't read any of it yet: no staged files (staging is how a file gets marked read)
 * and no comments stored from the diff pane. Reviews are stored by branch, so a review of an
 * earlier PR on the same branch doesn't count: its checkout is deleted once that PR closes.
 */
async function findUnreadOutdatedReviewFolder(pullRequest: Readonly<ReviewQueuePr>) {
    const review = await readManualReviewEntry(pullRequest);
    if (
        review?.status !== ManualReviewStatus.Started ||
        review.prNumber !== pullRequest.number ||
        review.isPending ||
        !review.headSha ||
        review.headSha === pullRequest.headSha ||
        /** A review started in any other checkout would have `start` switch that checkout's branch. */
        review.folder !== toReviewFolder(pullRequest) ||
        review.comments?.length
    ) {
        return undefined;
    }
    /** Undefined when git fails, such as for a folder that's gone. */
    const stagedFiles = await tryGit(review.folder, [
        'diff',
        '--cached',
        '--name-only',
    ]);
    return stagedFiles == undefined || stagedFiles.trim() ? undefined : review.folder;
}

/** Starts an unread review over on the PR's new head commit, once per head commit. */
async function restartOutdatedReview({
    pullRequest,
    deps,
}: Readonly<{
    pullRequest: Readonly<ReviewQueuePr>;
    deps: Readonly<ReviewAutoStartDeps>;
}>) {
    if (await isAutoManualReviewDisabled()) {
        return;
    }
    const restartKey = `${pullRequest.url}@${pullRequest.headSha}`;
    if (!pullRequest.headSha || autoStartState.restartedHeads.includes(restartKey)) {
        return;
    }
    /** Claimed before the checks, since the Reviewer and Assignee lists can both list the PR. */
    autoStartState.restartedHeads = [
        ...autoStartState.restartedHeads,
        restartKey,
    ];
    try {
        const folder = await findUnreadOutdatedReviewFolder(pullRequest);
        if (!folder) {
            /** The review can still become restartable for this head, such as once it stops pending. */
            autoStartState.restartedHeads = autoStartState.restartedHeads.filter((key) => {
                return key !== restartKey;
            });
            return;
        }
        const [checkout] = await findReviewedCheckouts({
            deps: readReviewHost(),
            branches: [
                pullRequest,
            ],
        });
        await deps.sendToReviewThread({
            /**
             * Build's sidebar row spins, and the checkout's AI Review tab shows the run, only for
             * the review thread whose folder is the checkout itself.
             */
            folder: checkout || folder,
            prUrl: pullRequest.url,
            /**
             * Names the thread's own folder: an agent told to run in another folder hands the run
             * to a new sidebar thread there.
             */
            prompt: createManualReviewPrompt({
                pullRequest,
                folder: checkout || folder,
                isPrCheckedOut: !!checkout,
            }),
        });
        log.info(
            `Restarted the manual review of ${pullRequest.url} on its new head ${pullRequest.headSha.slice(0, 7)}.`,
        );
    } catch (error) {
        log.warning(
            `Failed to restart the outdated manual review of ${pullRequest.url}: ${extractErrorMessage(error)}`,
        );
    }
}

/**
 * Sends a verdict whose post failed again. Until it posts, the skill refuses to start the review
 * over, since starting would discard the comments that failed to post.
 */
async function retryFailedPost({
    pullRequest,
    deps,
}: Readonly<{
    pullRequest: Readonly<ReviewQueuePr>;
    deps: Readonly<ReviewAutoStartDeps>;
}>) {
    try {
        if (await isAutoManualReviewDisabled()) {
            return;
        }
        const review = await readManualReviewEntry(pullRequest);
        if (
            review?.status !== ManualReviewStatus.PostFailed ||
            review.isPending ||
            review.prNumber !== pullRequest.number ||
            !review.failedVerdict ||
            !review.folder ||
            busyPaneStatuses[
                await readReviewThreadStatus({
                    folder: review.folder,
                    origin: ThreadOrigin.Review,
                })
            ]
        ) {
            return;
        }
        /** Checked and claimed with no await between, since both lists can list the PR. */
        const previousRetry = autoStartState.failedPostRetries[pullRequest.url];
        if (
            previousRetry &&
            (previousRetry.count >= maxFailedRetries ||
                Date.now() - previousRetry.sentAt <= retryGap.milliseconds)
        ) {
            return;
        }
        autoStartState.failedPostRetries = {
            ...autoStartState.failedPostRetries,
            [pullRequest.url]: {
                count: (previousRetry?.count ?? 0) + 1,
                sentAt: Date.now(),
            },
        };
        await deps.sendToReviewThread({
            folder: review.folder,
            prUrl: pullRequest.url,
            prompt: createFolderReviewPrompt({
                command: review.failedVerdict,
                folder: review.folder,
            }),
        });
        log.info(`Retried the failed ${review.failedVerdict} post on ${pullRequest.url}.`);
    } catch (error) {
        log.warning(
            `Failed to retry the failed review post on ${pullRequest.url}: ${extractErrorMessage(error)}`,
        );
    }
}

/** A review in one of these is done, so a new request for the viewer's review starts it over. */
const finishedReviewStatuses: Readonly<Record<ManualReviewStatus, boolean>> = {
    [ManualReviewStatus.Approved]: true,
    [ManualReviewStatus.RequestedChanges]: true,
    [ManualReviewStatus.Commented]: true,
    [ManualReviewStatus.Aborted]: false,
    [ManualReviewStatus.PostFailed]: false,
    [ManualReviewStatus.Started]: false,
};

const reviewInitTimeout = {
    milliseconds: 3_600_000,
} as const satisfies AnyDuration;

/** Runs the repo's init command once the skill has set the review folder up. */
async function initStartedReview({
    pullRequest,
    deps,
}: Readonly<{
    pullRequest: Readonly<ReviewQueuePr>;
    deps: Readonly<ReviewAutoStartDeps>;
}>) {
    const previousWait = autoStartState.reviewInitWaits.get(pullRequest.url);
    autoStartState.reviewInitWaits.set(pullRequest.url, {
        pullRequest,
        deadline: Math.max(
            previousWait?.deadline ?? 0,
            Date.now() + reviewInitTimeout.milliseconds,
        ),
    });
    if (previousWait) {
        return;
    }
    try {
        for (;;) {
            const currentWait = autoStartState.reviewInitWaits.get(pullRequest.url);
            if (!currentWait || Date.now() >= currentWait.deadline) {
                throw new Error('Timed out waiting for review setup.');
            }
            const startedReview = await readManualReviewState(currentWait.pullRequest);
            if (
                autoStartState.reviewInitWaits.get(pullRequest.url) === currentWait &&
                startedReview?.status === ManualReviewStatus.Started &&
                !startedReview.isPending
            ) {
                await deps.runReviewInitCmd(currentWait.pullRequest);
                return;
            }
            await wait({
                seconds: 5,
            });
        }
    } catch (error) {
        log.warning(
            `Failed to run the review init command for ${pullRequest.url}: ${extractErrorMessage(error)}`,
        );
    } finally {
        autoStartState.reviewInitWaits.delete(pullRequest.url);
    }
}

/**
 * How long after a verdict is posted the search can still list the viewer's cleared review request.
 * A request seen on a verdict older than this was made after the verdict.
 */
const postedVerdictListingLag: AnyDuration = {
    minutes: 5,
};

async function autoStartReview({
    pullRequest,
    isReRequested,
    deps,
}: Readonly<{
    pullRequest: Readonly<ReviewQueuePr>;
    isReRequested: boolean;
    deps: Readonly<ReviewAutoStartDeps>;
}>) {
    try {
        if (await isAutoManualReviewDisabled()) {
            return;
        }
        const {folder, review} = await resolveReviewFolder({
            owner: pullRequest.owner,
            repoName: pullRequest.repoName,
            number: pullRequest.number,
            createFolder: false,
        });
        const isRestart =
            !!review &&
            !review.isPending &&
            finishedReviewStatuses[review.status] &&
            (isReRequested ||
                (pullRequest.isAwaitingViewerReview &&
                    Date.now() - review.lastUpdatedAt >
                        convertDuration(postedVerdictListingLag, {
                            milliseconds: true,
                        }).milliseconds));
        const verdictAt = isRestart ? review.lastUpdatedAt : undefined;
        if ((!isRestart && review) || !canLaunchReview(pullRequest.url, verdictAt)) {
            return;
        }
        const previousLaunch = autoStartState.launches.get(pullRequest.url);
        /** A provider can fail before the skill has written anything to the review folder. */
        const isRetry =
            !isRestart && (!!previousLaunch || !!(await readdir(folder).catch(() => [])).length);
        const isRestartRetry =
            verdictAt != undefined && !!previousLaunch && previousLaunch.startedAt >= verdictAt;
        /** Either queue can claim this PR while the other is reading its folder or thread. */
        if (
            (isRetry &&
                (autoStartState.failedStartRetries[pullRequest.url] || 0) >= maxFailedRetries) ||
            ((isRetry || isRestartRetry) &&
                busyPaneStatuses[
                    await readReviewThreadStatus({
                        folder,
                        origin: ThreadOrigin.Review,
                    })
                ]) ||
            !canLaunchReview(pullRequest.url, verdictAt)
        ) {
            return;
        }
        const startedAt = Date.now();
        autoStartState.launches.set(pullRequest.url, {
            startedAt,
            isLaunching: true,
        });
        if (isRetry) {
            autoStartState.failedStartRetries = {
                ...autoStartState.failedStartRetries,
                [pullRequest.url]: (autoStartState.failedStartRetries[pullRequest.url] || 0) + 1,
            };
        }
        try {
            await resolveReviewFolder({
                owner: pullRequest.owner,
                repoName: pullRequest.repoName,
                number: pullRequest.number,
                createFolder: true,
            });
            await deps.sendToReviewThread({
                folder,
                prUrl: pullRequest.url,
                prompt: createManualReviewPrompt({
                    pullRequest,
                    folder,
                }),
            });
        } finally {
            autoStartState.launches.set(pullRequest.url, {
                startedAt,
                isLaunching: false,
            });
        }
        log.info(
            `${isRestart ? 'Restarted' : isRetry ? 'Retried' : 'Started'} a manual review of ${pullRequest.url}.`,
        );
        /** The skill can take a long while to set up, and the next PR's start shouldn't wait on it. */
        void initStartedReview({
            pullRequest,
            deps,
        });
    } catch (error) {
        log.warning(
            `Failed to auto-start a manual review of ${pullRequest.url}: ${extractErrorMessage(error)}`,
        );
    }
}

/** Reviews in the Build folder itself, so the folder's review thread gets the prompt. */
async function autoStartBuildReview({
    folder,
    branchName,
    prUrl,
    deps,
}: Readonly<{
    folder: string;
    branchName: string;
    prUrl: string;
    deps: Readonly<ReviewAutoStartDeps>;
}>) {
    try {
        const slug = await readReviewHost().getRepoSlug(folder);
        if (
            (await isAutoManualReviewDisabled()) ||
            !slug ||
            (await readManualReviewState({
                owner: slug.owner,
                repoName: slug.name,
                branchName,
                url: prUrl,
            }))
        ) {
            return;
        }
        await deps.sendToReviewThread({
            folder,
            prUrl,
            prompt: createManualReviewPrompt({
                pullRequest: {
                    owner: slug.owner,
                    repoName: slug.name,
                    url: prUrl,
                },
                folder,
                isPrCheckedOut: true,
            }),
        });
        log.info(`Started a manual review of ${prUrl} in ${folder}.`);
    } catch (error) {
        log.warning(
            `Failed to auto-start a manual review of ${prUrl}: ${extractErrorMessage(error)}`,
        );
    }
}
