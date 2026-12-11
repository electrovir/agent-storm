import {defineActivity, noPaneAttentions, PaneAttention} from '@agent-storm/core/frontend';
import {getObjectTypedValues} from '@augment-vir/common';
import {html} from 'element-vir';
import {reviewActivityId} from '../../review-api.js';
import {
    countPendingReviewPrs,
    getReviewablePrsByRouteKey,
    getShownPrQueues,
    PrQueueKind,
} from '../../util/pr-queues.js';
import {reviewMemory} from '../../util/review-memory.js';
import {resolveReviewRoute, subPathsForPullRequest} from '../../util/review-route.js';
import {createReviewState} from '../../util/review-state.js';
import {VirReviewQueueSidebar} from './vir-review-queue-sidebar.element.js';
import {VirReviewStage} from './vir-review-stage.element.js';

const questionPaneAttentions = Object.freeze([
    PaneAttention.Question,
]);

/** Pull requests waiting on the user, each reviewed in its own folder's panes. */
export const reviewActivity = defineActivity({
    id: reviewActivityId,
    label: 'Review',
    isEnabledByDefault: true,
    createState: createReviewState,
    mobileMenuTitle: 'Review requests',
    sidebar: {
        widthSetting: reviewMemory.sidebarWidth,
        render({context, state, route}) {
            return html`
                <${VirReviewQueueSidebar.assign({
                    context,
                    route,
                    activePullRequest: resolveReviewRoute({
                        subPaths: route.subPaths,
                        prQueues: state.prQueues.value,
                    }).activePullRequest,
                    prQueues: state.prQueues,
                    queue: state.queue,
                    retry: state.retry,
                })}></${VirReviewQueueSidebar}>
            `;
        },
    },
    isKeptMounted: true,
    render({context, state, route, isShown}) {
        return html`
            <${VirReviewStage.assign({
                context,
                subPaths: route.subPaths,
                ...resolveReviewRoute({
                    subPaths: route.subPaths,
                    prQueues: state.prQueues.value,
                }),
                isShown,
                retry: state.retry,
            })}></${VirReviewStage}>
        `;
    },
    /** Each pull request's review folder has its own unscoped pane group. */
    findShownPaneAttentions(scope) {
        return scope ? noPaneAttentions : questionPaneAttentions;
    },
    findCount({state}) {
        return countPendingReviewPrs({
            prQueues: state.prQueues.value,
            prReviews: state.prReviews.value,
            hiddenPullRequests: state.hiddenPullRequests.value,
        });
    },
    findRestoredSubPaths({context, state}) {
        const reviewablePrs = getReviewablePrsByRouteKey(state.prQueues.value);
        if (!reviewablePrs?.size) {
            return undefined;
        }
        /**
         * A loop instead of `.map().find()` so it stops at the first remembered key that still
         * matches.
         */
        for (const rememberedKey of context.uiLayout.readRemembered(
            reviewMemory.selectedPullRequest,
        )) {
            const pullRequest = reviewablePrs.get(rememberedKey);
            if (pullRequest) {
                return subPathsForPullRequest(pullRequest);
            }
        }
        return undefined;
    },
    findRedirect({subPaths}) {
        return subPaths.length && subPaths.length !== 3 ? [] : undefined;
    },
    startWithApp({state}) {
        const stopPolling = state.prQueues.startPolling();
        return () => {
            stopPolling();
            state.prReviews.destroy();
        };
    },
    renderInDashboard({context, state, route}) {
        const queues = getShownPrQueues({
            prQueues: state.prQueues.value,
            prReviews: state.prReviews.value,
        });
        return getObjectTypedValues(PrQueueKind)
            .filter((kind) => {
                /** Only a list known to be empty is hidden, not one still loading or failing. */
                const shown = queues[kind];
                return (
                    !shown.queue?.updatedAt ||
                    !!shown.queue.pullRequests.length ||
                    !!shown.queue.error ||
                    !!shown.loadError
                );
            })
            .map((kind) => {
                return html`
                    <${VirReviewQueueSidebar.assign({
                        context,
                        route,
                        activePullRequest: undefined,
                        prQueues: state.prQueues,
                        queue: state.queue,
                        retry: state.retry,
                        fixedQueue: kind,
                    })}></${VirReviewQueueSidebar}>
                `;
            });
    },
});
