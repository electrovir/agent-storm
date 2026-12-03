import {
    PaneStatus,
    pluginCallEndpoint,
    PrStatus,
    type ReviewQueue,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {client} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {DeferredPromise, getObjectTypedValues, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {assertWrapValidShape, parseJsonWithShape} from 'object-shape-tester';
import {reviewApi} from '../review-api.js';
import {
    countPendingReviewPrs,
    createPrQueues,
    getReviewablePrs,
    getShownPrQueues,
    PrQueueKind,
    type PrQueues,
} from './pr-queues.js';
import {ReviewVerdict, type PrReviews} from './pr-reviews.js';

function createPr(overrides: Partial<ReviewQueuePr>): ReviewQueuePr {
    return {
        owner: 'acme',
        repoName: 'widgets',
        number: 1,
        title: 'A change',
        titleHtml: 'A change',
        url: 'https://example.com/acme/widgets/pull/1',
        bodyHtml: '',
        branchName: 'feature',
        baseBranchName: 'dev',
        headSha: 'abc123',
        isDraft: false,
        chainDepth: 0,
        prStatus: PrStatus.None,
        isViewerAuthor: false,
        isAwaitingViewerReview: true,
        hasViewerReviewed: false,
        threadStatus: PaneStatus.None,
        author: 'someone',
        authorAvatarUrl: '',
        isAuthorTrusted: true,
        assignees: [],
        ...overrides,
    };
}

function createQueue(overrides: Partial<ReviewQueue>): ReviewQueue {
    return {
        pullRequests: [],
        reviewedPullRequests: undefined,
        updatedAt: 0,
        isUpdating: false,
        error: '',
        ...overrides,
    };
}

function createQueueValues({
    review,
    local,
}: Readonly<{
    review: ReviewQueue | undefined;
    local: ReviewQueue | undefined;
}>): PrQueues {
    return {
        [PrQueueKind.Review]: {
            queue: review,
            cachedQueue: undefined,
            loadError: undefined,
        },
        [PrQueueKind.Local]: {
            queue: local,
            cachedQueue: undefined,
            loadError: undefined,
        },
    };
}

describe(getShownPrQueues.name, () => {
    it('moves a verdict-sent Reviewer PR to the reviewed list and overlays the status', () => {
        const sentPr = createPr({
            number: 1,
            url: 'https://example.com/acme/widgets/pull/1',
        });
        const waitingPr = createPr({
            number: 2,
            url: 'https://example.com/acme/widgets/pull/2',
        });
        const alreadyReviewedPr = createPr({
            number: 3,
            url: 'https://example.com/acme/widgets/pull/3',
        });
        const localPr = createPr({
            number: 4,
            url: 'https://example.com/acme/widgets/pull/4',
        });
        const prReviews: PrReviews = {
            reviewPrs: {},
            verdicts: {
                [sentPr.url]: {
                    verdict: ReviewVerdict.Approve,
                    prStatus: PrStatus.Approved,
                    requestedAt: Date.now(),
                },
                [localPr.url]: {
                    verdict: ReviewVerdict.RequestChanges,
                    prStatus: PrStatus.ChangesRequested,
                    requestedAt: Date.now(),
                },
            },
        };

        const inputs = {
            prQueues: createQueueValues({
                review: createQueue({
                    pullRequests: [
                        sentPr,
                        waitingPr,
                    ],
                    reviewedPullRequests: [alreadyReviewedPr],
                }),
                local: createQueue({
                    pullRequests: [localPr],
                }),
            }),
            prReviews,
        };
        const shown = getShownPrQueues(inputs);

        assert.deepEquals(
            {
                pendingCount: countPendingReviewPrs(inputs),
                waiting: shown[PrQueueKind.Review].queue?.pullRequests.map((pr) => pr.number),
                reviewed: shown[PrQueueKind.Review].queue?.reviewedPullRequests?.map((pr) => {
                    return pr.number;
                }),
                local: shown[PrQueueKind.Local].queue?.pullRequests.map((pr) => {
                    return {
                        number: pr.number,
                        prStatus: pr.prStatus,
                    };
                }),
                localReviewed: shown[PrQueueKind.Local].queue?.reviewedPullRequests,
            },
            {
                pendingCount: 1,
                waiting: [2],
                reviewed: [
                    1,
                    3,
                ],
                local: [
                    {
                        number: 4,
                        prStatus: PrStatus.ChangesRequested,
                    },
                ],
                localReviewed: undefined,
            },
        );
    });
});

describe(getReviewablePrs.name, () => {
    it('includes reviewed and viewer-authored PRs', () => {
        assert.deepEquals(
            getReviewablePrs(
                createQueueValues({
                    review: createQueue({
                        pullRequests: [
                            createPr({
                                number: 1,
                            }),
                        ],
                        reviewedPullRequests: [
                            createPr({
                                number: 4,
                            }),
                        ],
                    }),
                    local: createQueue({
                        pullRequests: [
                            createPr({
                                number: 2,
                                isViewerAuthor: true,
                            }),
                            createPr({
                                number: 3,
                            }),
                        ],
                    }),
                }),
            )?.map((pr) => pr.number),
            [
                1,
                4,
                2,
                3,
            ],
        );
    });
    it('is undefined until the Review queue answers', () => {
        assert.isUndefined(
            getReviewablePrs(
                createQueueValues({
                    review: undefined,
                    local: createQueue({}),
                }),
            ),
        );
    });
});

describe(createPrQueues.name, () => {
    it('keeps the refreshed queue when an earlier poll answers late', async () => {
        const pollStarted = new DeferredPromise<undefined>();
        const pollResponse = new DeferredPromise<Response>();
        const refreshedQueue = createQueue({
            pullRequests: [
                createPr({
                    number: 2,
                }),
            ],
            reviewedPullRequests: [],
        });
        const originalFetch = client.fetchOverride;
        const savedCaches = getObjectTypedValues(PrQueueKind).map((kind) => {
            const key = `agent-storm:review:${kind}-queue-cache`;
            return {
                key,
                value: localStorage.getItem(key),
            };
        });
        client.fetchOverride = (_url, {body}) => {
            assert.isString(body);
            const {call, request} = parseJsonWithShape(
                body,
                pluginCallEndpoint.requests[HttpMethod.Post].requestData,
            );
            if (call === 'readLocalQueue') {
                return Response.json({
                    response: createQueue({}),
                });
            }
            assert.strictEquals(call, 'readReviewQueue');
            if (
                assertWrapValidShape(request, reviewApi.calls.readReviewQueue.requestShape)
                    .forceRefresh
            ) {
                return Response.json({
                    response: refreshedQueue,
                });
            }
            pollStarted.resolve(undefined);
            return pollResponse.promise;
        };
        const prQueues = createPrQueues();
        const stopPolling = prQueues.startPolling();
        try {
            await pollStarted.promise;
            await prQueues.forceRefresh(PrQueueKind.Review);
            pollResponse.resolve(
                Response.json({
                    response: createQueue({}),
                }),
            );
            await wait({
                milliseconds: 1,
            });
            assert.deepEquals(prQueues.value[PrQueueKind.Review], {
                queue: refreshedQueue,
                cachedQueue: refreshedQueue,
                loadError: undefined,
            });
        } finally {
            stopPolling();
            client.fetchOverride = originalFetch;
            savedCaches.forEach(({key, value}) => {
                if (value == undefined) {
                    localStorage.removeItem(key);
                } else {
                    localStorage.setItem(key, value);
                }
            });
        }
    });
});
