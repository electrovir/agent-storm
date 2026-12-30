import {check} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    chunkArray,
    createArray,
    filterMap,
    removeDuplicates,
    typedObjectFromEntries,
    type Overwrite,
    type SelectFrom,
} from '@augment-vir/common';
import {
    assertWrapValidShape,
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    recordShape,
} from 'object-shape-tester';
import {PrStatus} from './enums.js';
import {
    checkContextFields,
    fetchCheckContexts,
    rawCheckContextPageShape,
    rawCheckContextShape,
    summarizeCheckRollup,
    toStatusCheck,
    type GraphqlQueryRunner,
} from './github-check-rollup.js';
import {
    failedCheckResults,
    RawCheckResult,
    RawMergeState,
    RawPrState,
    RawReviewDecision,
    RawReviewState,
} from './github-raw-enums.js';

/** One requested reviewer node from a PR's `reviewRequests` connection. */
export const rawReviewRequestNodeShape = defineShape({
    requestedReviewer: nullableShape({
        login: nullableShape(''),
        name: nullableShape(''),
    }),
});

export const awaitedReviewersShape = defineShape({
    /** Includes reviewers whose names weren't fetched, so it can exceed `names.length`. */
    count: 0,
    /** Logins or team names. */
    names: [''],
});

export type AwaitedReviewers = typeof awaitedReviewersShape.runtimeType;

/** One open PR as the server's repo PRs GraphQL query and the review queue's query fetch it. */
export const openPrNodeShape = defineShape({
    url: '',
    title: '',
    headRefName: '',
    baseRefName: '',
    headRefOid: '',
    /** ISO time. */
    updatedAt: '',
    state: enumShape(RawPrState),
    mergeStateStatus: '',
    reviewDecision: nullableShape(''),
    body: '',
    author: nullableShape({
        login: '',
    }),
    headRef: nullableShape({
        /** Empty when the branch points at something other than a commit. */
        target: nullableShape({
            statusCheckRollup: optionalShape(
                nullableShape({
                    state: '',
                    /** The head commit's job list, absent when the read didn't fetch it. */
                    contexts: optionalShape(
                        {
                            pageInfo: {
                                hasNextPage: false,
                            },
                            nodes: [
                                rawCheckContextShape,
                            ],
                        },
                        {
                            alsoUndefined: true,
                        },
                    ),
                }),
            ),
        }),
    }),
    latestOpinionatedReviews: {
        nodes: [
            {
                state: '',
                viewerDidAuthor: false,
                author: nullableShape({
                    login: '',
                }),
            },
        ],
    },
    viewerLatestReviewRequest: nullableShape({
        id: '',
    }),
    reviewRequests: {
        totalCount: 0,
        /**
         * The requested reviewers, which only {@link addAwaitedReviewRequests} or single-PR queries
         * fill in.
         */
        nodes: optionalShape(
            [
                rawReviewRequestNodeShape,
            ],
            {
                alsoUndefined: true,
            },
        ),
    },
    viewerDidAuthor: false,
    reviewThreads: {
        nodes: [
            {
                isResolved: false,
            },
        ],
    },
});

export type OpenPrNode = typeof openPrNodeShape.runtimeType;

type StatusCheckRollup = NonNullable<
    NonNullable<OpenPrNode['headRef']>['target']
>['statusCheckRollup'];

function isFailingRollupState(state: string | undefined) {
    return check.isEnumValue(state, RawCheckResult) && failedCheckResults[state];
}

/**
 * GitHub's rollup state still counts the failed jobs of a workflow run that a newer run replaced,
 * so with the job list at hand only each job's latest run counts, the way watch mode reads them.
 */
function hasFailingChecks(rollup: Readonly<StatusCheckRollup>) {
    if (!rollup || !isFailingRollupState(rollup.state)) {
        return false;
    } else if (!rollup.contexts || rollup.contexts.pageInfo.hasNextPage) {
        return true;
    } else {
        return !!summarizeCheckRollup(rollup.contexts.nodes.map(toStatusCheck)).failingChecks
            .length;
    }
}

/** The verdict each review state gives. Undefined still awaits one. */
const viewerReviewPrStatuses: Readonly<Record<RawReviewState, PrStatus | undefined>> = {
    [RawReviewState.Approved]: PrStatus.Approved,
    [RawReviewState.ChangesRequested]: PrStatus.ChangesRequested,
    [RawReviewState.Commented]: undefined,
    [RawReviewState.Dismissed]: undefined,
    [RawReviewState.Pending]: undefined,
};

/**
 * Review-vir's `parseInsertedCodeOwners`: the logins pull-request-vir lists in the code owners
 * block it writes into a PR's raw markdown body. `undefined` when there's no block.
 */
export function parseInsertedCodeOwners(body: string) {
    const block = /<!-- code owners start -->([\S\s]*?)<!-- code owners end -->/i.exec(body)?.[1];
    if (block == undefined) {
        return undefined;
    }
    /** Owned-file link lines are dropped so scoped paths (`@types/...`) aren't read as owners. */
    const ownerLines = block
        .split('\n')
        .filter((line) => !/^\s*-\s/.test(line))
        .join('\n');
    return removeDuplicates([...ownerLines.matchAll(/@[\w-]+/g)].map(([tag]) => tag.slice(1)));
}

type ReviewedPr = Readonly<
    Overwrite<
        SelectFrom<OpenPrNode, {body: true; author: true}>,
        {
            latestOpinionatedReviews: Readonly<{
                nodes: ReadonlyArray<OpenPrNode['latestOpinionatedReviews']['nodes'][number]>;
            }>;
        }
    >
>;

type ReviewRequestPr = Readonly<ReviewedPr & SelectFrom<OpenPrNode, {reviewRequests: true}>>;

/** Pull-request-vir skips the author's own rules and counts only approvals. */
function listUnapprovedCodeOwners({body, author, latestOpinionatedReviews}: ReviewedPr) {
    const owners = parseInsertedCodeOwners(body);
    if (!owners?.length) {
        return [];
    }
    const authorLogin = author?.login.toLowerCase();
    return owners.filter((owner) => {
        const login = owner.toLowerCase();
        return (
            login !== authorLogin &&
            !latestOpinionatedReviews.nodes.some((review) => {
                return (
                    review.state === RawReviewState.Approved &&
                    review.author?.login.toLowerCase() === login
                );
            })
        );
    });
}

/**
 * The reviewers the PR still waits on. `names` is its open review requests plus any code owners who
 * haven't approved yet, deduplicated case-insensitively. `count` is the larger of that list's
 * length and the PR's open review requests, the viewer's own included, since not every requested
 * reviewer's name gets fetched.
 */
export function summarizeAwaitedReviewers({
    body,
    author,
    latestOpinionatedReviews,
    reviewRequests,
}: ReviewRequestPr): AwaitedReviewers {
    const names = removeDuplicates(
        filterMap(
            [
                ...(reviewRequests.nodes || []).map(({requestedReviewer}) => {
                    return requestedReviewer?.login || requestedReviewer?.name;
                }),
                ...listUnapprovedCodeOwners({
                    body,
                    author,
                    latestOpinionatedReviews,
                }),
            ],
            (name) => name?.trim(),
            check.isTruthy,
        ),
        (name) => name.toLowerCase(),
    );
    return {
        count: Math.max(reviewRequests.totalCount, names.length),
        names,
    };
}

/**
 * GitHub drops the viewer's review request once they submit a review, so a request that exists
 * means they never reviewed it or were asked to look again.
 *
 * Reads `latestOpinionatedReviews` rather than `viewerLatestReview`: replying to a review thread
 * files a comment-only review, which `viewerLatestReview` would return in place of an approval.
 */
export function toOpenPrStatus({
    mergeStateStatus,
    reviewDecision,
    body,
    author,
    headRef,
    latestOpinionatedReviews,
    viewerLatestReviewRequest,
    viewerDidAuthor,
    reviewThreads,
    reviewRequests,
}: Readonly<
    Overwrite<
        SelectFrom<
            OpenPrNode,
            {
                mergeStateStatus: true;
                reviewDecision: true;
                body: true;
                author: true;
                headRef: true;
                viewerLatestReviewRequest: true;
                viewerDidAuthor: true;
                reviewRequests: true;
            }
        >,
        {
            latestOpinionatedReviews: Readonly<{
                nodes: ReadonlyArray<OpenPrNode['latestOpinionatedReviews']['nodes'][number]>;
            }>;
            reviewThreads: Readonly<{
                nodes: ReadonlyArray<OpenPrNode['reviewThreads']['nodes'][number]>;
            }>;
        }
    >
>) {
    const hasUnresolvedThread = reviewThreads.nodes.some((thread) => !thread.isResolved);
    /**
     * `CLEAN` only means GitHub would allow the merge, which it does with the viewer's review
     * request still open when the repo doesn't require reviews, and with unresolved threads when it
     * doesn't require conversation resolution.
     */
    if (
        mergeStateStatus === RawMergeState.Clean &&
        !viewerLatestReviewRequest &&
        !hasUnresolvedThread
    ) {
        return PrStatus.ReadyToMerge;
    }
    const reviews = latestOpinionatedReviews.nodes;
    /** GitHub doesn't let a PR's author approve or request changes on it. */
    const viewerReviewState = viewerDidAuthor
        ? undefined
        : reviews.find((review) => review.viewerDidAuthor)?.state;
    const viewerVerdict = check.isEnumValue(viewerReviewState, RawReviewState)
        ? viewerReviewPrStatuses[viewerReviewState]
        : undefined;
    const isViewerSignedOff = viewerDidAuthor || viewerVerdict === PrStatus.Approved;
    if (viewerLatestReviewRequest) {
        return viewerVerdict === PrStatus.ChangesRequested
            ? PrStatus.ReReviewRequested
            : PrStatus.AwaitingReview;
    } else if (
        isViewerSignedOff &&
        reviews.some((review) => {
            return !review.viewerDidAuthor && review.state === RawReviewState.ChangesRequested;
        })
    ) {
        return PrStatus.OthersRequestedChanges;
    }
    const isViewerDone = isViewerSignedOff && !hasUnresolvedThread;
    if (
        isViewerDone &&
        (reviewDecision === RawReviewDecision.ReviewRequired ||
            /**
             * Re-requesting a review leaves that reviewer's old approval in `latestOpinionatedReviews`,
             * while pull-request-vir counts them as not approved.
             */
            reviewRequests.totalCount > 0 ||
            /**
             * Pull-request-vir enforces code-owner review with a CI check rather than GitHub's own rule,
             * which leaves `reviewDecision` at `APPROVED` while a code owner still hasn't.
             */
            listUnapprovedCodeOwners({
                body,
                author,
                latestOpinionatedReviews,
            }).length > 0)
    ) {
        return PrStatus.AwaitingOtherReviews;
    } else if (isViewerDone && hasFailingChecks(headRef?.target?.statusCheckRollup)) {
        return PrStatus.ChecksFailed;
    } else if (viewerVerdict === PrStatus.ChangesRequested) {
        return viewerVerdict;
    } else {
        return hasUnresolvedThread
            ? PrStatus.UnresolvedComments
            : viewerVerdict || PrStatus.AwaitingReview;
    }
}

/** PRs per job list request: listing every PR's jobs in one request runs past GitHub's time limit. */
const latestChecksChunkSize = 10;

const latestChecksResponseShape = defineShape(
    recordShape({
        keys: '',
        values: nullableShape({
            headRef: nullableShape({
                repository: {
                    name: '',
                    owner: {
                        login: '',
                    },
                },
                target: nullableShape({
                    oid: '',
                    statusCheckRollup: optionalShape(
                        nullableShape({
                            state: enumShape(RawCheckResult),
                            contexts: rawCheckContextPageShape,
                        }),
                    ),
                }),
            }),
        }),
    }),
);

/**
 * Asks for `selection` on each PR in `urls`, a chunk of them per request. A PR's answer is
 * undefined when GitHub has none for its URL.
 */
async function queryPrsByUrl<PrAnswer>({
    urls,
    chunkSize,
    selection,
    parseResponse,
    runQuery,
}: Readonly<{
    urls: ReadonlyArray<string>;
    chunkSize: number;
    selection: string;
    parseResponse: (response: unknown) => Readonly<Record<string, PrAnswer>>;
    runQuery: GraphqlQueryRunner;
}>) {
    const answers = await awaitedBlockingMap(
        chunkArray(urls, {
            chunkSize,
        }),
        async (chunk) => {
            const indexes = createArray(chunk.length, (index) => index);
            const variables = indexes.map((index) => `$url${index}: URI!`).join(', ');
            const response = parseResponse(
                await runQuery(
                    [
                        `query(${variables}) {`,
                        ...indexes.map((index) => {
                            return `  pr${index}: resource(url: $url${index}) { ... on PullRequest { ${selection} } }`;
                        }),
                        '}',
                    ].join('\n'),
                    typedObjectFromEntries(
                        chunk.map((url, index) => {
                            return [
                                `url${index}`,
                                url,
                            ];
                        }),
                    ),
                ),
            );
            return chunk.map((url, index) => {
                return [
                    url,
                    response[`pr${index}`],
                ] as const;
            });
        },
    );
    return answers.flat();
}

/**
 * Adds the head commit's job list to each PR that {@link toOpenPrStatus} reads as failing checks, so
 * it can drop failures a newer run fixed. Only those PRs are looked up: asking for every PR's jobs
 * in the list query makes it many times slower.
 */
export async function addLatestCheckContexts<
    const Pr extends Parameters<typeof toOpenPrStatus>[0] & SelectFrom<OpenPrNode, {url: true}>,
>({
    prs,
    runQuery,
}: Readonly<{
    prs: ReadonlyArray<Pr>;
    runQuery: GraphqlQueryRunner;
}>) {
    const failedUrls = filterMap(
        prs,
        (pr) => {
            return isFailingRollupState(pr.headRef?.target?.statusCheckRollup?.state) &&
                toOpenPrStatus(pr) === PrStatus.ChecksFailed
                ? pr.url
                : undefined;
        },
        check.isDefined,
    );
    if (!failedUrls.length) {
        return prs.slice();
    }
    const latestRollupByUrl = new Map(
        await awaitedBlockingMap(
            await queryPrsByUrl({
                urls: failedUrls,
                chunkSize: latestChecksChunkSize,
                selection: `headRef { repository { name owner { login } } target { ... on Commit { oid statusCheckRollup { state contexts(first: 100) { ${checkContextFields} } } } } }`,
                parseResponse(response) {
                    return assertWrapValidShape(response, latestChecksResponseShape);
                },
                runQuery,
            }),
            async ([
                url,
                answer,
            ]) => {
                const headRef = answer?.headRef;
                const rollup = headRef?.target?.statusCheckRollup;
                return [
                    url,
                    headRef?.target && rollup?.contexts.pageInfo.hasNextPage
                        ? {
                              ...rollup,
                              contexts: {
                                  pageInfo: {
                                      hasNextPage: false,
                                  },
                                  nodes: await fetchCheckContexts({
                                      owner: headRef.repository.owner.login,
                                      repoName: headRef.repository.name,
                                      sha: headRef.target.oid,
                                      page: rollup.contexts,
                                      runQuery,
                                  }),
                              },
                          }
                        : rollup,
                ] as const;
            },
        ),
    );
    return prs.map((pr) => {
        const rollup = latestRollupByUrl.get(pr.url);
        return rollup && pr.headRef?.target
            ? {
                  ...pr,
                  headRef: {
                      ...pr.headRef,
                      target: {
                          ...pr.headRef.target,
                          statusCheckRollup: rollup,
                      },
                  },
              }
            : pr;
    });
}

const awaitedReviewRequestsChunkSize = 25;
const maxAwaitedReviewRequests = 20;

const awaitedReviewRequestsResponseShape = defineShape(
    recordShape({
        keys: '',
        values: nullableShape({
            reviewRequests: nullableShape({
                totalCount: 0,
                nodes: [
                    rawReviewRequestNodeShape,
                ],
            }),
        }),
    }),
);

/**
 * Adds the requested reviewer list to each PR that {@link toOpenPrStatus} reads as waiting on other
 * reviews and has open review requests not yet listed. Only those PRs are looked up: listing
 * requested reviewers in the main PR list query doubles its GraphQL cost.
 */
export async function addAwaitedReviewRequests<
    const Pr extends Parameters<typeof toOpenPrStatus>[0] & SelectFrom<OpenPrNode, {url: true}>,
>({
    prs,
    runQuery,
}: Readonly<{
    prs: ReadonlyArray<Pr>;
    runQuery: GraphqlQueryRunner;
}>) {
    const awaitedUrls = filterMap(
        prs,
        (pr) => {
            return pr.reviewRequests.totalCount > 0 &&
                !pr.reviewRequests.nodes &&
                toOpenPrStatus(pr) === PrStatus.AwaitingOtherReviews
                ? pr.url
                : undefined;
        },
        check.isDefined,
    );
    if (!awaitedUrls.length) {
        return prs.slice();
    }
    const reviewRequestsByUrl = new Map(
        await queryPrsByUrl({
            urls: awaitedUrls,
            chunkSize: awaitedReviewRequestsChunkSize,
            selection: `reviewRequests(first: ${maxAwaitedReviewRequests}) { totalCount nodes { requestedReviewer { ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { name } } } }`,
            parseResponse(response) {
                return assertWrapValidShape(response, awaitedReviewRequestsResponseShape);
            },
            runQuery,
        }),
    );
    return prs.map((pr) => {
        const reviewRequests = reviewRequestsByUrl.get(pr.url)?.reviewRequests;
        return reviewRequests
            ? {
                  ...pr,
                  reviewRequests,
              }
            : pr;
    });
}

/**
 * Runs {@link addLatestCheckContexts}, then {@link addAwaitedReviewRequests}. A lookup that fails
 * leaves the PRs without its details, unless `onFailure` rethrows.
 */
export async function addOpenPrDetails<
    const Pr extends Parameters<typeof toOpenPrStatus>[0] & SelectFrom<OpenPrNode, {url: true}>,
>({
    prs,
    runQuery,
    onFailure,
}: Readonly<{
    prs: ReadonlyArray<Pr>;
    runQuery: GraphqlQueryRunner;
    onFailure: (error: unknown, lookupName: string) => void;
}>) {
    const prsWithChecks = await addLatestCheckContexts({
        prs,
        runQuery,
    }).catch((error: unknown) => {
        onFailure(error, 'check lists');
        return prs.slice();
    });
    return await addAwaitedReviewRequests({
        prs: prsWithChecks,
        runQuery,
    }).catch((error: unknown) => {
        onFailure(error, 'review requests');
        return prsWithChecks;
    });
}
