import {type ReviewQueuePr} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {getReviewablePrsByRouteKey, type PrQueues} from './pr-queues.js';

type PullRequestRef = SelectFrom<ReviewQueuePr, {owner: true; repoName: true; number: true}>;

/** The Review activity's segments that select `pullRequest`. */
export function subPathsForPullRequest(pullRequest: Readonly<PullRequestRef>) {
    return [
        pullRequest.owner,
        pullRequest.repoName,
        String(pullRequest.number),
    ];
}

/**
 * The pull request the Review activity's segments select and the PRs that can be selected, keyed by
 * `pullRequestRouteKey`. Both are undefined until the Review queue loads.
 */
export function resolveReviewRoute({
    subPaths,
    prQueues,
}: Readonly<{
    subPaths: ReadonlyArray<string>;
    prQueues: Readonly<PrQueues>;
}>) {
    const reviewablePrs = getReviewablePrsByRouteKey(prQueues);
    const routedPullRequest = check.isLengthExactly(subPaths, 3) ? subPaths.join('/') : undefined;
    return {
        /**
         * A PR that has left the review queue can't be selected, even from its URL. The cached
         * queue isn't enough to allow one: opening a PR that has since left would respawn its AI
         * pane.
         */
        activePullRequest:
            routedPullRequest && reviewablePrs?.has(routedPullRequest)
                ? routedPullRequest
                : undefined,
        reviewablePrs,
    };
}
