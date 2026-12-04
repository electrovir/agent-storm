import {reviewQueuePrShape, reviewQueueResponseShape} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {PrQueueKind} from './pr-queues.js';
import {resolveReviewRoute, subPathsForPullRequest} from './review-route.js';

const pullRequest = {
    ...reviewQueuePrShape.default,
    owner: 'acme',
    repoName: 'widgets',
    number: 7,
};

const unloadedQueue = {
    queue: undefined,
    cachedQueue: undefined,
    loadError: undefined,
};
const unloadedQueues = {
    [PrQueueKind.Review]: unloadedQueue,
    [PrQueueKind.Local]: unloadedQueue,
};
const loadedQueues = {
    ...unloadedQueues,
    [PrQueueKind.Review]: {
        ...unloadedQueue,
        queue: {
            ...reviewQueueResponseShape.default,
            pullRequests: [
                pullRequest,
            ],
        },
    },
};

describe(resolveReviewRoute.name, () => {
    it('only selects a pull request that is still reviewable', () => {
        assert.deepEquals(
            [
                resolveReviewRoute({
                    subPaths: subPathsForPullRequest(pullRequest),
                    prQueues: loadedQueues,
                }),
                resolveReviewRoute({
                    subPaths: subPathsForPullRequest({
                        ...pullRequest,
                        number: 8,
                    }),
                    prQueues: loadedQueues,
                }),
                resolveReviewRoute({
                    subPaths: subPathsForPullRequest(pullRequest),
                    prQueues: unloadedQueues,
                }),
            ].map(({activePullRequest}) => activePullRequest),
            [
                'acme/widgets/7',
                undefined,
                undefined,
            ],
        );
    });
});
