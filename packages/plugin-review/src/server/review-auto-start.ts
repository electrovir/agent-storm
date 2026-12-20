import {
    finishedPrStatuses,
    ManualReviewStatus,
    type PullRequestRef,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    awaitedFilter,
    awaitedForEach,
    extractErrorMessage,
    filterMap,
    log,
} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {ManualReviewAction} from '../review-api.js';
import {fetchFolderPr} from './github-pr.js';
import {
    listenToAssigneeQueue,
    listenToReviewQueue,
    readLocalQueue,
    readReviewQueue,
    resolveReviewFolder,
} from './github-review-queue.js';
import {
    readManualReviewTrust,
    runManualReview,
    submitManualReview,
} from './manual-review-runner.js';
import {
    isReviewRunning,
    readManualReviewEntry,
    readManualReviewState,
    toReviewFolder,
    wasStartInterrupted,
} from './manual-review-state.js';
import {readReviewHost} from './review-host.js';
import {findStaleReviewFiles} from './stale-review-files.js';

/** An unreadable settings file leaves automatic reviews on, like the setting's default. */
async function isAutoManualReviewDisabled() {
    return !!(
        await readReviewHost()
            .loadSettings()
            .catch(() => undefined)
    )?.disableAutoManualReview;
}

/**
 * Starting a review runs the PR's code, so a PR whose source or author isn't trusted is skipped
 * until the reviewer trusts them.
 */
async function isReviewTrusted(
    params: Readonly<
        PullRequestRef & {
            folder: string;
        }
    >,
) {
    const trust = await readManualReviewTrust(params).catch(() => undefined);
    return !!trust?.isSourceTrusted && trust.isAuthorTrusted;
}

const autoStartState: {
    /** PRs already looked at since the server started, so each is only tried once. */
    triedUrls: Set<string>;
    /**
     * `<url>@<head sha>` of each outdated review restarted or being checked, so each head is tried
     * once.
     */
    restartedHeads: Set<string>;
    /** Each PR's latest launch from the Reviewer or Assignee list, by URL. */
    launches: Map<string, Readonly<{startedAt: number; isLaunching: boolean}>>;
    /** Each PR's resent failed verdicts since the server started, by URL. */
    failedPostRetries: Readonly<Record<string, {count: number; sentAt: number}>>;
    /** How many times each PR's failed review start has been launched again, by URL. */
    failedStartRetries: Readonly<Record<string, number>>;
} = {
    triedUrls: new Set(),
    restartedHeads: new Set(),
    launches: new Map(),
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

/**
 * Whether a missing or aborted review of `prUrl` is a start that didn't finish, launched by the
 * queue or interrupted by a restart, rather than a review the reviewer aborted.
 */
function isRetryableStart(prUrl: string) {
    return autoStartState.launches.has(prUrl) || wasStartInterrupted(prUrl);
}

/** A verdict posted since the last launch can start another review before the retry gap. */
export function canLaunchReview(
    launch: Readonly<{startedAt: number; isLaunching: boolean}> | undefined,
    verdictAt?: number,
) {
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
export function startReviewAutoStart() {
    const stopListeners = [
        readReviewHost().listenToNewFolderPrs(({path, branch, prUrl, prStatus}) => {
            if (
                !branch ||
                !prUrl ||
                finishedPrStatuses[prStatus] ||
                autoStartState.triedUrls.has(prUrl)
            ) {
                return;
            }
            void autoStartBuildReview({
                folder: path,
                branchName: branch,
                prUrl,
            });
        }),
        listenToReviewQueue(createQueueListener()),
        listenToAssigneeQueue(createQueueListener()),
    ];
    /**
     * The queues only poll GitHub once something reads them. Polling starts before the read's pane
     * lookup, so a failing lookup can be ignored.
     */
    readReviewQueue().catch(() => undefined);
    readLocalQueue().catch(() => undefined);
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
function createQueueListener() {
    const queueState: {
        /** Undefined until the list's first update. */
        awaitingUrls: ReadonlySet<string> | undefined;
    } = {
        awaitingUrls: undefined,
    };
    return (pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => {
        const previousAwaitingUrls = queueState.awaitingUrls;
        const awaitingUrls = new Set<string>();
        pullRequests.forEach((pr) => {
            if (pr.isAwaitingViewerReview) {
                awaitingUrls.add(pr.url);
            }
        });
        queueState.awaitingUrls = awaitingUrls;
        /** Reading trust takes a while, and the queue's next update shouldn't wait on it. */
        void startQueuedReviews({
            pullRequests,
            previousAwaitingUrls,
        });
    };
}

async function startQueuedReviews({
    pullRequests,
    previousAwaitingUrls,
}: Readonly<{
    pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>;
    previousAwaitingUrls: ReadonlySet<string> | undefined;
}>) {
    const reviewablePrs = await awaitedFilter(pullRequests, async (pr) => {
        return (
            !pr.isViewerAuthor &&
            !pr.isDraft &&
            (await isReviewTrusted({
                ...pr,
                folder: toReviewFolder(pr),
            }))
        );
    });
    const candidates = filterMap(
        reviewablePrs,
        (pullRequest) => {
            if (
                pullRequest.isAwaitingViewerReview ||
                !autoStartState.triedUrls.has(pullRequest.url) ||
                (isRetryableStart(pullRequest.url) &&
                    canLaunchReview(autoStartState.launches.get(pullRequest.url)))
            ) {
                return {
                    pullRequest,
                    isReRequested:
                        !!previousAwaitingUrls &&
                        pullRequest.isAwaitingViewerReview &&
                        !previousAwaitingUrls.has(pullRequest.url),
                };
            }
            return undefined;
        },
        check.isDefined,
    );
    candidates.forEach(({pullRequest}) => {
        autoStartState.triedUrls.add(pullRequest.url);
    });
    await awaitedForEach(candidates, async ({pullRequest, isReRequested}) => {
        await autoStartReview({
            pullRequest,
            isReRequested,
        });
    });
    await awaitedForEach(reviewablePrs, async (pullRequest) => {
        await restartOutdatedReview(pullRequest);
        await retryFailedPost(pullRequest);
    });
}

/**
 * The review's copy when it is in progress on an older head commit than the PR's current one, or
 * shows files the PR doesn't change. Reviews are stored by branch, so a review of an earlier PR on
 * the same branch doesn't count: its copy is deleted once that PR closes.
 */
async function findOutdatedReviewFolder(pullRequest: Readonly<ReviewQueuePr>) {
    const review = await readManualReviewEntry(pullRequest);
    if (
        review?.status !== ManualReviewStatus.Started ||
        review.prNumber !== pullRequest.number ||
        review.isPending ||
        !review.headSha ||
        !review.folder ||
        review.folder !== toReviewFolder(pullRequest)
    ) {
        return undefined;
    }
    const isOutdated =
        review.headSha !== pullRequest.headSha ||
        !!(
            await findStaleReviewFiles({
                folder: review.folder,
                headSha: review.headSha,
            })
        ).length;
    return isOutdated ? review.folder : undefined;
}

/**
 * Starts an outdated in-progress review over, once per head commit. Plain `start`, not `reset`: it
 * moves every file read since the last posted review back to unstaged but keeps that review's
 * commits, and stored comments survive it. A start that leaves stale files resets the review.
 */
async function restartOutdatedReview(pullRequest: Readonly<ReviewQueuePr>) {
    const restartKey = `${pullRequest.url}@${pullRequest.headSha}`;
    /** Settings are read first so the head is checked and claimed with no await between. */
    const isDisabled = await isAutoManualReviewDisabled();
    if (
        !pullRequest.headSha ||
        isDisabled ||
        autoStartState.restartedHeads.has(restartKey) ||
        isReviewRunning(pullRequest.url)
    ) {
        return;
    }
    autoStartState.restartedHeads.add(restartKey);
    const folder = await findOutdatedReviewFolder(pullRequest).catch(() => undefined);
    if (!folder) {
        autoStartState.restartedHeads.delete(restartKey);
        return;
    }
    try {
        await runManualReview({
            owner: pullRequest.owner,
            repoName: pullRequest.repoName,
            number: pullRequest.number,
            folder,
            action: ManualReviewAction.Start,
        });
        log.info(
            `Restarted the outdated manual review of ${pullRequest.url} on head ${pullRequest.headSha.slice(0, 7)}.`,
        );
    } catch (error) {
        log.warning(
            `Failed to restart the outdated manual review of ${pullRequest.url}: ${extractErrorMessage(error)}`,
        );
    }
}

/** Whether a failed post is past its retry gap and has retries left. */
export function canRetryFailedPost(
    previousRetry: Readonly<{count: number; sentAt: number}> | undefined,
) {
    return (
        !previousRetry ||
        (previousRetry.count < maxFailedRetries &&
            Date.now() - previousRetry.sentAt > retryGap.milliseconds)
    );
}

/** Posts a verdict whose post failed again. */
async function retryFailedPost(pullRequest: Readonly<ReviewQueuePr>) {
    try {
        if (isReviewRunning(pullRequest.url) || (await isAutoManualReviewDisabled())) {
            return;
        }
        const review = await readManualReviewEntry(pullRequest);
        if (
            review?.status !== ManualReviewStatus.PostFailed ||
            review.isPending ||
            review.prNumber !== pullRequest.number ||
            !review.failedVerdict ||
            !review.folder
        ) {
            return;
        }
        /** Checked and claimed with no await between, since both lists can list the PR. */
        const previousRetry = autoStartState.failedPostRetries[pullRequest.url];
        if (!canRetryFailedPost(previousRetry)) {
            return;
        }
        autoStartState.failedPostRetries = {
            ...autoStartState.failedPostRetries,
            [pullRequest.url]: {
                count: (previousRetry?.count ?? 0) + 1,
                sentAt: Date.now(),
            },
        };
        await submitManualReview({
            owner: pullRequest.owner,
            repoName: pullRequest.repoName,
            number: pullRequest.number,
            folder: review.folder,
            verdict: review.failedVerdict,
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
}: Readonly<{
    pullRequest: Readonly<ReviewQueuePr>;
    isReRequested: boolean;
}>) {
    try {
        if (isReviewRunning(pullRequest.url) || (await isAutoManualReviewDisabled())) {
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
        /** A start that failed leaves the review aborted, or records none. */
        const isRetry =
            !isRestart &&
            isRetryableStart(pullRequest.url) &&
            (!review || (!review.isPending && review.status === ManualReviewStatus.Aborted));
        /** Either queue can claim this PR while the other is reading its review. */
        if (
            (review && !isRestart && !isRetry) ||
            (isRetry &&
                (autoStartState.failedStartRetries[pullRequest.url] || 0) >= maxFailedRetries) ||
            !canLaunchReview(autoStartState.launches.get(pullRequest.url), verdictAt)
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
            await runManualReview({
                owner: pullRequest.owner,
                repoName: pullRequest.repoName,
                number: pullRequest.number,
                folder,
                action: ManualReviewAction.Start,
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
    } catch (error) {
        log.warning(
            `Failed to auto-start a manual review of ${pullRequest.url}: ${extractErrorMessage(error)}`,
        );
    }
}

/** Reviews the Build folder's PR in a copy made from the folder. */
async function autoStartBuildReview({
    folder,
    branchName,
    prUrl,
}: Readonly<{
    folder: string;
    branchName: string;
    prUrl: string;
}>) {
    try {
        const pullRequest = await fetchFolderPr({
            folder,
        });
        if (
            (await isAutoManualReviewDisabled()) ||
            pullRequest?.url !== prUrl ||
            (await readManualReviewState({
                owner: pullRequest.owner,
                repoName: pullRequest.repoName,
                branchName,
                url: prUrl,
            })) ||
            !(await isReviewTrusted({
                ...pullRequest,
                folder,
            }))
        ) {
            return;
        }
        autoStartState.triedUrls.add(prUrl);
        await runManualReview({
            owner: pullRequest.owner,
            repoName: pullRequest.repoName,
            number: pullRequest.number,
            folder,
            action: ManualReviewAction.Start,
        });
        log.info(`Started a manual review of ${prUrl} from ${folder}.`);
    } catch (error) {
        log.warning(
            `Failed to auto-start a manual review of ${prUrl}: ${extractErrorMessage(error)}`,
        );
    }
}
