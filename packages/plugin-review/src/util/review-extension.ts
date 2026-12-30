import {diffPaneId, reviewPaneId, type ReviewQueuePr} from '@agent-storm/common';
import {
    hasTabOfKind,
    type PaneGroupExtension,
    type PaneGroupExtensionInputs,
    type PaneGroupView,
} from '@agent-storm/core/frontend';
import {type SelectFrom} from '@augment-vir/common';
import {reviewActivityId} from '../review-api.js';
import {findNextListedPullRequest} from '../ui/elements/review-sidebar-display.js';
import {createPaneReview, type PaneReviewObservable} from './pane-review.js';
import {getShownPrQueues, PrQueueKind} from './pr-queues.js';
import {reviewMemory} from './review-memory.js';
import {subPathsForPullRequest} from './review-route.js';
import {findReviewState} from './review-state.js';

/** Set by the Review stage on a pull request's review folder's pane group. */
export type ReviewExtensionInputs = Readonly<{
    pullRequest: Readonly<ReviewQueuePr>;
}>;

/** The pane group's PR and manual review, which the Diff and Review panes both read. */
export const reviewExtension: PaneGroupExtension<ReviewExtensionInputs, PaneReviewObservable> = {
    id: 'review',
    create({folder, layoutKey, context, folderSessions}) {
        const reviewState = findReviewState(context);
        return createPaneReview({
            folder,
            layoutKey,
            uiLayout: context.uiLayout,
            folderSessions,
            prReviews: reviewState.prReviews,
            folderData: context.folderData,
            selectNextReviewPr(pullRequest) {
                const nextPullRequest = findNextListedPullRequest({
                    pullRequest,
                    queues: getShownPrQueues({
                        prQueues: reviewState.prQueues.value,
                        prReviews: reviewState.prReviews.value,
                    }),
                    queueKind:
                        reviewState.queue.value ||
                        reviewMemory.selectedQueue.read() ||
                        PrQueueKind.Review,
                    hiddenPullRequests: context.uiLayout.value.layout?.hiddenPullRequests || [],
                });
                if (nextPullRequest) {
                    context.navigate([
                        reviewActivityId,
                        ...subPathsForPullRequest(nextPullRequest),
                    ]);
                }
            },
        });
    },
    sync({run, inputs, view, displayedTabIds, prUrl, branchName}) {
        const isDiffDisplayed = hasTabOfKind(view.layout, {
            tabIds: displayedTabIds,
            kind: diffPaneId,
        });
        const isReviewDisplayed = hasTabOfKind(view.layout, {
            tabIds: displayedTabIds,
            kind: reviewPaneId,
        });
        run.sync({
            active: view.isActive,
            prUrl,
            branchName,
            isPrNeeded: isDiffDisplayed || isReviewDisplayed,
            isReviewPaneOpen: isReviewDisplayed && view.isActive,
            isDiffDisplayed,
            reviewPullRequest: inputs?.pullRequest,
        });
    },
};

/** Passes `pullRequest` to a pane group, which makes its folder a review folder. */
export function createReviewExtensionInputs(
    pullRequest: Readonly<ReviewQueuePr>,
): PaneGroupExtensionInputs {
    return {
        [reviewExtension.id]: {
            pullRequest,
        } satisfies ReviewExtensionInputs,
    };
}

/** Whether the pane group is a pull request's review folder rather than a Build folder. */
export function isReviewFolder(view: Readonly<SelectFrom<PaneGroupView, {extensionInputs: true}>>) {
    return !!view.extensionInputs[reviewExtension.id];
}
