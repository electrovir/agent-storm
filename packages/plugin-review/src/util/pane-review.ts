import {
    aiChatPaneId,
    diffPaneId,
    ManualReviewStatus,
    ReviewTrustKind,
    threadTabNames,
    type ManualReviewState,
    type ReviewQueuePr,
    type ThreadOrigin,
} from '@agent-storm/common';
import {
    addTab,
    type FolderDataObservable,
    type FolderSessionsObservable,
    type UiLayoutObservable,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    mapObjectValues,
    pickObjectKeys,
    wait,
    type SelectFrom,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {type ManualReviewAction, type ManualReviewTarget} from '../review-api.js';
import {createPollResponseOrder} from './poll-response-order.js';
import {reviewPrKey, type PrReviewsObservable, type ReviewVerdict} from './pr-reviews.js';
import {reviewClient} from './review-client.js';

/** A verdict can only be posted while the review hasn't posted yet. */
export const canPostVerdictByStatus: Readonly<Record<ManualReviewStatus, boolean>> = {
    [ManualReviewStatus.Started]: true,
    [ManualReviewStatus.Approved]: false,
    [ManualReviewStatus.RequestedChanges]: false,
    [ManualReviewStatus.Commented]: false,
    [ManualReviewStatus.PostFailed]: true,
    [ManualReviewStatus.Aborted]: false,
};

/** The parts of a PR the Review pane reads, which a Build folder's own PR also has. */
export type ReviewPanePr = SelectFrom<
    ReviewQueuePr,
    {
        owner: true;
        repoName: true;
        number: true;
        title: true;
        titleHtml: true;
        url: true;
        bodyHtml: true;
        branchName: true;
        baseBranchName: true;
        author: true;
        authorAvatarUrl: true;
    }
>;

type PaneReviewState = {
    /** The PR the review UI acts on: a review folder's PR, or a Build folder's `buildPr`. */
    pullRequest: ReviewPanePr | undefined;
    /**
     * The PR on a Build folder's branch, which its Review tab and the Diff tab's verdict buttons
     * act on. Only looked up once one of those tabs first shows in this folder, then again whenever
     * the folder list's PR for the branch changes, such as a new PR replacing a closed one.
     */
    buildPr: ReviewPanePr | undefined;
    buildPrError: string | undefined;
    isBuildPrMissing: boolean;
    /** The `prUrl` input as of the last `buildPr` lookup, or `undefined` before the first. */
    buildPrLookup:
        | {
              prUrl: string | undefined;
              /** Keeps lookups of the same URL distinct under the observable's deep equality check. */
              requestNumber: number;
          }
        | undefined;
    /** Whether the Review pane was showing in the active folder as of the last sync. */
    wasReviewPaneOpen: boolean;
    /**
     * The PR whose manual review and review copy are polled. A Build folder's comes from the folder
     * list's PR until `buildPr` loads, so its manual review shows without waiting on GitHub.
     */
    reviewTarget: ManualReviewTarget | undefined;
    /** Where the manual review stands. Only polled while active. */
    review: ManualReviewState | undefined;
    /** Files `review`'s diff shows that the PR doesn't change, so Reset would fix it. */
    staleReviewFiles: ReadonlyArray<string>;
    reviewPollHandle: ReturnType<typeof setInterval> | undefined;
    /**
     * The review's `lastUpdatedAt` (0 for none) when a manual review was started or reset from
     * here. Once the review records a finished start newer than that, the Diff tab opens.
     */
    diffJumpAfter: number | undefined;
    /**
     * The review's `lastUpdatedAt` when Approve or Request Changes was clicked, in either the Diff
     * tab or the Review pane. Both stay disabled until the review records something newer.
     */
    verdictSentAt: number | undefined;
    /**
     * The manual review copy of a Build folder's branch. Polled while Diff is displayed in the
     * active folder.
     */
    reviewCopyFolder: string | undefined;
    reviewCopyPollHandle: ReturnType<typeof setInterval> | undefined;
    /** Looks for the folder's review and watch mode threads while the group is active. */
    threadPollHandle: ReturnType<typeof setInterval> | undefined;
    /** A start, reset, or abort clicked here is still running. */
    isActionRunning: boolean;
    /** The server is running an action on the review, whether or not it was clicked here. */
    isReviewRunning: boolean;
    /**
     * A start, reset, or abort clicked while `pullRequest`'s source or author wasn't trusted. The
     * trust dialog shows while this is set.
     */
    actionAwaitingTrust: ManualReviewAction | undefined;
    /** Keeps the Diff tab on the manual review while its copy is still being made. */
    isManualReviewStarting: boolean;
    /** Whether `pullRequest` is a review folder's PR rather than a Build folder's `buildPr`. */
    isReviewFolder: boolean;
};

/** Whether every review button is disabled because an action or verdict is still running. */
export function isReviewBusy({
    review,
    verdictSentAt,
    isActionRunning,
    isReviewRunning,
}: Readonly<
    SelectFrom<
        PaneReviewState,
        {review: true; verdictSentAt: true; isActionRunning: true; isReviewRunning: true}
    >
>) {
    return (
        isActionRunning ||
        isReviewRunning ||
        !!review?.isPending ||
        (verdictSentAt != undefined && verdictSentAt === review?.lastUpdatedAt)
    );
}

/**
 * Whether Approve and Request Changes can be clicked. A Build folder's review can show before its
 * PR loads, and a verdict needs the PR.
 */
export function canPostVerdict({
    pullRequest,
    ...state
}: Parameters<typeof isReviewBusy>[0] &
    Readonly<SelectFrom<PaneReviewState, {pullRequest: true}>>) {
    return (
        !!pullRequest &&
        !!state.review &&
        canPostVerdictByStatus[state.review.status] &&
        !isReviewBusy(state)
    );
}

/** What `saveReviewTrust` needs to trust a PR's repo, its owner, or its author. */
export function createReviewTrustRequest({
    kind,
    owner,
    repoName,
    author,
}: Readonly<{
    kind: ReviewTrustKind;
    owner: string;
    repoName: string;
    author: string;
}>) {
    const names: Readonly<Record<ReviewTrustKind, string>> = {
        [ReviewTrustKind.Repo]: `${owner}/${repoName}`,
        [ReviewTrustKind.Owner]: owner,
        [ReviewTrustKind.Author]: author,
    };
    return {
        kind,
        name: names[kind],
    };
}

export type PaneReviewObservable = ReturnType<typeof createPaneReview>;

/**
 * A pane group's PR and the manual review on it: looks up a Build folder's PR, polls the review and
 * the folder's review copy while the group is active, runs the review's actions, and acts on review
 * updates.
 */
export function createPaneReview({
    folder,
    layoutKey,
    uiLayout,
    folderSessions,
    prReviews,
    folderData,
    selectNextReviewPr,
}: Readonly<{
    folder: string;
    /** Keys the pane group's tabs in `uiLayout`. */
    layoutKey: string;
    /** Fetched again once a verdict's status is held, so the rings show it at once. */
    folderData: SelectFrom<FolderDataObservable, {refresh: true}>;
    /** Holds the tab layout, to show tabs. */
    uiLayout: UiLayoutObservable;
    /** Shows this review's errors. */
    folderSessions: FolderSessionsObservable;
    prReviews: PrReviewsObservable;
    /** Moves the Review tab on from a review folder's PR once its verdict is requested. */
    selectNextReviewPr: (pullRequest: Readonly<ReviewPanePr>) => void;
}>) {
    const observable = new Observable<PaneReviewState>({
        defaultValue: {
            pullRequest: undefined,
            buildPr: undefined,
            buildPrError: undefined,
            isBuildPrMissing: false,
            buildPrLookup: undefined,
            wasReviewPaneOpen: false,
            reviewTarget: undefined,
            review: undefined,
            staleReviewFiles: [],
            reviewPollHandle: undefined,
            diffJumpAfter: undefined,
            verdictSentAt: undefined,
            reviewCopyFolder: undefined,
            reviewCopyPollHandle: undefined,
            threadPollHandle: undefined,
            isActionRunning: false,
            isReviewRunning: false,
            actionAwaitingTrust: undefined,
            isManualReviewStarting: false,
            isReviewFolder: false,
        },
    });
    const destroyObservable = observable.destroy.bind(observable);
    const reviewPollOrder = createPollResponseOrder();
    const reviewCopyPollOrder = createPollResponseOrder();
    const threadPollOrder = createPollResponseOrder();
    const verdictResponseOrder = createPollResponseOrder();
    /** A thread tab the user closes stays closed until the page reloads. */
    const addedThreadTabIds = new Set<string>();

    function update(partial: Partial<PaneReviewState>) {
        observable.setValue({
            ...observable.value,
            ...partial,
        });
    }

    async function loadBuildPr({
        prUrl,
        forceRefresh,
    }: Readonly<{
        prUrl: string | undefined;
        forceRefresh: boolean;
    }>) {
        const lookup = {
            prUrl,
            requestNumber: (observable.value.buildPrLookup?.requestNumber ?? 0) + 1,
        };
        update({
            buildPrLookup: lookup,
            buildPr:
                prUrl && observable.value.buildPr?.url !== prUrl
                    ? undefined
                    : observable.value.buildPr,
            isBuildPrMissing: false,
        });
        try {
            const pr = (
                await reviewClient.call('readFolderPr', {
                    folder,
                    forceRefresh,
                })
            ).pr;
            if (observable.value.buildPrLookup !== lookup) {
                return;
            } else if (!forceRefresh && prUrl && pr?.url !== prUrl) {
                /** The folder list has already found a different PR, so the cached answer is stale. */
                await loadBuildPr({
                    prUrl,
                    forceRefresh: true,
                });
                return;
            }
            update({
                buildPr: pr
                    ? {
                          ...pr,
                          branchName: pr.headRefName,
                          baseBranchName: pr.baseRefName,
                      }
                    : undefined,
                isBuildPrMissing: !pr,
                buildPrError: undefined,
            });
        } catch (error) {
            if (observable.value.buildPrLookup !== lookup) {
                return;
            }
            update({
                buildPrError: extractErrorMessage(error),
            });
            /**
             * Otherwise only a different PR in the folder list looks it up again, so a failure such
             * as a server restart would leave the Diff tab's manual review unreachable for good.
             */
            await wait({
                seconds: 10,
            });
            if (observable.value.buildPrLookup === lookup) {
                update({
                    buildPrLookup: undefined,
                });
            }
        }
    }

    async function loadReview() {
        const {reviewTarget, reviewPollHandle} = observable.value;
        if (!reviewTarget || !reviewPollHandle) {
            return;
        }
        const requestNumber = reviewPollOrder.startRequest();
        try {
            const {review, isRunning, staleFiles} = await reviewClient.call(
                'readManualReviewState',
                reviewTarget,
            );
            if (
                observable.value.reviewPollHandle === reviewPollHandle &&
                reviewPollOrder.acceptResponse(requestNumber)
            ) {
                update({
                    review: review || undefined,
                    isReviewRunning: isRunning,
                    staleReviewFiles: staleFiles,
                });
            }
        } catch {
            /** The next poll tries again. */
        }
    }

    async function loadReviewCopy() {
        const {reviewTarget, reviewCopyPollHandle} = observable.value;
        if (!reviewTarget || !reviewCopyPollHandle) {
            return;
        }
        const requestNumber = reviewCopyPollOrder.startRequest();
        try {
            const response = await reviewClient.call('findManualReviewCopy', {
                folder,
                number: reviewTarget.number,
            });
            if (
                observable.value.reviewCopyPollHandle === reviewCopyPollHandle &&
                reviewCopyPollOrder.acceptResponse(requestNumber)
            ) {
                update({
                    reviewCopyFolder: response.folder || undefined,
                });
            }
        } catch {
            /** The next poll tries again. */
        }
    }

    /** Adds a tab showing a review or watch mode thread, in the background unless `isShown`. */
    function addThreadTab({
        threadId,
        origin,
        isShown,
    }: Readonly<{
        threadId: string;
        origin: ThreadOrigin;
        isShown: boolean;
    }>) {
        const tabId = `${aiChatPaneId}:${threadId}`;
        addedThreadTabIds.add(tabId);
        uiLayout.updateTabLayout({
            folder: layoutKey,
            update(current) {
                if (!current || (!isShown && current.tabs[tabId])) {
                    return current;
                }
                const added = addTab(current, {
                    tab: {
                        id: tabId,
                        kind: aiChatPaneId,
                        name: threadTabNames[origin],
                        state: {
                            threadId,
                        },
                    },
                });
                return isShown
                    ? added
                    : {
                          ...added,
                          groups: mapObjectValues(added.groups, (groupId, group) => {
                              return {
                                  ...group,
                                  activeTabId:
                                      current.groups[groupId]?.activeTabId || group.activeTabId,
                              };
                          }),
                          activeGroupId: current.activeGroupId,
                      };
            },
        });
    }

    async function loadReviewThreads() {
        const requestNumber = threadPollOrder.startRequest();
        try {
            const {threads} = await reviewClient.call('readReviewThreads', {
                folder,
            });
            if (!threadPollOrder.acceptResponse(requestNumber)) {
                return;
            }
            threads
                .filter((thread) => {
                    return !addedThreadTabIds.has(`${aiChatPaneId}:${thread.threadId}`);
                })
                .forEach((thread) => {
                    addThreadTab({
                        ...thread,
                        isShown: false,
                    });
                });
        } catch {
            /** The next poll tries again. */
        }
    }

    /** The PR's ref and this pane group's folder, which the server finds the PR's review from. */
    function toReviewRequest(pullRequest: Readonly<ReviewPanePr>) {
        return {
            ...pickObjectKeys(pullRequest, [
                'owner',
                'repoName',
                'number',
            ]),
            folder,
        };
    }

    /** Whether the review has recorded a finished change newer than `after`. */
    function hasReviewUpdatedSince(after: number | undefined) {
        const {review} = observable.value;
        return after != undefined && !!review && !review.isPending && review.lastUpdatedAt > after;
    }

    /**
     * Runs `action` on the PR's review, or opens the trust dialog when the PR's source or author
     * isn't trusted yet. Failures are reported.
     */
    async function runManualReview(action: ManualReviewAction) {
        const {pullRequest} = observable.value;
        if (!pullRequest || isReviewBusy(observable.value)) {
            return;
        }
        update({
            isActionRunning: true,
        });
        try {
            const trust = await reviewClient.call('readReviewTrust', toReviewRequest(pullRequest));
            if (trust.isSourceTrusted && trust.isAuthorTrusted) {
                const {isAlreadyRunning} = await reviewClient.call('runManualReview', {
                    ...toReviewRequest(pullRequest),
                    action,
                });
                if (isAlreadyRunning) {
                    /** The click beat the poll that disables the buttons. */
                    update({
                        isReviewRunning: true,
                    });
                }
            } else {
                update({
                    actionAwaitingTrust: action,
                });
            }
        } catch (error) {
            update({
                diffJumpAfter: undefined,
                isManualReviewStarting: false,
            });
            folderSessions.reportError(error);
        } finally {
            update({
                isActionRunning: false,
            });
        }
    }

    return Object.assign(observable, {
        /** Run from each pane group render. */
        sync({
            active,
            prUrl,
            branchName,
            isPrNeeded,
            isReviewPaneOpen,
            isDiffDisplayed,
            reviewPullRequest,
        }: Readonly<{
            active: boolean;
            prUrl: string | undefined;
            /** The folder's checked-out branch. */
            branchName: string | undefined;
            /** Whether a tab that acts on a Build folder's PR is showing. */
            isPrNeeded: boolean;
            /** Whether the Review pane is showing in the active folder. */
            isReviewPaneOpen: boolean;
            isDiffDisplayed: boolean;
            reviewPullRequest: Readonly<ReviewQueuePr> | undefined;
        }>) {
            /**
             * Each lookup runs GitHub's full PR query, which costs far more rate limit than the
             * folder list's per-repo PR check, so the PR is only looked up again once that check
             * finds a different one.
             */
            const isBuildPrOutdated = observable.value.buildPrLookup
                ? observable.value.buildPrLookup.prUrl !== prUrl &&
                  observable.value.buildPr?.url !== prUrl
                : !observable.value.buildPr || (!!prUrl && observable.value.buildPr.url !== prUrl);
            if (!reviewPullRequest && isPrNeeded && active && isBuildPrOutdated) {
                void loadBuildPr({
                    prUrl,
                    forceRefresh: !!observable.value.buildPrLookup,
                });
            }
            if (isReviewPaneOpen !== observable.value.wasReviewPaneOpen) {
                update({
                    wasReviewPaneOpen: isReviewPaneOpen,
                });
                if (isReviewPaneOpen && !reviewPullRequest && observable.value.isBuildPrMissing) {
                    void loadBuildPr({
                        prUrl,
                        forceRefresh: true,
                    });
                }
                const openedPullRequest = reviewPullRequest || observable.value.buildPr;
                if (isReviewPaneOpen && openedPullRequest) {
                    void refreshStaleReviewPr({
                        pullRequest: openedPullRequest,
                        prReviews,
                    });
                }
            }

            const pullRequest: ReviewPanePr | undefined =
                reviewPullRequest || observable.value.buildPr;
            if (pullRequest !== observable.value.pullRequest) {
                update({
                    pullRequest,
                    isReviewFolder: !!reviewPullRequest,
                });
            }
            const reviewTarget = pullRequest
                ? pickObjectKeys(pullRequest, [
                      'owner',
                      'repoName',
                      'branchName',
                      'number',
                      'url',
                  ])
                : parsePrUrlTarget({
                      prUrl,
                      branchName,
                  });
            const hasReviewTargetChanged = reviewTarget?.url !== observable.value.reviewTarget?.url;
            if (
                hasReviewTargetChanged ||
                reviewTarget?.branchName !== observable.value.reviewTarget?.branchName
            ) {
                update({
                    reviewTarget,
                    ...(hasReviewTargetChanged && observable.value.reviewTarget
                        ? {
                              review: undefined,
                              isReviewRunning: false,
                              staleReviewFiles: [],
                              reviewCopyFolder: undefined,
                              verdictSentAt: undefined,
                              diffJumpAfter: undefined,
                              isManualReviewStarting: false,
                          }
                        : {}),
                });
            }
            if (hasReviewUpdatedSince(observable.value.verdictSentAt)) {
                update({
                    verdictSentAt: undefined,
                });
                if (
                    observable.value.review?.status === ManualReviewStatus.PostFailed &&
                    pullRequest
                ) {
                    prReviews.clearVerdict(pullRequest.url);
                }
            }
            if (hasReviewUpdatedSince(observable.value.diffJumpAfter)) {
                update({
                    diffJumpAfter: undefined,
                });
                /** Someone who has moved on to another folder or PR stays where they are. */
                if (active && observable.value.review?.status === ManualReviewStatus.Started) {
                    void Promise.resolve().then(() => {
                        uiLayout.showPaneTab({
                            folder: layoutKey,
                            kind: diffPaneId,
                        });
                    });
                }
            }
            if ((!active || hasReviewTargetChanged) && observable.value.reviewPollHandle) {
                clearInterval(observable.value.reviewPollHandle);
                update({
                    reviewPollHandle: undefined,
                });
            }
            if (reviewTarget && active && !observable.value.reviewPollHandle) {
                update({
                    reviewPollHandle: setInterval(
                        () => {
                            void loadReview();
                        },
                        convertDuration(
                            {
                                seconds: 2,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds,
                    ),
                });
                void loadReview();
            }

            if (!active && observable.value.threadPollHandle) {
                clearInterval(observable.value.threadPollHandle);
                threadPollOrder.discardPendingResponses();
                update({
                    threadPollHandle: undefined,
                });
            }
            if (active && !observable.value.threadPollHandle) {
                void loadReviewThreads();
                update({
                    threadPollHandle: setInterval(
                        () => {
                            void loadReviewThreads();
                        },
                        convertDuration(
                            {
                                seconds: 5,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds,
                    ),
                });
            }

            const shouldPollReviewCopy =
                isDiffDisplayed && !reviewPullRequest && active && !!reviewTarget;
            if (
                (!shouldPollReviewCopy || hasReviewTargetChanged) &&
                observable.value.reviewCopyPollHandle
            ) {
                clearInterval(observable.value.reviewCopyPollHandle);
                update({
                    reviewCopyPollHandle: undefined,
                });
            }
            if (shouldPollReviewCopy && !observable.value.reviewCopyPollHandle) {
                update({
                    reviewCopyPollHandle: setInterval(
                        () => {
                            void loadReviewCopy();
                        },
                        convertDuration(
                            {
                                seconds: 5,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds,
                    ),
                });
                void loadReviewCopy();
            }
        },
        /** What both the Diff tab's and the Review pane's Approve and Request Changes run. */
        async requestVerdict(verdict: ReviewVerdict) {
            const {review, pullRequest, isReviewFolder} = observable.value;
            if (!review || !canPostVerdict(observable.value) || !pullRequest) {
                return;
            }
            /** Before the verdict moves the PR out of the sidebar's list, which loses its place. */
            if (isReviewFolder) {
                selectNextReviewPr(pullRequest);
            }
            verdictResponseOrder.discardPendingResponses();
            const requestNumber = verdictResponseOrder.startRequest();
            update({
                verdictSentAt: review.lastUpdatedAt,
            });
            const isSent = await prReviews.requestVerdict({
                pullRequest,
                verdict,
                refreshFolders: folderData.refresh,
                async sendVerdict() {
                    try {
                        await reviewClient.call('submitManualReview', {
                            ...toReviewRequest(pullRequest),
                            verdict,
                        });
                        return true;
                    } catch (error) {
                        folderSessions.reportError(error);
                        return false;
                    }
                },
            });
            if (!isSent && verdictResponseOrder.acceptResponse(requestNumber)) {
                update({
                    verdictSentAt: undefined,
                });
            }
        },
        setManualReviewStarting(isManualReviewStarting: boolean) {
            update({
                isManualReviewStarting,
            });
        },
        /** Opens the Diff tab once the manual review just started from the Review pane is ready. */
        markManualReviewStarted() {
            update({
                diffJumpAfter: observable.value.review?.lastUpdatedAt ?? 0,
            });
        },
        runManualReview,
        /**
         * Closes the trust dialog. Runs the action it was opened for when the PR's source and
         * author are trusted now.
         */
        async closeTrustPrompt(isTrusted: boolean) {
            const action = observable.value.actionAwaitingTrust;
            if (!action) {
                return;
            }
            update({
                actionAwaitingTrust: undefined,
                ...(isTrusted
                    ? {}
                    : {
                          diffJumpAfter: undefined,
                          isManualReviewStarting: false,
                      }),
            });
            if (isTrusted) {
                await runManualReview(action);
            }
        },
        destroy() {
            clearInterval(observable.value.reviewPollHandle);
            clearInterval(observable.value.reviewCopyPollHandle);
            clearInterval(observable.value.threadPollHandle);
            threadPollOrder.discardPendingResponses();
            verdictResponseOrder.discardPendingResponses();
            destroyObservable();
        },
    });
}

/** The PR a github.com PR URL names, on the folder's branch. */
function parsePrUrlTarget({
    prUrl,
    branchName,
}: Readonly<{
    prUrl: string | undefined;
    branchName: string | undefined;
}>) {
    const match = prUrl?.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/);
    return branchName && match && check.isLengthExactly(match, 4)
        ? {
              owner: match[1],
              repoName: match[2],
              branchName,
              number: Number(match[3]),
              url: match[0],
          }
        : undefined;
}

async function refreshStaleReviewPr({
    pullRequest,
    prReviews,
}: Readonly<{
    pullRequest: Readonly<ReviewPanePr>;
    prReviews: PrReviewsObservable;
}>) {
    const request = {
        owner: pullRequest.owner,
        repoName: pullRequest.repoName,
        branchName: pullRequest.branchName,
        number: pullRequest.number,
    };
    function findLoadedDetails() {
        const loaded = prReviews.value.reviewPrs[reviewPrKey(pullRequest)];
        return loaded?.number === pullRequest.number ? loaded.details : undefined;
    }
    /** A first load answers from the server's cache, which can be just as old. */
    if (!findLoadedDetails()) {
        await prReviews.loadReviewPr({
            ...request,
            forceRefresh: false,
        });
    }
    const fetchedAt = findLoadedDetails()?.fetchedAt;
    if (
        fetchedAt != undefined &&
        Date.now() - fetchedAt >
            convertDuration(
                {
                    minutes: 5,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
    ) {
        await prReviews.loadReviewPr({
            ...request,
            forceRefresh: true,
        });
    }
}
