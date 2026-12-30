import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {PrStatus} from './enums.js';
import {
    addAwaitedReviewRequests,
    addLatestCheckContexts,
    parseInsertedCodeOwners,
    summarizeAwaitedReviewers,
    toOpenPrStatus,
} from './github-pr-status.js';
import {
    RawCheckResult,
    RawCheckStatus,
    RawMergeState,
    RawReviewDecision,
    RawReviewState,
} from './github-raw-enums.js';

const basePr: Parameters<typeof toOpenPrStatus>[0] = {
    mergeStateStatus: RawMergeState.Blocked,
    reviewDecision: RawReviewDecision.Approved,
    body: '',
    author: {
        login: 'pr-author',
    },
    headRef: undefined,
    latestOpinionatedReviews: {
        nodes: [],
    },
    viewerLatestReviewRequest: undefined,
    viewerDidAuthor: false,
    reviewThreads: {
        nodes: [],
    },
    reviewRequests: {
        totalCount: 0,
    },
};

const viewerApproval = {
    state: RawReviewState.Approved,
    viewerDidAuthor: true,
    author: {
        login: 'the-viewer',
    },
};

function createCheckRun({
    runId,
    conclusion,
}: Readonly<{runId: number; conclusion: RawCheckResult}>) {
    return {
        name: 'Check PR',
        conclusion,
        status: RawCheckStatus.Completed,
        startedAt: '2026-10-01T00:00:00Z',
        detailsUrl: `https://github.com/owner/repo/actions/runs/${runId}/job/${runId}0`,
        checkSuite: {
            workflowRun: {
                workflow: {
                    name: 'pr-update',
                },
            },
        },
    };
}

/** A PR the viewer approved whose rollup GitHub reports as failed. */
function createFailedRollupPr(
    contexts?: NonNullable<
        NonNullable<NonNullable<(typeof basePr)['headRef']>['target']>['statusCheckRollup']
    >['contexts'],
) {
    return {
        ...basePr,
        latestOpinionatedReviews: {
            nodes: [
                viewerApproval,
            ],
        },
        headRef: {
            target: {
                statusCheckRollup: {
                    state: RawCheckResult.Failure,
                    contexts,
                },
            },
        },
    };
}

const supersededFailureContexts = {
    pageInfo: {
        hasNextPage: false,
    },
    nodes: [
        createCheckRun({
            runId: 1,
            conclusion: RawCheckResult.Failure,
        }),
        createCheckRun({
            runId: 2,
            conclusion: RawCheckResult.Success,
        }),
    ],
};

function toCodeOwnerBody(lines: ReadonlyArray<string>) {
    return [
        '<!-- code owners start -->',
        ...lines,
        '<!-- code owners end -->',
    ].join('\n');
}

describe(toOpenPrStatus.name, () => {
    it('is not ready to merge when the merge is clean but a review or thread is still open', () => {
        assert.deepEquals(
            [
                toOpenPrStatus({
                    ...basePr,
                    mergeStateStatus: RawMergeState.Clean,
                    viewerLatestReviewRequest: {
                        id: 'request',
                    },
                }),
                toOpenPrStatus({
                    ...basePr,
                    mergeStateStatus: RawMergeState.Clean,
                    reviewThreads: {
                        nodes: [
                            {
                                isResolved: false,
                            },
                        ],
                    },
                }),
                toOpenPrStatus({
                    ...basePr,
                    mergeStateStatus: RawMergeState.Clean,
                }),
            ],
            [
                PrStatus.AwaitingReview,
                PrStatus.UnresolvedComments,
                PrStatus.ReadyToMerge,
            ],
        );
    });

    it('waits on an unapproved code owner even though GitHub reports the PR approved', () => {
        assert.strictEquals(
            toOpenPrStatus({
                ...basePr,
                body: toCodeOwnerBody(['@pr-author @other-owner']),
                latestOpinionatedReviews: {
                    nodes: [
                        viewerApproval,
                    ],
                },
            }),
            PrStatus.AwaitingOtherReviews,
        );
    });

    it("counts only each job's latest run once the job list is there", () => {
        assert.deepEquals(
            [
                toOpenPrStatus(createFailedRollupPr()),
                toOpenPrStatus(createFailedRollupPr(supersededFailureContexts)),
                toOpenPrStatus(
                    createFailedRollupPr({
                        pageInfo: {
                            hasNextPage: false,
                        },
                        nodes: supersededFailureContexts.nodes.toReversed().map((checkRun) => {
                            return {
                                ...checkRun,
                                conclusion:
                                    checkRun.conclusion === RawCheckResult.Success
                                        ? RawCheckResult.Failure
                                        : RawCheckResult.Success,
                            };
                        }),
                    }),
                ),
            ],
            [
                PrStatus.ChecksFailed,
                PrStatus.Approved,
                PrStatus.ChecksFailed,
            ],
        );
    });
});

/** The status of a PR whose failed check on the first page has a passing rerun on the second. */
async function readPagedStatus(
    secondPageInfo: Readonly<{hasNextPage: boolean; endCursor: string | undefined}>,
) {
    const prs = await addLatestCheckContexts({
        prs: [
            {
                ...createFailedRollupPr(),
                url: 'https://github.com/owner/repo/pull/1',
            },
        ],
        runQuery(query, variables) {
            return Promise.resolve(
                variables.after
                    ? {
                          repository: {
                              object: {
                                  statusCheckRollup: {
                                      contexts: {
                                          totalCount: 2,
                                          pageInfo: secondPageInfo,
                                          nodes: [
                                              createCheckRun({
                                                  runId: 2,
                                                  conclusion: RawCheckResult.Success,
                                              }),
                                          ],
                                      },
                                  },
                              },
                          },
                      }
                    : {
                          pr0: {
                              headRef: {
                                  repository: {
                                      name: 'repo',
                                      owner: {
                                          login: 'owner',
                                      },
                                  },
                                  target: {
                                      oid: 'head-sha',
                                      statusCheckRollup: {
                                          state: RawCheckResult.Failure,
                                          contexts: {
                                              totalCount: 2,
                                              pageInfo: {
                                                  hasNextPage: true,
                                                  endCursor: 'next',
                                              },
                                              nodes: [
                                                  createCheckRun({
                                                      runId: 1,
                                                      conclusion: RawCheckResult.Failure,
                                                  }),
                                              ],
                                          },
                                      },
                                  },
                              },
                          },
                      },
            );
        },
    });
    assert.isLengthAtLeast(prs, 1);
    return toOpenPrStatus(prs[0]);
}

describe(addLatestCheckContexts.name, () => {
    it('looks up only the PRs that read as failing checks', async () => {
        const failedPr = {
            ...createFailedRollupPr(),
            url: 'https://github.com/owner/repo/pull/1',
        };
        let healthyBodyReads = 0;
        const healthyPr = {
            ...basePr,
            url: 'https://github.com/owner/repo/pull/2',
            get body() {
                healthyBodyReads++;
                return basePr.body;
            },
            headRef: {
                target: {
                    statusCheckRollup: {
                        state: RawCheckResult.Success,
                    },
                },
            },
        };
        const queriedVariables: Readonly<Record<string, string>>[] = [];
        const prs = await addLatestCheckContexts({
            prs: [
                failedPr,
                healthyPr,
            ],
            runQuery(query, variables) {
                queriedVariables.push(variables);
                return Promise.resolve({
                    pr0: {
                        headRef: {
                            repository: {
                                name: 'repo',
                                owner: {
                                    login: 'owner',
                                },
                            },
                            target: {
                                oid: 'head-sha',
                                statusCheckRollup: {
                                    state: RawCheckResult.Failure,
                                    contexts: {
                                        ...supersededFailureContexts,
                                        totalCount: 2,
                                        pageInfo: {
                                            hasNextPage: false,
                                            endCursor: 'cursor',
                                        },
                                    },
                                },
                            },
                        },
                    },
                });
            },
        });
        assert.strictEquals(healthyBodyReads, 0);
        assert.deepEquals(
            {
                queriedVariables,
                statuses: prs.map((pr) => toOpenPrStatus(pr)),
            },
            {
                queriedVariables: [
                    {
                        url0: failedPr.url,
                    },
                ],
                statuses: [
                    PrStatus.Approved,
                    PrStatus.AwaitingReview,
                ],
            },
        );
    });

    it('counts a rerun on a later page', async () => {
        assert.strictEquals(
            await readPagedStatus({
                hasNextPage: false,
                endCursor: undefined,
            }),
            PrStatus.Approved,
        );
    });

    it('rejects a page that repeats its cursor instead of reading forever', async () => {
        await assert.throws(
            () => {
                return readPagedStatus({
                    hasNextPage: true,
                    endCursor: 'next',
                });
            },
            {
                matchMessage: 'missing or repeated',
            },
        );
    });
});

describe(summarizeAwaitedReviewers.name, () => {
    it('skips the author and approved owners, and never drops below the request count', () => {
        const body = toCodeOwnerBody(['@pr-author @approved-owner @waiting-owner']);
        const latestOpinionatedReviews = {
            nodes: [
                {
                    state: RawReviewState.Approved,
                    viewerDidAuthor: false,
                    author: {
                        login: 'Approved-Owner',
                    },
                },
            ],
        };
        assert.deepEquals(
            [
                1,
                3,
            ].map((totalCount) => {
                return summarizeAwaitedReviewers({
                    body,
                    author: basePr.author,
                    latestOpinionatedReviews,
                    reviewRequests: {
                        totalCount,
                    },
                }).count;
            }),
            [
                1,
                3,
            ],
        );
    });

    it('combines requested reviewers and unapproved code owners without duplicates', () => {
        const body = toCodeOwnerBody(['@pr-author @approved-owner @Alice @code-owner']);
        const latestOpinionatedReviews = {
            nodes: [
                {
                    state: RawReviewState.Approved,
                    viewerDidAuthor: false,
                    author: {
                        login: 'Approved-Owner',
                    },
                },
            ],
        };
        assert.deepEquals(
            summarizeAwaitedReviewers({
                body,
                author: basePr.author,
                latestOpinionatedReviews,
                reviewRequests: {
                    totalCount: 3,
                    nodes: [
                        {
                            requestedReviewer: {
                                login: 'alice',
                            },
                        },
                        {
                            requestedReviewer: {
                                name: 'Core Team',
                            },
                        },
                        {
                            requestedReviewer: null,
                        },
                    ],
                },
            }),
            {
                count: 3,
                names: [
                    'alice',
                    'Core Team',
                    'code-owner',
                ],
            },
        );
    });
});

describe(addAwaitedReviewRequests.name, () => {
    it('looks up only PRs waiting on other reviews with unlisted review requests', async () => {
        const awaitingPr = {
            ...basePr,
            url: 'https://github.com/owner/repo/pull/1',
            latestOpinionatedReviews: {
                nodes: [
                    viewerApproval,
                ],
            },
            reviewRequests: {
                totalCount: 2,
            },
        };
        const alreadyListedPr = {
            ...awaitingPr,
            url: 'https://github.com/owner/repo/pull/2',
            reviewRequests: {
                totalCount: 1,
                nodes: [
                    {
                        requestedReviewer: {
                            login: 'existing',
                        },
                    },
                ],
            },
        };
        const viewerRequestedPr = {
            ...basePr,
            url: 'https://github.com/owner/repo/pull/3',
            viewerLatestReviewRequest: {
                id: 'RR_1',
            },
            reviewRequests: {
                totalCount: 1,
            },
        };
        const queriedVariables: Readonly<Record<string, string>>[] = [];
        const prs = await addAwaitedReviewRequests({
            prs: [
                awaitingPr,
                alreadyListedPr,
                viewerRequestedPr,
            ],
            runQuery(_query, variables) {
                queriedVariables.push(variables);
                return Promise.resolve({
                    pr0: {
                        reviewRequests: {
                            totalCount: 2,
                            nodes: [
                                {
                                    requestedReviewer: {
                                        login: 'alice',
                                    },
                                },
                                {
                                    requestedReviewer: {
                                        name: 'Design',
                                    },
                                },
                            ],
                        },
                    },
                });
            },
        });
        assert.deepEquals(queriedVariables, [
            {
                url0: awaitingPr.url,
            },
        ]);
        assert.deepEquals(
            prs.map((pr) => summarizeAwaitedReviewers(pr).names),
            [
                [
                    'alice',
                    'Design',
                ],
                [
                    'existing',
                ],
                [],
            ],
        );
    });
});

describe(parseInsertedCodeOwners.name, () => {
    it('dedupes repeated owners and ignores bullet lines', () => {
        assert.deepEquals(
            parseInsertedCodeOwners(
                toCodeOwnerBody([
                    '@first-owner @second-owner @first-owner',
                    '- [file](https://example.com/@types/node) @bullet-owner',
                ]),
            ),
            [
                'first-owner',
                'second-owner',
            ],
        );
    });

    it('is undefined without a code owners block', () => {
        assert.isUndefined(parseInsertedCodeOwners('no block @someone'));
    });
});
