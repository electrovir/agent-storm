import {defineActivity, PaneAttention, type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {getObjectTypedValues} from '@augment-vir/common';
import {html} from 'element-vir';
import {reviewActivityId} from '../../review-api.js';
import {
    getReviewablePrs,
    getShownPrQueues,
    PrQueueKind,
    pullRequestRouteKey,
    type PrQueues,
} from '../../util/pr-queues.js';
import {reviewMemory} from '../../util/review-memory.js';
import {resolveReviewRoute, subPathsForPullRequest} from '../../util/review-route.js';
import {createReviewState, findReviewState} from '../../util/review-state.js';
import {VirReviewQueueSidebar} from './vir-review-queue-sidebar.element.js';
import {VirReviewStage} from './vir-review-stage.element.js';

function resolveRoute(prQueues: Readonly<PrQueues>, subPaths: ReadonlyArray<string>) {
    return resolveReviewRoute({
        subPaths,
        reviewablePrs: getReviewablePrs(prQueues),
    });
}

function findShownPrQueues({
    context,
    prQueues,
}: Readonly<{
    context: AppContext;
    prQueues: Readonly<PrQueues>;
}>) {
    return getShownPrQueues({
        prQueues,
        prReviews: findReviewState(context).prReviews.value,
    });
}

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
                    activePullRequest: resolveRoute(state.prQueues.value, route.subPaths)
                        .activePullRequest,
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
                ...resolveRoute(state.prQueues.value, route.subPaths),
                isShown,
                retry: state.retry,
            })}></${VirReviewStage}>
        `;
    },
    /** Each pull request's review folder has its own unscoped pane group. */
    findShownPaneAttentions(scope) {
        return scope
            ? []
            : [
                  PaneAttention.Question,
              ];
    },
    findCount({context, state}) {
        return findShownPrQueues({
            context,
            prQueues: state.prQueues.value,
        })[PrQueueKind.Review].queue?.pullRequests.length;
    },
    findRestoredSubPaths({context, state}) {
        const pullRequests = getReviewablePrs(state.prQueues.value);
        const pullRequest = context.uiLayout
            .readRemembered(reviewMemory.selectedPullRequest)
            .map((rememberedKey) => {
                return pullRequests?.find((pr) => pullRequestRouteKey(pr) === rememberedKey);
            })
            .find(check.isDefined);
        return pullRequest ? subPathsForPullRequest(pullRequest) : undefined;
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
        const queues = findShownPrQueues({
            context,
            prQueues: state.prQueues.value,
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
