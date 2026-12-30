import {
    GitHubReviewState,
    PrStatus,
    RawActorType,
    RawAuthorAssociation,
    RawMergeState,
    RawPrState,
    reviewQueuePrShape,
    reviewQueueResponseShape,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    combineReviewerQueues,
    organizeAssigneeQueue,
    organizeReviewQueue,
    recordReviewPr,
    toReviewers,
    toViewerReviewRequests,
    type RawReviewPr,
} from './github-review-queue.js';

const login = 'reviewer';

describe(toReviewers.name, () => {
    function createVerdict(author: string, state: GitHubReviewState) {
        return {
            id: `review-${author}`,
            author,
            authorAvatarUrl: `https://example.com/${author}.png`,
            state,
            body: '',
            bodyHtml: '',
            createdAt: '2026-01-01T00:00:00Z',
            url: '',
        };
    }

    it('shows each reviewer once even when GitHub repeats requests or verdicts', () => {
        const request = {
            reviewer: login,
            reviewerAvatarUrl: 'https://example.com/reviewer.png',
        };
        const verdict = createVerdict('bob', GitHubReviewState.Approved);
        assert.deepEquals(
            toReviewers({
                requests: [
                    request,
                    request,
                ],
                verdicts: [
                    verdict,
                    verdict,
                ],
            }).map(({login}) => login),
            [
                'bob',
                login,
            ],
        );
    });

    it('lets an outstanding request replace an earlier verdict and sorts by login', () => {
        assert.deepEquals(
            toReviewers({
                requests: [
                    {
                        reviewer: 'carol',
                        reviewerAvatarUrl: 'https://example.com/carol.png',
                    },
                ],
                verdicts: [
                    createVerdict('Carol', GitHubReviewState.ChangesRequested),
                    createVerdict('bob', GitHubReviewState.Approved),
                ],
            }).map((reviewer) => {
                return {
                    login: reviewer.login,
                    state: reviewer.state,
                };
            }),
            [
                {
                    login: 'bob',
                    state: GitHubReviewState.Approved,
                },
                {
                    login: 'carol',
                    state: GitHubReviewState.Pending,
                },
            ],
        );
    });
});

function createPr({
    number,
    ...overrides
}: Readonly<Partial<RawReviewPr> & {number: number}>): RawReviewPr {
    return {
        number,
        url: `https://github.com/acme/app/pull/${number}`,
        title: `PR ${number}`,
        titleHTML: `PR ${number}`,
        body: '',
        bodyHTML: '',
        bodyText: '',
        createdAt: '2026-01-01T00:00:00Z',
        isDraft: false,
        state: RawPrState.Open,
        headRefOid: `sha-${number}`,
        reviewDecision: null,
        mergeStateStatus: RawMergeState.Blocked,
        reviewThreads: {
            nodes: [],
        },
        timelineItems: {
            nodes: [],
        },
        viewerLatestReview: null,
        viewerLatestReviewRequest: null,
        reviewRequests: {
            totalCount: 0,
        },
        viewerDidAuthor: false,
        author: {
            __typename: RawActorType.User,
            login: 'author',
            avatarUrl: 'https://example.com/author.png',
        },
        authorAssociation: RawAuthorAssociation.Member,
        assignees: {
            nodes: [],
        },
        latestOpinionatedReviews: {
            nodes: [],
        },
        baseRef: {
            name: 'main',
        },
        headRef: {
            name: `branch-${number}`,
            target: null,
        },
        baseRepository: {
            name: 'app',
            owner: {
                login: 'acme',
            },
        },
        headRepository: {
            name: 'app',
            owner: {
                login: 'acme',
            },
        },
        ...overrides,
    };
}

function listedNumbers(prs: ReadonlyArray<RawReviewPr>) {
    return organizeReviewQueue({
        prs,
        login,
    }).map((pr) => pr.number);
}

describe(organizeReviewQueue.name, () => {
    it('lists the author as the assignee when there are none', () => {
        assert.deepEquals(
            organizeReviewQueue({
                prs: [
                    createPr({
                        number: 1,
                    }),
                ],
                login,
            })[0]?.assignees,
            [
                {
                    login: 'author',
                    avatarUrl: 'https://example.com/author.png',
                },
            ],
        );
    });

    it('leaves out PRs that merged or closed while search still lists them as open', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                }),
                createPr({
                    number: 2,
                    state: RawPrState.Merged,
                }),
                createPr({
                    number: 3,
                    state: RawPrState.Closed,
                }),
            ]),
            [
                1,
            ],
        );
    });

    it('puts primary reviews first and stacked PRs under their parent', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                }),
                createPr({
                    number: 2,
                    baseRef: {
                        name: 'branch-3',
                    },
                }),
                createPr({
                    number: 3,
                    bodyText: `Primary reviewer: @${login}`,
                }),
            ]),
            [
                3,
                2,
                1,
            ],
        );
    });

    it('ranks exact logins and gives the inserted code owner block precedence', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                    body: '<!-- code owners start --><!-- code owners end -->',
                    bodyText: `Code owners: @${login}`,
                }),
                createPr({
                    number: 2,
                    bodyText: `Primary reviewers: @${login}-team`,
                }),
                createPr({
                    number: 3,
                    bodyText: `Code Owners: @other, @${login}`,
                }),
                createPr({
                    number: 4,
                    bodyText: `PRIMARY REVIEWERS: @other, @${login}`,
                }),
                createPr({
                    number: 5,
                    body: `<!-- code owners start -->@${login}<!-- code owners end -->`,
                }),
                createPr({
                    number: 6,
                    bodyText: 'Primary reviewer: @Reviewer',
                }),
            ]),
            [
                4,
                3,
                5,
                1,
                2,
                6,
            ],
        );
    });

    it('nests each stacked PR one level under its parent', () => {
        assert.deepEquals(
            organizeReviewQueue({
                prs: [
                    createPr({
                        number: 1,
                    }),
                    createPr({
                        number: 2,
                        baseRef: {
                            name: 'branch-1',
                        },
                    }),
                    createPr({
                        number: 3,
                        baseRef: {
                            name: 'branch-2',
                        },
                    }),
                ],
                login,
            }).map((pr) => {
                return {
                    number: pr.number,
                    chainDepth: pr.chainDepth,
                };
            }),
            [
                {
                    number: 1,
                    chainDepth: 0,
                },
                {
                    number: 2,
                    chainDepth: 1,
                },
                {
                    number: 3,
                    chainDepth: 2,
                },
            ],
        );
    });

    it('lists each PR once when PRs from the same head branch stack on each other', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                    headRef: {
                        name: 'shared',
                        target: null,
                    },
                }),
                createPr({
                    number: 2,
                    baseRef: {
                        name: 'shared',
                    },
                }),
                createPr({
                    number: 3,
                    headRef: {
                        name: 'shared',
                        target: null,
                    },
                    baseRef: {
                        name: 'branch-2',
                    },
                }),
            ]),
            [
                1,
                2,
                3,
            ],
        );
    });

    it('leaves out PRs whose head branch name is unsafe', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                }),
                createPr({
                    number: 2,
                    headRef: {
                        name: '../../escape',
                        target: null,
                    },
                }),
            ]),
            [
                1,
            ],
        );
    });

    it('groups by owner alphabetically', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                    baseRepository: {
                        name: 'site',
                        owner: {
                            login: 'zeta',
                        },
                    },
                }),
                createPr({
                    number: 2,
                }),
            ]),
            [
                2,
                1,
            ],
        );
    });
});

describe(toViewerReviewRequests.name, () => {
    it('keeps only requests for the viewer and marks every one after the first as a re-request', () => {
        assert.deepEquals(
            toViewerReviewRequests({
                events: [
                    'RR_1',
                    'RR_2',
                    'RR_3',
                ].map((id, index) => {
                    return {
                        id,
                        createdAt: `2026-01-0${index + 1}T00:00:00Z`,
                        actor: {
                            login: 'author',
                            avatarUrl: 'https://example.com/author.png',
                        },
                        requestedReviewer: {
                            login: id === 'RR_2' ? 'someone-else' : login,
                        },
                    };
                }),
                login,
            }).map((request) => {
                return {
                    id: request.id,
                    isReRequest: request.isReRequest,
                };
            }),
            [
                {
                    id: 'RR_1',
                    isReRequest: false,
                },
                {
                    id: 'RR_3',
                    isReRequest: true,
                },
            ],
        );
    });
});

describe(organizeAssigneeQueue.name, () => {
    it('marks the PRs the viewer wrote', () => {
        assert.deepEquals(
            organizeAssigneeQueue({
                login,
                prs: [
                    createPr({
                        number: 1,
                    }),
                    createPr({
                        number: 2,
                        author: {
                            __typename: RawActorType.User,
                            login,
                            avatarUrl: 'https://example.com/reviewer.png',
                        },
                    }),
                ],
            }).map((pr) => pr.isViewerAuthor),
            [
                false,
                true,
            ],
        );
    });

    it('puts drafts after ready PRs', () => {
        assert.deepEquals(
            organizeAssigneeQueue({
                login,
                prs: [
                    createPr({
                        number: 1,
                        isDraft: true,
                    }),
                    createPr({
                        number: 2,
                        createdAt: '2026-02-01T00:00:00Z',
                    }),
                ],
            }).map((pr) => pr.number),
            [
                2,
                1,
            ],
        );
    });

    it('gives each PR the same status the Build tab gives it', () => {
        assert.deepEquals(
            organizeAssigneeQueue({
                login,
                prs: [
                    createPr({
                        number: 1,
                        mergeStateStatus: RawMergeState.Clean,
                    }),
                    createPr({
                        number: 2,
                        viewerLatestReviewRequest: {
                            id: 'request',
                        },
                        reviewThreads: {
                            nodes: [
                                {
                                    isResolved: false,
                                },
                            ],
                        },
                    }),
                    createPr({
                        number: 3,
                        reviewThreads: {
                            nodes: [
                                {
                                    isResolved: false,
                                },
                            ],
                        },
                    }),
                ],
            })
                .map((pr) => {
                    return {
                        number: pr.number,
                        prStatus: pr.prStatus,
                    };
                })
                .toSorted((a, b) => a.number - b.number),
            [
                {
                    number: 1,
                    prStatus: PrStatus.ReadyToMerge,
                },
                {
                    number: 2,
                    prStatus: PrStatus.AwaitingReview,
                },
                {
                    number: 3,
                    prStatus: PrStatus.UnresolvedComments,
                },
            ],
        );
    });
});

describe(combineReviewerQueues.name, () => {
    function createQueuePr(url: string, isAwaitingViewerReview: boolean) {
        return {
            ...reviewQueuePrShape.default,
            url,
            isAwaitingViewerReview,
        };
    }
    const emptyQueue = reviewQueueResponseShape.default;

    it('moves stale requests to reviewed and drops their duplicates there', () => {
        const stale = createQueuePr('https://example.com/stale', false);
        const awaiting = createQueuePr('https://example.com/awaiting', true);
        const assigned = createQueuePr('https://example.com/assigned', false);
        const reviewed = createQueuePr('https://example.com/reviewed', false);

        const combined = combineReviewerQueues([
            {
                ...emptyQueue,
                pullRequests: [
                    stale,
                    awaiting,
                ],
            },
            {
                ...emptyQueue,
                pullRequests: [
                    reviewed,
                    stale,
                ],
            },
            {
                ...emptyQueue,
                pullRequests: [assigned],
            },
        ]);

        assert.deepEquals(
            [
                combined.pullRequests.map((pr) => pr.url),
                combined.reviewedPullRequests.map((pr) => pr.url),
            ],
            [
                [
                    awaiting.url,
                    assigned.url,
                ],
                [
                    stale.url,
                    reviewed.url,
                ],
            ],
        );
    });
});

describe(recordReviewPr.name, () => {
    const pullRequest = {
        number: 12,
        url: 'https://github.com/owner/repo/pull/12',
        author: 'alice',
    };
    const recorded = {
        prNumber: 12,
        prUrl: pullRequest.url,
        author: 'alice',
        authorPrNumber: 12,
    };

    it('creates an entry for a PR that has none, which its review folder trust needs', () => {
        assert.deepEquals(
            recordReviewPr({
                stored: undefined,
                pullRequest,
            }),
            recorded,
        );
    });

    it("adds the PR to a review's entry recorded without it", () => {
        assert.deepEquals(
            recordReviewPr({
                stored: {
                    status: 'approved',
                    comments: [],
                },
                pullRequest,
            }),
            {
                status: 'approved',
                comments: [],
                ...recorded,
            },
        );
    });

    it("replaces an author recorded for the branch's earlier PR", () => {
        assert.deepEquals(
            recordReviewPr({
                stored: {
                    status: 'started',
                    prNumber: 12,
                    author: 'bob',
                    authorPrNumber: 7,
                },
                pullRequest,
            }),
            {
                status: 'started',
                ...recorded,
            },
        );
    });

    it("replaces an earlier PR's entry from the same branch that only recorded its PR", () => {
        assert.deepEquals(
            recordReviewPr({
                stored: {
                    prNumber: 7,
                    prUrl: 'https://github.com/owner/repo/pull/7',
                    author: 'bob',
                    authorPrNumber: 7,
                },
                pullRequest,
            }),
            recorded,
        );
    });

    it("leaves an earlier PR's review from the same branch alone", () => {
        const stored = {
            status: 'approved',
            prNumber: 7,
            author: 'bob',
        };
        assert.deepEquals(
            recordReviewPr({
                stored,
                pullRequest,
            }),
            stored,
        );
    });
});
