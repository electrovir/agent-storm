import {
    ManualReviewVerdict,
    PaneStatus,
    PrStatus,
    type ReviewQueue,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {
    countPendingReviewPrs,
    getReviewablePrsByRouteKey,
    getShownPrQueues,
    listQueueRepos,
    PrQueueKind,
    pullRequestRouteKey,
    type PrQueues,
} from './pr-queues.js';
import {toRepoKey, type PrReviews} from './pr-reviews.js';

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

describe(countPendingReviewPrs.name, () => {
    it('checks the current queue, verdicts, and time on later draws', () => {
        const reviewedPr = createPr({});
        const firstQueue = createQueueValues({
            review: createQueue({
                pullRequests: [
                    reviewedPr,
                ],
            }),
            local: undefined,
        });
        const nextQueue = createQueueValues({
            review: createQueue({
                pullRequests: [
                    createPr({
                        number: 2,
                        url: 'https://example.com/acme/widgets/pull/2',
                    }),
                ],
            }),
            local: undefined,
        });
        const originalNow = Date.now;
        const requestedAt = Date.now();
        const noVerdicts: PrReviews = {
            reviewPrs: {},
            verdicts: {},
        };
        const withVerdict: PrReviews = {
            ...noVerdicts,
            verdicts: {
                [reviewedPr.url]: {
                    verdict: ManualReviewVerdict.Approve,
                    prStatus: PrStatus.Approved,
                    requestedAt,
                },
            },
        };
        try {
            Date.now = () => requestedAt;
            const firstDraw = countPendingReviewPrs({
                prQueues: firstQueue,
                prReviews: noVerdicts,
                hiddenPullRequests: [],
            });
            const afterVerdict = countPendingReviewPrs({
                prQueues: firstQueue,
                prReviews: withVerdict,
                hiddenPullRequests: [],
            });
            const afterQueueChange = countPendingReviewPrs({
                prQueues: nextQueue,
                prReviews: withVerdict,
                hiddenPullRequests: [],
            });
            Date.now = () => {
                return (
                    requestedAt +
                    convertDuration(
                        {
                            hours: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds
                );
            };
            const afterExpiry = countPendingReviewPrs({
                prQueues: firstQueue,
                prReviews: withVerdict,
                hiddenPullRequests: [],
            });
            assert.deepEquals(
                [
                    firstDraw,
                    afterVerdict,
                    afterQueueChange,
                    afterExpiry,
                ],
                [
                    1,
                    0,
                    1,
                    1,
                ],
            );
        } finally {
            Date.now = originalNow;
        }
    });

    it('leaves hidden PRs out of the count', () => {
        const hiddenPr = createPr({});
        const shownPr = createPr({
            number: 2,
            url: 'https://example.com/acme/widgets/pull/2',
        });
        const inputs = {
            prQueues: createQueueValues({
                review: createQueue({
                    pullRequests: [
                        hiddenPr,
                        shownPr,
                    ],
                }),
                local: undefined,
            }),
            prReviews: {
                reviewPrs: {},
                verdicts: {},
            },
        };
        assert.deepEquals(
            [
                countPendingReviewPrs({
                    ...inputs,
                    hiddenPullRequests: [
                        pullRequestRouteKey(hiddenPr),
                    ],
                }),
                countPendingReviewPrs({
                    ...inputs,
                    hiddenPullRequests: [
                        pullRequestRouteKey(hiddenPr),
                        pullRequestRouteKey(shownPr),
                    ],
                }),
            ],
            [
                1,
                0,
            ],
        );
    });
});

describe(getShownPrQueues.name, () => {
    it('keeps the server queue when a recorded verdict has expired', () => {
        const pr = createPr({});
        const queue = createQueue({
            pullRequests: [pr],
        });
        const shown = getShownPrQueues({
            prQueues: createQueueValues({
                review: queue,
                local: undefined,
            }),
            prReviews: {
                reviewPrs: {},
                verdicts: {
                    [pr.url]: {
                        verdict: ManualReviewVerdict.Approve,
                        prStatus: PrStatus.Approved,
                        requestedAt:
                            Date.now() -
                            convertDuration(
                                {
                                    hours: 1,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds,
                    },
                },
            },
        });
        assert.strictEquals(shown[PrQueueKind.Review].queue, queue);
    });

    it('skips expired verdicts even when a poll supplies new queue rows', () => {
        const reviewedPr = createPr({});
        let unrelatedUrlReads = 0;
        const waitingPr = new Proxy(
            createPr({
                number: 2,
                url: 'https://example.com/acme/widgets/pull/2',
            }),
            {
                get(target, key, receiver) {
                    if (key === 'url') {
                        unrelatedUrlReads++;
                    }
                    return Reflect.get(target, key, receiver);
                },
            },
        );
        const queue = createQueue({
            pullRequests: [
                reviewedPr,
                waitingPr,
            ],
        });
        const originalNow = Date.now;
        const requestedAt = Date.now();
        let now = requestedAt;
        const inputs = {
            prQueues: createQueueValues({
                review: queue,
                local: queue,
            }),
            prReviews: {
                reviewPrs: {},
                verdicts: {
                    [reviewedPr.url]: {
                        verdict: ManualReviewVerdict.Approve,
                        prStatus: PrStatus.Approved,
                        requestedAt,
                    },
                },
            } satisfies PrReviews,
        };
        try {
            Date.now = () => now;
            getShownPrQueues(inputs);
            unrelatedUrlReads = 0;
            const withVerdict = getShownPrQueues(inputs);
            assert.strictEquals(
                withVerdict[PrQueueKind.Local].queue?.pullRequests[0]?.prStatus,
                PrStatus.Approved,
            );
            assert.strictEquals(unrelatedUrlReads, 0);

            now =
                requestedAt +
                convertDuration(
                    {
                        minutes: 2,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds;
            unrelatedUrlReads = 0;
            const refreshedLocal = createQueue({
                pullRequests: [
                    ...queue.pullRequests,
                ],
            });
            const refreshedQueues = createQueueValues({
                review: queue,
                local: refreshedLocal,
            });
            const afterLocalExpiry = getShownPrQueues({
                ...inputs,
                prQueues: refreshedQueues,
            });
            assert.strictEquals(afterLocalExpiry[PrQueueKind.Local].queue, refreshedLocal);
            assert.strictEquals(
                afterLocalExpiry[PrQueueKind.Review].queue?.reviewedPullRequests?.[0],
                reviewedPr,
            );
            assert.strictEquals(unrelatedUrlReads, 0);

            now =
                requestedAt +
                convertDuration(
                    {
                        minutes: 15,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds;
            unrelatedUrlReads = 0;
            const refreshedReview = createQueue({
                pullRequests: [
                    ...queue.pullRequests,
                ],
            });
            const afterReviewExpiry = {
                ...inputs,
                prQueues: createQueueValues({
                    review: refreshedReview,
                    local: refreshedLocal,
                }),
            };
            assert.strictEquals(
                getShownPrQueues(afterReviewExpiry)[PrQueueKind.Review].queue,
                refreshedReview,
            );
            assert.strictEquals(
                countPendingReviewPrs({
                    ...afterReviewExpiry,
                    hiddenPullRequests: [],
                }),
                2,
            );
            assert.strictEquals(unrelatedUrlReads, 0);

            now = requestedAt;
            assert.strictEquals(
                getShownPrQueues(afterReviewExpiry)[PrQueueKind.Local].queue?.pullRequests[0]
                    ?.prStatus,
                PrStatus.Approved,
            );
        } finally {
            Date.now = originalNow;
        }
    });

    it('checks every verdict in a draw against the same time', () => {
        const first = createPr({});
        const second = createPr({
            number: 2,
            url: 'https://example.com/acme/widgets/pull/2',
        });
        const requestedAt = Date.now();
        const expiresAt =
            requestedAt +
            convertDuration(
                {
                    minutes: 15,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds;
        const verdict = {
            verdict: ManualReviewVerdict.Approve,
            prStatus: PrStatus.Approved,
            requestedAt,
        } satisfies NonNullable<PrReviews['verdicts'][string]>;
        const inputs = {
            prQueues: createQueueValues({
                review: createQueue({
                    pullRequests: [
                        first,
                        second,
                    ],
                }),
                local: undefined,
            }),
            prReviews: {
                reviewPrs: {},
                verdicts: {
                    [first.url]: verdict,
                    [second.url]: verdict,
                },
            } satisfies PrReviews,
            hiddenPullRequests: [],
        };
        const originalNow = Date.now;
        let now = expiresAt - 1;
        try {
            Date.now = () => now++;
            assert.deepEquals(
                getShownPrQueues(inputs)[PrQueueKind.Review].queue?.reviewedPullRequests,
                [
                    first,
                    second,
                ],
            );

            now = expiresAt - 1;
            const pendingBeforeExpiry = countPendingReviewPrs(inputs);
            const pendingAfterExpiry = countPendingReviewPrs(inputs);
            assert.deepEquals(
                [
                    pendingBeforeExpiry,
                    pendingAfterExpiry,
                ],
                [
                    0,
                    2,
                ],
            );
        } finally {
            Date.now = originalNow;
        }
    });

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
                    verdict: ManualReviewVerdict.Approve,
                    prStatus: PrStatus.Approved,
                    requestedAt: Date.now(),
                },
                [localPr.url]: {
                    verdict: ManualReviewVerdict.RequestChanges,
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
        const beforeReviewVerdict = getShownPrQueues({
            ...inputs,
            prReviews: {
                ...prReviews,
                verdicts: {
                    [localPr.url]: prReviews.verdicts[localPr.url],
                },
            },
        });
        assert.strictEquals(
            beforeReviewVerdict[PrQueueKind.Review].queue,
            inputs.prQueues[PrQueueKind.Review].queue,
        );

        const shown = getShownPrQueues(inputs);

        assert.deepEquals(
            {
                pendingCount: countPendingReviewPrs({
                    ...inputs,
                    hiddenPullRequests: [],
                }),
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
        assert.strictEquals(shown[PrQueueKind.Review].queue?.pullRequests[0], waitingPr);
    });
});

describe(getReviewablePrsByRouteKey.name, () => {
    it('includes reviewed and viewer-authored PRs', () => {
        const reviewablePrs = getReviewablePrsByRouteKey(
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
        );
        assert.isDefined(reviewablePrs);
        assert.deepEquals(
            Array.from(reviewablePrs.values(), (pr) => pr.number),
            [
                1,
                4,
                2,
                3,
            ],
        );
    });
    it('refreshes selection after changes to either queue', () => {
        const waitingPr = createPr({
            number: 1,
        });
        const localCopy = createPr({
            number: 1,
            title: 'Local copy',
        });
        const localPr = createPr({
            number: 2,
        });
        const initial = createQueueValues({
            review: createQueue({
                pullRequests: [
                    waitingPr,
                ],
            }),
            local: undefined,
        });
        const withLocal = {
            ...initial,
            [PrQueueKind.Local]: {
                ...initial[PrQueueKind.Local],
                queue: createQueue({
                    pullRequests: [
                        localCopy,
                        localPr,
                    ],
                }),
            },
        };
        const withEmptyReview = {
            ...withLocal,
            [PrQueueKind.Review]: {
                ...withLocal[PrQueueKind.Review],
                queue: createQueue({}),
            },
        };
        const initialIndex = getReviewablePrsByRouteKey(initial);
        const withLocalIndex = getReviewablePrsByRouteKey(withLocal);
        const withEmptyReviewIndex = getReviewablePrsByRouteKey(withEmptyReview);

        assert.strictEquals(getReviewablePrsByRouteKey(initial), initialIndex);
        assert.deepEquals(
            {
                beforeLocal: initialIndex?.get('acme/widgets/2'),
                fromLocal: withLocalIndex?.get('acme/widgets/2'),
                beforeReviewRemoval: withLocalIndex?.get('acme/widgets/1'),
                afterReviewRemoval: withEmptyReviewIndex?.get('acme/widgets/1'),
            },
            {
                beforeLocal: undefined,
                fromLocal: localPr,
                beforeReviewRemoval: waitingPr,
                afterReviewRemoval: localCopy,
            },
        );
        assert.strictEquals(
            getReviewablePrsByRouteKey({
                ...withLocal,
                [PrQueueKind.Local]: {
                    ...withLocal[PrQueueKind.Local],
                    loadError: 'The request failed.',
                },
            }),
            withLocalIndex,
        );
    });

    it('is undefined until the Review queue answers', () => {
        assert.isUndefined(
            getReviewablePrsByRouteKey(
                createQueueValues({
                    review: undefined,
                    local: createQueue({}),
                }),
            ),
        );
    });
});

describe(listQueueRepos.name, () => {
    it('lists each repo once across live and cached queues, in order', () => {
        assert.deepEquals(
            listQueueRepos({
                [PrQueueKind.Review]: {
                    queue: createQueue({
                        pullRequests: [
                            createPr({
                                repoName: 'workflows',
                            }),
                        ],
                        reviewedPullRequests: [
                            createPr({}),
                        ],
                    }),
                    cachedQueue: createQueue({
                        pullRequests: [
                            createPr({
                                repoName: 'stale',
                            }),
                        ],
                    }),
                    loadError: undefined,
                },
                [PrQueueKind.Local]: {
                    queue: undefined,
                    cachedQueue: createQueue({
                        pullRequests: [
                            createPr({
                                owner: 'fixtures',
                            }),
                            createPr({
                                number: 2,
                            }),
                        ],
                    }),
                    loadError: undefined,
                },
            }).map(toRepoKey),
            [
                'acme/widgets',
                'acme/workflows',
                'fixtures/widgets',
            ],
        );
    });
});
