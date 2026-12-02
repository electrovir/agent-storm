// cspell:words unresolve

import {
    collaboratorAssociations,
    findNearestFolderSetting,
    ForgeType,
    GitHubReviewState,
    isTrustedBot,
    ManualReviewStatus,
    PaneStatus,
    parseInsertedCodeOwners,
    PrStatus,
    RawActorType,
    RawAuthorAssociation,
    RawCheckResult,
    RawMergeState,
    RawPrState,
    RawReviewDecision,
    RawReviewState,
    RawThreadSubjectType,
    ThreadOrigin,
    toOpenPrStatus,
    type GitHubReview,
    type GitHubReviewRequest,
    type ManualReviewState,
    type PullRequestBranch,
    type PullRequestRef,
    type ReviewPr,
    type ReviewQueue,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    awaitedBlockingMap,
    DeferredPromise,
    extractErrorMessage,
    fromAsyncIterable,
    getOrSetFromMap,
    groupArrayBy,
    log,
    removeDuplicates,
    wait,
    wrapInTry,
    type MaybePromise,
} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {
    listManualReviewEntries,
    manualReviewSkillDir,
    manualReviewStatePath,
    packGraphqlParts,
    readManualReviewFile,
    tryGit,
} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {mkdir, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {
    assertWrapValidShape,
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {type ManualReviewTarget} from '../review-api.js';
import {isSafeBranchName} from './branch-name.js';
import {closeEditorWindow} from './editor-window.js';
import {
    addReactionGroups,
    canReuseForForcedRefresh,
    commentFields,
    isAfterLastGitHubWrite,
    mentionsAny,
    rawReviewRequestShape,
    rawReviewShape,
    rawThreadFields,
    reviewFields,
    reviewRequestFields,
    runGraphql,
    toReview,
    toReviewRequests,
    toThread,
} from './github-pr.js';
import {
    listenToManualReviewState,
    manualReviewEntryShape,
    postedVerdictStatuses,
    readManualReviewEntry,
    readManualReviewState,
    readManualReviewStateLookup,
    toReviewFolder,
    type ListedManualReviewEntry,
} from './manual-review-state.js';
import {deleteReviewFolder} from './review-folders.js';
import {readReviewHost} from './review-host.js';
import {readReviewThreadStatusLookup} from './review-threads.js';
import {findReviewedCheckouts} from './reviewed-checkouts.js';

const githubUserFields = {
    login: '',
    avatarUrl: '',
};

/**
 * Everything review-vir's ordering reads from one PR awaiting review, as GitHub's search returns
 * it.
 */
const rawReviewPrShape = defineShape({
    number: 0,
    url: '',
    title: '',
    titleHTML: '',
    body: '',
    bodyHTML: '',
    bodyText: '',
    createdAt: '',
    isDraft: false,
    /** Null when the base branch requires no reviews. */
    reviewDecision: nullableShape(enumShape(RawReviewDecision)),
    mergeStateStatus: enumShape(RawMergeState),
    reviewThreads: {
        nodes: [
            {
                isResolved: false,
            },
        ],
    },
    /** Only the latest `ReadyForReviewEvent`, if there is one. */
    timelineItems: {
        nodes: [
            {
                createdAt: optionalShape(''),
            },
        ],
    },
    /** The viewer's latest review of any kind. `submittedAt` is null while it's pending. */
    viewerLatestReview: nullableShape({
        submittedAt: nullableShape(''),
    }),
    author: nullableShape({
        ...githubUserFields,
        __typename: enumShape(RawActorType),
    }),
    authorAssociation: enumShape(RawAuthorAssociation),
    assignees: {
        nodes: [
            githubUserFields,
        ],
    },
    viewerDidAuthor: false,
    viewerLatestReviewRequest: nullableShape({
        id: '',
    }),
    /** Each reviewer's latest approval or change request. Comment-only reviews aren't listed. */
    latestOpinionatedReviews: {
        nodes: [
            {
                state: enumShape(RawReviewState),
                viewerDidAuthor: false,
                author: nullableShape({
                    login: '',
                }),
            },
        ],
    },
    baseRef: nullableShape({
        name: '',
    }),
    headRefOid: '',
    headRef: nullableShape({
        name: '',
        /** Has no `statusCheckRollup` when the branch points at something other than a commit. */
        target: nullableShape({
            statusCheckRollup: optionalShape(
                nullableShape({
                    state: enumShape(RawCheckResult),
                }),
            ),
        }),
    }),
    baseRepository: {
        name: '',
        owner: {
            login: '',
        },
    },
    /** Null once the fork the PR came from is deleted. */
    headRepository: nullableShape({
        name: '',
        owner: {
            login: '',
        },
    }),
});

/** Exported for tests. */
export type RawReviewPr = typeof rawReviewPrShape.runtimeType;

type ChainedPr = {
    pr: Readonly<RawReviewPr>;
    children: ChainedPr[];
};

const userFields = 'login avatarUrl';

/**
 * The most PRs a search page asks for. GitHub charges a point per hundred nested lists the page
 * could return, rounded to the nearest point, and each PR below has four: this is the largest page
 * that still costs 1 point.
 */
const searchPageSize = 37;

/** What a search page reads, inside its `search` field. */
const searchPageFields = [
    '    pageInfo { endCursor hasNextPage }',
    '    nodes {',
    '      ... on PullRequest {',
    '        number url title titleHTML body bodyHTML bodyText createdAt isDraft reviewDecision mergeStateStatus viewerDidAuthor authorAssociation headRefOid',
    '        viewerLatestReview { submittedAt }',
    '        viewerLatestReviewRequest { id }',
    '        reviewThreads(first: 100) { nodes { isResolved } }',
    '        timelineItems(last: 1, itemTypes: [READY_FOR_REVIEW_EVENT]) { nodes { ... on ReadyForReviewEvent { createdAt } } }',
    `        author { __typename ${userFields} }`,
    `        assignees(first: 10) { nodes { ${userFields} } }`,
    '        latestOpinionatedReviews(first: 20) { nodes { state viewerDidAuthor author { login } } }',
    '        baseRef { name }',
    '        headRef { name target { ... on Commit { statusCheckRollup { state } } } }',
    '        baseRepository { name owner { login } }',
    '        headRepository { name owner { login } }',
    '      }',
    '    }',
].join('\n');

/** A later page of one search. First pages go through {@link fetchFirstSearchPage}. */
const searchGraphql = [
    'query($afterCursor: String!, $searchQuery: String!) {',
    '  viewer { login }',
    '  rateLimit { cost }',
    `  search(first: ${searchPageSize}, after: $afterCursor, query: $searchQuery, type: ISSUE) {`,
    searchPageFields,
    '  }',
    '}',
].join('\n');

/** One aliased `search`, `search<index>`, per page size, so several searches share one call. */
function buildFirstSearchPagesGraphql(pageSizes: ReadonlyArray<number>) {
    return [
        [
            'query(',
            pageSizes.map((_pageSize, index) => `$searchQuery${index}: String!`).join(', '),
            ') {',
        ].join(''),
        '  viewer { login }',
        '  rateLimit { cost }',
        ...pageSizes.flatMap((pageSize, index) => {
            return [
                `  search${index}: search(first: ${pageSize}, query: $searchQuery${index}, type: ISSUE) {`,
                searchPageFields,
                '  }',
            ];
        }),
        '}',
    ].join('\n');
}

const searchPageShape = defineShape({
    viewer: {
        login: '',
    },
    rateLimit: {
        cost: 0,
    },
    search: {
        pageInfo: {
            endCursor: nullableShape(''),
            hasNextPage: false,
        },
        nodes: [
            rawReviewPrShape,
        ],
    },
});

type SearchPage = typeof searchPageShape.runtimeType;

/**
 * A search can match far more PRs than any queue shows, so its pages stop here rather than spending
 * the rate limit on them.
 */
const maxSearchPages = 10;

/** Each search's match count at its last fetch, which sizes the first page of its next one. */
const matchCountBySearch = new Map<string, number>();

/**
 * Room in a search's first page, past its match count at the last fetch, for PRs that started
 * matching since. Matches past it still arrive, on later pages.
 */
const newMatchAllowance = 3;

/**
 * How long a search's first page waits for other searches to share its call. Queues update on the
 * same clock boundaries, so their searches start well within this of each other.
 */
const searchBatchWindow: AnyDuration = {
    milliseconds: 250,
};

/** Searches waiting for the next batch of first pages, and that batch once it is scheduled. */
const searchBatch: {
    searchQueries: ReadonlyArray<string>;
    pages: Promise<Map<string, Promise<SearchPage>>> | undefined;
} = {
    searchQueries: [],
    pages: undefined,
};

/**
 * A search's first page, fetched in one call with every other search that starts within
 * {@link searchBatchWindow}.
 */
async function fetchFirstSearchPage(searchQuery: string) {
    searchBatch.searchQueries = [
        ...searchBatch.searchQueries,
        searchQuery,
    ];
    if (!searchBatch.pages) {
        searchBatch.pages = wait(searchBatchWindow).then(() => {
            const searchQueries = searchBatch.searchQueries;
            searchBatch.searchQueries = [];
            searchBatch.pages = undefined;
            return fetchFirstSearchPages(searchQueries);
        });
    }
    return await assertWrap.isDefined((await searchBatch.pages).get(searchQuery));
}

/** Starts the first pages of these searches, packed into as few 1-point calls as fit. */
function fetchFirstSearchPages(searchQueries: ReadonlyArray<string>) {
    return new Map(
        packGraphqlParts({
            parts: removeDuplicates(searchQueries).map((searchQuery) => {
                return {
                    searchQuery,
                    pageSize: Math.min(
                        searchPageSize,
                        (matchCountBySearch.get(searchQuery) ?? searchPageSize) + newMatchAllowance,
                    ),
                };
            }),
            /** The search, plus the four lists inside each PR. */
            countRequests(part) {
                return 1 + 4 * part.pageSize;
            },
        }).flatMap((group) => {
            const pages = fetchSearchPageGroup(group);
            return group.map((part, index) => {
                return [
                    part.searchQuery,
                    pages.then((groupPages) => assertWrap.isDefined(groupPages[index])),
                ] satisfies [
                    string,
                    Promise<SearchPage>,
                ];
            });
        }),
    );
}

async function fetchSearchPageGroup(
    group: ReadonlyArray<
        Readonly<{
            searchQuery: string;
            pageSize: number;
        }>
    >,
) {
    const data = assertWrapValidShape(
        await runGraphql(
            buildFirstSearchPagesGraphql(group.map((part) => part.pageSize)),
            arrayToObject(
                group,
                (part, index) => {
                    return {
                        key: `searchQuery${index}`,
                        value: part.searchQuery,
                    };
                },
                {
                    useRequired: true,
                },
            ),
        ),
        recordShape({
            keys: '',
            values: unknownShape(),
        }),
    );
    return group.map((_part, index) => {
        const page = assertWrapValidShape(
            {
                viewer: data.viewer,
                rateLimit: data.rateLimit,
                search: data[`search${index}`],
            },
            searchPageShape,
        );
        return {
            ...page,
            /** The call's cost is shared by every search in it. */
            rateLimit: {
                cost: page.rateLimit.cost / group.length,
            },
        };
    });
}

/** How long between PR list updates, before stretching it for query cost. */
const baseUpdateInterval: AnyDuration = {
    minutes: 3,
};

/**
 * Review-vir's GitHub `maxQueryCost`: an update costing more GraphQL rate-limit points than this
 * stretches the wait before the next one in proportion.
 */
const maxQueryCostPerInterval = 3;

/**
 * How long a queue that only feeds the UI keeps updating after the last browser read it. Past this
 * it stops spending rate limit until the next read.
 */
const unreadQueueTimeout: AnyDuration = {
    minutes: 5,
};

/**
 * A server-side cache of one GitHub PR list. Nothing is fetched until the first `read`, which
 * starts review-vir's update cadence: the next update is scheduled only once the current one lands,
 * and the wait grows with the cost of the last successful update.
 */
/** A server step slower than this is logged, so a hang can be traced from the server log. */
const slowStepThreshold: AnyDuration = {
    seconds: 10,
};

function createPrQueue({
    searchQueries,
    organize,
    afterUpdate,
}: Readonly<{
    /** Every PR matching any of these searches is listed once. */
    searchQueries: ReadonlyArray<string>;
    organize: (
        params: Readonly<{
            prs: ReadonlyArray<Readonly<RawReviewPr>>;
            login: string;
            trustedBotLogins: ReadonlyArray<string>;
        }>,
    ) => ReviewQueuePr[];
    afterUpdate?:
        | ((pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => Promise<void>)
        | undefined;
}>) {
    const cache: Omit<ReviewQueue, 'isUpdating'> & {
        /** The `gh` account, empty until the first successful fetch. */
        viewerLogin: string;
        latestQueryCost: number;
        /** When the fetch behind `pullRequests` began, so a verdict posted after it can override it. */
        fetchStartedAt: number;
        inFlightUpdate: Promise<void> | undefined;
        /** Each update's `afterUpdate`, chained so they run one at a time. */
        afterUpdates: Promise<void>;
        hasStartedAutoUpdates: boolean;
        lastReadAt: number;
        scheduledUpdate: ReturnType<typeof setTimeout> | undefined;
        /** Bumped by `stop`, so an update already in flight doesn't schedule the next one. */
        runCount: number;
    } = {
        pullRequests: [],
        updatedAt: 0,
        error: '',
        viewerLogin: '',
        latestQueryCost: 0,
        fetchStartedAt: 0,
        inFlightUpdate: undefined,
        afterUpdates: Promise.resolve(),
        hasStartedAutoUpdates: false,
        lastReadAt: 0,
        scheduledUpdate: undefined,
        runCount: 0,
    };

    function snapshot() {
        return {
            pullRequests: cache.pullRequests,
            fetchStartedAt: cache.fetchStartedAt,
            updatedAt: cache.updatedAt,
            getRefreshStatus() {
                return {
                    isUpdating: !!cache.inFlightUpdate,
                    error: cache.error,
                };
            },
        };
    }

    async function fetchIntoCache() {
        const startedAt = Date.now();
        try {
            const pages = (
                await Promise.all(
                    searchQueries.map(async (searchQuery) => {
                        const searchPages = await fetchSearchPages({
                            searchQuery,
                        });
                        matchCountBySearch.set(
                            searchQuery,
                            searchPages.reduce(
                                (total, page) => total + page.search.nodes.length,
                                0,
                            ),
                        );
                        return searchPages;
                    }),
                )
            ).flat();
            cache.viewerLogin = pages[0]?.viewer.login || cache.viewerLogin;
            const pullRequests = organize({
                prs: removeDuplicates(
                    pages.flatMap((page) => page.search.nodes),
                    (pr) => pr.url,
                ),
                login: cache.viewerLogin,
                trustedBotLogins: (await readReviewHost().loadSettings()).forges[ForgeType.Github]
                    .trustedBotLogins,
            });
            await Promise.all(
                pullRequests
                    .filter((pr) => pr.branchName)
                    .map(async (pr) => {
                        await readReviewHost().recordBranchPr({
                            owner: pr.owner,
                            name: pr.repoName,
                            branchName: pr.branchName,
                            prInfo: {
                                url: pr.url,
                                status: pr.prStatus,
                                baseBranch: pr.baseBranchName || undefined,
                            },
                        });
                    }),
            );
            cache.pullRequests = pullRequests;
            cache.latestQueryCost = pages.reduce((total, page) => total + page.rateLimit.cost, 0);
            cache.updatedAt = Date.now();
            cache.fetchStartedAt = startedAt;
            cache.error = '';
            return pullRequests;
        } catch (error) {
            cache.error = extractErrorMessage(error);
            return undefined;
        }
    }

    async function runAfterUpdate(pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) {
        const startedAt = Date.now();
        try {
            await afterUpdate?.(pullRequests);
        } catch (error) {
            log.warning(`PR list follow-up failed: ${extractErrorMessage(error)}`);
        }
        const elapsed = Date.now() - startedAt;
        if (
            elapsed >
            convertDuration(slowStepThreshold, {
                milliseconds: true,
            }).milliseconds
        ) {
            log.warning(
                `PR list follow-up (review folder cleanup, watch mode) took ${Math.round(elapsed / 1000)}s.`,
            );
        }
    }

    /**
     * Resolves once the list is fetched. `afterUpdate` runs after that on its own chain, so a
     * caller waiting on the list, like opening a PR right after a restart, isn't held up by the
     * review folder cleanup.
     */
    function update() {
        if (!cache.inFlightUpdate) {
            const fetching = fetchIntoCache();
            cache.inFlightUpdate = fetching
                .then(() => undefined)
                .finally(() => {
                    cache.inFlightUpdate = undefined;
                });
            cache.afterUpdates = cache.afterUpdates.then(async () => {
                const pullRequests = await fetching;
                if (pullRequests) {
                    await runAfterUpdate(pullRequests);
                }
            });
        }
        return cache.inFlightUpdate;
    }

    async function runScheduledUpdate() {
        const runCount = cache.runCount;
        await update();
        await cache.afterUpdates;
        if (runCount !== cache.runCount) {
            return;
        } else if (
            !afterUpdate &&
            Date.now() - cache.lastReadAt >
                convertDuration(unreadQueueTimeout, {
                    milliseconds: true,
                }).milliseconds
        ) {
            cache.hasStartedAutoUpdates = false;
            return;
        }
        const costMultiplier = Math.max(1, cache.latestQueryCost / maxQueryCostPerInterval);
        const intervalMs =
            convertDuration(baseUpdateInterval, {
                milliseconds: true,
            }).milliseconds * costMultiplier;
        /**
         * Due at the next multiple of the interval on the clock rather than a full interval from
         * now, so queues on the same interval update together and their searches share calls.
         */
        cache.scheduledUpdate = setTimeout(
            () => {
                void runScheduledUpdate();
            },
            intervalMs - (Date.now() % intervalMs),
        );
    }

    /** The cached list. The first call starts the auto-refresh loop. */
    function read() {
        cache.lastReadAt = Date.now();
        if (!cache.hasStartedAutoUpdates) {
            cache.hasStartedAutoUpdates = true;
            void runScheduledUpdate();
        }
        return snapshot();
    }

    /**
     * Fetches now, or joins the fetch already running, and answers with the result. A fetch that
     * just landed answers instead, so every window refreshing at once costs one GitHub call.
     */
    async function refresh() {
        if (cache.inFlightUpdate || !canReuseForForcedRefresh(cache.fetchStartedAt)) {
            await update();
        }
        return snapshot();
    }

    /** Ends the auto-refresh loop until the next `read`. */
    function stop() {
        clearTimeout(cache.scheduledUpdate);
        cache.scheduledUpdate = undefined;
        cache.hasStartedAutoUpdates = false;
        cache.runCount++;
    }

    return {
        cache,
        update,
        read,
        refresh,
        stop,
    };
}

const reviewQueue = createPrQueue({
    searchQueries: [
        'is:open is:pr archived:false draft:false user-review-requested:@me -assignee:@me',
    ],
    organize: organizeReviewQueue,
    async afterUpdate(pullRequests) {
        await handleDroppedReviewFolders();
        await Promise.all(
            queueHooks.afterReviewUpdate.map(async (listener) => {
                await listener(pullRequests);
            }),
        );
    },
});

const queueHooks: {
    afterReviewUpdate: ReadonlyArray<
        (pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => MaybePromise<void>
    >;
    afterAssigneeUpdate: ReadonlyArray<
        (pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => MaybePromise<void>
    >;
} = {
    afterReviewUpdate: [],
    afterAssigneeUpdate: [],
};

/**
 * Calls `listener` after every update of the review-request list, alongside any earlier listeners.
 * Returns a function that removes it.
 */
export function listenToReviewQueue(
    listener: (pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => MaybePromise<void>,
) {
    queueHooks.afterReviewUpdate = [
        ...queueHooks.afterReviewUpdate,
        listener,
    ];
    return () => {
        queueHooks.afterReviewUpdate = queueHooks.afterReviewUpdate.filter((existing) => {
            return existing !== listener;
        });
    };
}

/**
 * Calls `listener` after every update of the Assignee list, alongside any earlier listeners.
 * Returns a function that removes it.
 */
export function listenToAssigneeQueue(
    listener: (pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) => MaybePromise<void>,
) {
    queueHooks.afterAssigneeUpdate = [
        ...queueHooks.afterAssigneeUpdate,
        listener,
    ];
    return () => {
        queueHooks.afterAssigneeUpdate = queueHooks.afterAssigneeUpdate.filter((existing) => {
            return existing !== listener;
        });
    };
}

/**
 * Review-vir counts the author as the assignee when a PR has none, hence the second search.
 * `review-vir/private-test` holds a test PR that review-vir itself doesn't list.
 */
const assigneeQueue = createPrQueue({
    searchQueries: [
        'is:open is:pr archived:false assignee:@me -repo:review-vir/private-test',
        'is:open is:pr archived:false author:@me no:assignee -repo:review-vir/private-test',
    ],
    organize: organizeAssigneeQueue,
    async afterUpdate(pullRequests) {
        await handleDroppedReviewFolders();
        await Promise.all(
            queueHooks.afterAssigneeUpdate.map(async (listener) => {
                await listener(pullRequests);
            }),
        );
    },
});

/**
 * GitHub's search index lags a review by minutes, so a PR the viewer just approved or rejected can
 * still match `user-review-requested:@me`. The PR's own `viewerLatestReviewRequest` is current, so
 * this drops the stale matches.
 */
function filterAwaitingViewer(pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>>) {
    return pullRequests.filter((pr) => pr.isAwaitingViewerReview);
}

/**
 * Every listed PR, each of which can be opened in a review folder: the ones waiting on the viewer,
 * the ones already reviewed, and the viewer's own.
 */
function listReviewablePrs() {
    return [
        ...reviewQueue.cache.pullRequests,
        ...reviewedQueue.cache.pullRequests,
        ...assigneeQueue.cache.pullRequests,
    ];
}

function listOwedReviewFolders() {
    return [
        ...reviewQueue.cache.pullRequests,
        ...assigneeQueue.cache.pullRequests,
    ].map(toReviewFolder);
}

/** PRs the viewer has reviewed that no longer wait on that review. */
const reviewedQueue = createPrQueue({
    searchQueries: [
        'is:open is:pr archived:false draft:false reviewed-by:@me -user-review-requested:@me -assignee:@me -author:@me',
    ],
    organize: organizeReviewQueue,
});

export function combineReviewerQueues([
    queue,
    reviewed,
    assigned,
]: Readonly<
    [
        ReviewQueue,
        ReviewQueue,
        ReviewQueue,
    ]
>) {
    const staleRequests = queue.pullRequests.filter((pr) => !pr.isAwaitingViewerReview);
    const staleRequestUrls = new Set(staleRequests.map((pr) => pr.url));
    return {
        ...queue,
        pullRequests: [
            ...filterAwaitingViewer(queue.pullRequests),
            ...assigned.pullRequests,
        ],
        reviewedPullRequests: [
            ...staleRequests,
            ...reviewed.pullRequests.filter((pr) => !staleRequestUrls.has(pr.url)),
        ],
        isUpdating: queue.isUpdating || reviewed.isUpdating || assigned.isUpdating,
        error: queue.error || reviewed.error || assigned.error,
    };
}

type PrQueueSnapshot = ReturnType<ReturnType<typeof createPrQueue>['read']>;

/**
 * Statuses come from the server's shared branch store, so a newer answer from a folder's PR lookup
 * shows here too.
 */
async function resolvePrQueue({
    queue,
    reviewer,
}: Readonly<{
    queue: Readonly<PrQueueSnapshot>;
    /** Only the Remote list has these, which it shows alongside `queue`. */
    reviewer?:
        | Readonly<{
              reviewed: Readonly<PrQueueSnapshot>;
              assigned: Readonly<PrQueueSnapshot>;
          }>
        | undefined;
}>) {
    const folders = removeDuplicates(
        [
            queue,
            reviewer?.reviewed,
            reviewer?.assigned,
        ].flatMap((snapshot) => snapshot?.pullRequests.map(toReviewFolder) || []),
    );
    const [
        aiStatusLookup,
        findManualReview,
    ] = await Promise.all([
        readReviewThreadStatusLookup({
            folders,
            origin: ThreadOrigin.Review,
        }),
        folders.length ? readManualReviewStateLookup() : undefined,
    ]);

    function withStatuses({
        pullRequests,
        fetchStartedAt,
        updatedAt,
        getRefreshStatus,
    }: Readonly<PrQueueSnapshot>) {
        return {
            pullRequests: pullRequests.map((pr) => {
                const manualReview = findManualReview?.(pr);
                return {
                    ...pr,
                    isAwaitingViewerReview:
                        pr.isAwaitingViewerReview &&
                        !(
                            manualReview &&
                            !manualReview.isPending &&
                            submittedReviewStatuses[manualReview.status] &&
                            manualReview.lastUpdatedAt > fetchStartedAt
                        ),
                    threadStatus: aiStatusLookup(toReviewFolder(pr)),
                    prStatus: toManualReviewPrStatus({
                        prStatus:
                            readReviewHost().readBranchPrStatus({
                                owner: pr.owner,
                                name: pr.repoName,
                                branchName: pr.branchName,
                                url: pr.url,
                            }) || pr.prStatus,
                        review: manualReview,
                    }),
                };
            }),
            updatedAt,
            ...getRefreshStatus(),
        };
    }

    const shownQueue = withStatuses(queue);
    return reviewer
        ? combineReviewerQueues([
              shownQueue,
              withStatuses(reviewer.reviewed),
              withStatuses(reviewer.assigned),
          ])
        : shownQueue;
}

/**
 * Splits the Assignee list by whether a Build tab folder has the PR's branch checked out. The Local
 * list shows the checked-out ones. The Remote list shows the rest.
 */
async function splitAssignedPrs(assigned: Readonly<PrQueueSnapshot>) {
    const checkouts = await findReviewedCheckouts({
        deps: readReviewHost(),
        branches: assigned.pullRequests,
    });
    return {
        local: {
            ...assigned,
            pullRequests: assigned.pullRequests.filter((_pr, index) => !!checkouts[index]),
        },
        remote: {
            ...assigned,
            pullRequests: assigned.pullRequests.filter((_pr, index) => !checkouts[index]),
        },
    };
}

export async function readReviewQueue() {
    return await resolvePrQueue({
        queue: reviewQueue.read(),
        reviewer: {
            reviewed: reviewedQueue.read(),
            assigned: (await splitAssignedPrs(assigneeQueue.read())).remote,
        },
    });
}

export async function refreshReviewQueue() {
    const [
        queue,
        reviewed,
        assigned,
    ] = await Promise.all([
        reviewQueue.refresh(),
        reviewedQueue.refresh(),
        assigneeQueue.refresh(),
    ]);
    return await resolvePrQueue({
        queue,
        reviewer: {
            reviewed,
            assigned: (await splitAssignedPrs(assigned)).remote,
        },
    });
}

/** Ends every queue's auto-refresh loop. */
export function stopPrQueues() {
    [
        reviewQueue,
        reviewedQueue,
        assigneeQueue,
    ].forEach((queue) => queue.stop());
}

export async function readLocalQueue() {
    return await resolvePrQueue({
        queue: (await splitAssignedPrs(assigneeQueue.read())).local,
    });
}

export async function refreshLocalQueue() {
    return await resolvePrQueue({
        queue: (await splitAssignedPrs(await assigneeQueue.refresh())).local,
    });
}

async function handleDroppedReviewFolders() {
    /** Until every queue has loaded, a folder missing from them may only be in another one. */
    if (
        !reviewQueue.cache.updatedAt ||
        !reviewedQueue.cache.updatedAt ||
        !assigneeQueue.cache.updatedAt
    ) {
        return;
    }
    const paneFolders = await wrapInTry(() => readReviewHost().listPaneFolders(), {
        fallbackValue: [],
    });
    /** Another queue can publish a returning PR while the daemon answers. */
    const queuedFolders = new Set(listReviewablePrs().map(toReviewFolder));
    await killDroppedReviewPanes({
        paneFolders,
        queuedFolders,
    });
    await deleteFinishedReviewFolders({
        queuedFolders,
        owedFolders: new Set(listOwedReviewFolders()),
    });
}

/**
 * Kills the processes of every pane open in a review folder whose PR has left the queue, keeping
 * its tabs. The daemon's pane list includes panes that outlived a server restart.
 */
async function killDroppedReviewPanes({
    paneFolders,
    queuedFolders,
}: Readonly<{
    paneFolders: ReadonlyArray<string>;
    queuedFolders: ReadonlySet<string>;
}>) {
    try {
        const droppedFolders = removeDuplicates(paneFolders).filter((folder) => {
            return (
                doesPathContain({
                    potentialParentPath: manualReviewSkillDir,
                    potentialChildPath: folder,
                }) && !queuedFolders.has(folder)
            );
        });
        await Promise.all(
            droppedFolders.map(async (folder) => {
                await readReviewHost().killFolderPanes({
                    folder,
                });
            }),
        );
    } catch {
        /** An unreachable daemon only delays this to the next queue update. */
    }
}

const reviewFolderCleanupInterval: AnyDuration = {
    hours: 1,
};
const reviewFolderCleanup = {
    lastRunAt: 0,
};

function toReviewFolderKey({
    owner,
    repoName,
    folder,
}: Readonly<Pick<PullRequestRef, 'owner' | 'repoName'> & {folder: string}>) {
    return JSON.stringify([
        owner,
        repoName,
        folder,
    ]);
}

/** Looks up whether the skill's latest record for a checkout was a submitted review. */
export function createPostedReviewLookup(
    entries: ReadonlyArray<Readonly<ListedManualReviewEntry>>,
) {
    const entriesByFolder = Map.groupBy(
        entries.flatMap(({owner, repoName, entry}) => {
            return [
                entry.folder,
                entry.prNumber == undefined
                    ? undefined
                    : toReviewFolder({
                          owner,
                          repoName,
                          number: entry.prNumber,
                      }),
            ]
                .filter(check.isDefined)
                .map((folder) => {
                    return {
                        key: toReviewFolderKey({
                            owner,
                            repoName,
                            folder,
                        }),
                        entry,
                    };
                });
        }),
        ({key}) => key,
    );
    return (folder: Parameters<typeof toReviewFolderKey>[0]) => {
        const latest = entriesByFolder
            .get(toReviewFolderKey(folder))
            ?.reduce((newest, candidate) => {
                return (candidate.entry.lastUpdatedAt ?? 0) > (newest.entry.lastUpdatedAt ?? 0)
                    ? candidate
                    : newest;
            }).entry;
        return !!latest?.status && !latest.isPending && submittedReviewStatuses[latest.status];
    };
}

function readPaneFolderSet() {
    return readReviewHost()
        .listPaneFolders()
        .then((folders) => new Set(folders))
        .catch(() => undefined);
}

/** False when git can't answer, so a folder that can't be checked is kept. */
async function isWorktreeClean(folder: string) {
    return (
        (
            await tryGit(folder, [
                'status',
                '--porcelain',
            ])
        )?.trim() === ''
    );
}

/**
 * Deletes the review folders whose PR is no longer open, and the ones whose review the viewer
 * already posted. Each folder holds a full install, so keeping every reviewed PR's folder until it
 * merges fills the disk. A posted review's folder is kept while the PR waits on the viewer again,
 * while any pane runs in it, or while it has uncommitted changes, which may be review comments that
 * were never posted. A folder is also kept whenever GitHub can't answer for it.
 */
async function deleteFinishedReviewFolders({
    queuedFolders,
    owedFolders,
}: Readonly<{
    /** Every listed PR's folder. A PR can leave every list while still open, as a draft. */
    queuedFolders: ReadonlySet<string>;
    /** The folders of PRs waiting on the viewer's review or assigned to the viewer. */
    owedFolders: ReadonlySet<string>;
}>) {
    const now = Date.now();
    if (
        now - reviewFolderCleanup.lastRunAt <
        convertDuration(reviewFolderCleanupInterval, {
            milliseconds: true,
        }).milliseconds
    ) {
        return;
    }
    reviewFolderCleanup.lastRunAt = now;
    try {
        const reviewFolders = await listReviewFolders();
        if (!reviewFolders.length) {
            return;
        }
        const [
            entries,
            paneFolders,
        ] = await Promise.all([
            readManualReviewFile(manualReviewStatePath)
                .then((file) => {
                    return listManualReviewEntries({
                        file,
                        entryShape: manualReviewEntryShape,
                    });
                })
                .catch(() => []),
            /** Undefined when the daemon can't answer, which keeps every posted review's folder. */
            readPaneFolderSet(),
        ]);
        const hasPostedReview = createPostedReviewLookup(paneFolders ? entries : []);
        /** One PR at a time, so a big backlog doesn't spend the rate limit in a burst. */
        const candidates = (
            await awaitedBlockingMap(reviewFolders, async (reviewFolder) => {
                const folder = toReviewFolder(reviewFolder);
                if (owedFolders.has(folder)) {
                    return [];
                }
                const isPostedReviewIdle =
                    !!paneFolders &&
                    !paneFolders.has(folder) &&
                    hasPostedReview({
                        ...reviewFolder,
                        folder,
                    }) &&
                    (await isWorktreeClean(folder));
                const isFinished =
                    isPostedReviewIdle ||
                    (!queuedFolders.has(folder) && (await isPrClosed(reviewFolder)));
                return isFinished
                    ? [
                          {
                              folder,
                              isPostedReviewIdle,
                          },
                      ]
                    : [];
            })
        ).flat();
        if (!candidates.length) {
            return;
        }
        /** A review pane can open while the scan checks other folders. */
        const currentPaneFolders = candidates.some(({isPostedReviewIdle}) => isPostedReviewIdle)
            ? await readPaneFolderSet()
            : undefined;
        /** A queue can publish new work for a folder while Git or GitHub checks are in progress. */
        const currentOwedFolders = new Set(listOwedReviewFolders());
        const currentQueuedFolders = new Set(listReviewablePrs().map(toReviewFolder));
        const finishedFolders = candidates
            .filter(({folder, isPostedReviewIdle}) => {
                return (
                    !currentOwedFolders.has(folder) &&
                    (isPostedReviewIdle
                        ? !!currentPaneFolders && !currentPaneFolders.has(folder)
                        : !currentQueuedFolders.has(folder))
                );
            })
            .map(({folder}) => folder);
        await Promise.all(finishedFolders.map(deleteReviewFolder));
        await Promise.all(
            finishedFolders.map(async (folder) => {
                await readReviewHost().deleteFolderState(folder);
            }),
        );
        if (finishedFolders.length) {
            log.info(
                [
                    'Deleted review folders whose PR closed or whose review was posted:',
                    ...finishedFolders,
                ].join('\n'),
            );
        }
    } catch (error) {
        log.warning(`Review folder cleanup failed: ${extractErrorMessage(error)}`);
    }
}

async function listSubfolderNames(folder: string) {
    return (
        await readdir(folder, {
            withFileTypes: true,
        }).catch(() => [])
    )
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
}

/** Every `<owner>/<repo>/<PR number>` folder in {@link manualReviewSkillDir}. */
async function listReviewFolders() {
    const owners = await listSubfolderNames(manualReviewSkillDir);
    return (
        await Promise.all(
            owners.map(async (owner) => {
                const repoNames = await listSubfolderNames(join(manualReviewSkillDir, owner));
                return (
                    await Promise.all(
                        repoNames.map(async (repoName) => {
                            return (
                                await listSubfolderNames(
                                    join(manualReviewSkillDir, owner, repoName),
                                )
                            )
                                .filter((name) => /^[1-9]\d*$/.test(name))
                                .map((name) => {
                                    return {
                                        owner,
                                        repoName,
                                        number: Number(name),
                                    };
                                });
                        }),
                    )
                ).flat();
            }),
        )
    ).flat();
}

const prStateResponseShape = defineShape({
    repository: nullableShape({
        pullRequest: nullableShape({
            state: enumShape(RawPrState),
        }),
    }),
});

/** False whenever GitHub can't say, including for a PR it doesn't know. */
async function isPrClosed({owner, repoName, number}: Readonly<PullRequestRef>) {
    try {
        const state = assertWrapValidShape(
            await runGraphql(
                /** `runGraphql` sends every variable as a string, so the number is written in. */
                `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequest(number: ${number}) { state } } }`,
                {
                    owner,
                    name: repoName,
                },
            ),
            prStateResponseShape,
        ).repository?.pullRequest?.state;
        return !!state && state !== RawPrState.Open;
    } catch {
        return false;
    }
}

/**
 * Verdicts that submit a review on GitHub, which ends the viewer's pending review request. The
 * cached list keeps saying the viewer owes a review until its next fetch, so a verdict newer than
 * that fetch takes the PR off the viewer's list right away.
 */
const submittedReviewStatuses: Readonly<Record<ManualReviewStatus, boolean>> = {
    [ManualReviewStatus.Approved]: true,
    [ManualReviewStatus.RequestedChanges]: true,
    [ManualReviewStatus.Commented]: true,
    [ManualReviewStatus.Aborted]: false,
    [ManualReviewStatus.PostFailed]: false,
    [ManualReviewStatus.Started]: false,
};

/** Statuses that become `ReviewStarted` once the manual-review skill starts on the branch. */
const owedReviewStatuses: Readonly<Record<PrStatus, boolean>> = {
    [PrStatus.None]: false,
    [PrStatus.AwaitingReview]: true,
    [PrStatus.ReviewStarted]: false,
    [PrStatus.ReReviewRequested]: true,
    [PrStatus.UnresolvedComments]: false,
    [PrStatus.ChangesRequested]: false,
    [PrStatus.Approved]: false,
    [PrStatus.OthersRequestedChanges]: false,
    [PrStatus.AwaitingOtherReviews]: false,
    [PrStatus.ChecksFailed]: false,
    [PrStatus.ReadyToMerge]: false,
    [PrStatus.Merged]: false,
    [PrStatus.Closed]: false,
};

/**
 * Turns a review the viewer owes into `ReviewStarted` once the manual-review skill has finished
 * setting it up and watch mode is done changing the branch.
 */
export async function applyManualReviewStatus({
    prStatus,
    isWatchModeBusy,
    ...branch
}: Readonly<
    ManualReviewTarget & {
        prStatus: PrStatus;
        /** From watch mode's `isWatchModeBusy` for the branch's checkout. */
        isWatchModeBusy: boolean;
    }
>) {
    if (!owedReviewStatuses[prStatus] || isWatchModeBusy) {
        return prStatus;
    }
    return toManualReviewPrStatus({
        prStatus,
        review: await readManualReviewState(branch),
    });
}

function toManualReviewPrStatus({
    prStatus,
    review,
}: Readonly<{prStatus: PrStatus; review: Readonly<ManualReviewState> | undefined}>) {
    return owedReviewStatuses[prStatus] &&
        review?.status === ManualReviewStatus.Started &&
        !review.isPending
        ? PrStatus.ReviewStarted
        : prStatus;
}

/**
 * Closes the editor window the manual-review skill recorded for the branch's review, without
 * waiting for the skill to post the verdict.
 */
export async function closeReviewWindow(branch: Readonly<PullRequestBranch>) {
    const folder = (await readManualReviewEntry(branch))?.folder;
    if (closeEditorWindow && folder) {
        await closeEditorWindow({
            folder,
        });
    }
}

/**
 * Closes the editor window a review was read in once the skill posts its approval or change
 * request, whether the Review tab's buttons or a terminal asked for it. Verdicts already posted
 * when the server starts are left alone.
 */
export function startPostedVerdictWatch() {
    if (!closeEditorWindow) {
        return () => {};
    }
    const closeWindow = closeEditorWindow;
    return listenToManualReviewState(async (changedEntries) => {
        const folders = changedEntries.flatMap(({owner, repoName, entry}) => {
            if (entry.isPending || !entry.status || !postedVerdictStatuses[entry.status]) {
                return [];
            } else if (
                entry.folder &&
                doesPathContain({
                    potentialParentPath: manualReviewSkillDir,
                    potentialChildPath: entry.folder,
                })
            ) {
                return [
                    entry.folder,
                ];
            } else {
                return entry.prNumber
                    ? [
                          toReviewFolder({
                              owner,
                              repoName,
                              number: entry.prNumber,
                          }),
                      ]
                    : [];
            }
        });
        await Promise.all(
            folders.map(async (folder) => {
                try {
                    await closeWindow({
                        folder,
                    });
                } catch (error) {
                    log.warning(
                        `Failed to close the editor window for ${folder}: ${extractErrorMessage(error)}`,
                    );
                }
            }),
        );
    });
}

/**
 * Creates the folder a queued PR is reviewed in, if it's missing, and answers with it. Waits for
 * the first fetch when GitHub hasn't been queried yet, so a reloaded review URL still resolves.
 */
export async function resolveReviewFolder({
    owner,
    repoName,
    number,
    createFolder,
}: Readonly<
    PullRequestRef & {
        createFolder: boolean;
    }
>) {
    function isRequestedPr(pr: Readonly<ReviewQueuePr>) {
        return pr.owner === owner && pr.repoName === repoName && pr.number === number;
    }
    if (!listReviewablePrs().some(isRequestedPr)) {
        const startedAt = Date.now();
        await Promise.all(
            [
                reviewQueue,
                reviewedQueue,
                assigneeQueue,
            ]
                .filter((queue) => !queue.cache.updatedAt)
                .map(async (queue) => await queue.update()),
        );
        const elapsed = Date.now() - startedAt;
        if (
            elapsed >
            convertDuration(slowStepThreshold, {
                milliseconds: true,
            }).milliseconds
        ) {
            log.warning(
                `Opening ${owner}/${repoName}#${number} waited ${Math.round(elapsed / 1000)}s for the PR lists to load.`,
            );
        }
    }
    const pullRequest = listReviewablePrs().find(isRequestedPr);
    if (!pullRequest?.branchName) {
        throw new Error(`${owner}/${repoName}#${number} isn't in your Review or Assignee queue.`);
    }
    const folder = toReviewFolder(pullRequest);
    if (
        !doesPathContain({
            potentialParentPath: manualReviewSkillDir,
            potentialChildPath: folder,
        })
    ) {
        throw new Error(
            `${owner}/${repoName}#${number} doesn't name a folder inside ${manualReviewSkillDir}.`,
        );
    }
    if (createFolder) {
        await mkdir(folder, {
            recursive: true,
        });
    }
    return {
        folder,
        pullRequest,
        review: await readManualReviewState(pullRequest),
    };
}

/**
 * Each `first:` multiplies into GitHub's GraphQL cost calculation, so these cover a large review
 * without paying for the pathological case.
 */
const maxReviewPrThreads = 100;
const maxReviewPrThreadComments = 50;
const maxReviewPrReviews = 100;

/**
 * `runGraphql` sends every variable as a string, and GitHub won't coerce a string into an `Int!`
 * variable, so the PR number is written into the document instead.
 */
function assertPrNumber(number: number) {
    if (!Number.isSafeInteger(number) || number < 1) {
        throw new Error(`"${number}" isn't a PR number.`);
    }
}

function createReviewPrGraphql(number: number) {
    assertPrNumber(number);
    return [
        'query($owner: String!, $name: String!) {',
        '  viewer { login avatarUrl }',
        '  repository(owner: $owner, name: $name) {',
        `    pullRequest(number: ${number}) {`,
        '      title titleHTML url bodyHTML headRefName updatedAt',
        '      assignees(first: 10) { nodes { login } }',
        `      reviewThreads(first: ${maxReviewPrThreads}) {`,
        '        nodes {',
        '          id path line subjectType isResolved isOutdated viewerCanResolve viewerCanUnresolve',
        `          comments(first: ${maxReviewPrThreadComments}) { nodes { ${commentFields} diffHunk } }`,
        '        }',
        '      }',
        `      reviews(last: ${maxReviewPrReviews}) { ${reviewPageFields} }`,
        `      timelineItems(last: ${maxReviewPrReviews}, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { id createdAt actor { login avatarUrl } requestedReviewer { ... on User { login } } } } }`,
        `      commits: timelineItems(last: ${maxReviewPrReviews}, itemTypes: [PULL_REQUEST_COMMIT]) { nodes { ... on PullRequestCommit { id commit { abbreviatedOid committedDate author { avatarUrl user { login } } } } } }`,
        `      forcePushes: timelineItems(last: ${maxReviewPrReviews}, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) { nodes { ... on HeadRefForcePushedEvent { id createdAt actor { login avatarUrl } afterCommit { abbreviatedOid } } } }`,
        `      reviewRequests(first: ${maxReviewPrReviews}) { nodes { ${reviewRequestFields} } }`,
        `      latestOpinionatedReviews(first: ${maxReviewPrReviews}) { nodes { ${reviewFields} } }`,
        '    }',
        '  }',
        '}',
    ].join('\n');
}

const reviewPageFields = `pageInfo { hasPreviousPage startCursor } nodes { ${reviewFields} }`;

function createOlderReviewsGraphql(number: number) {
    assertPrNumber(number);
    return [
        'query($owner: String!, $name: String!, $before: String!) {',
        '  repository(owner: $owner, name: $name) {',
        `    pullRequest(number: ${number}) {`,
        `      reviews(last: ${maxReviewPrReviews}, before: $before) { ${reviewPageFields} }`,
        '    }',
        '  }',
        '}',
    ].join('\n');
}

const rawReviewPageShape = defineShape({
    pageInfo: {
        hasPreviousPage: false,
        startCursor: nullableShape(''),
    },
    nodes: [
        rawReviewShape,
    ],
});

const olderReviewsPageShape = defineShape({
    repository: nullableShape({
        pullRequest: nullableShape({
            reviews: rawReviewPageShape,
        }),
    }),
});

/**
 * Review pages from newest to oldest, with each page's reviews in chronological order. Each inline
 * comment posted on its own is a review, so a long-running PR passes one page.
 */
async function* fetchReviewPages({
    owner,
    repoName,
    number,
    page,
}: Readonly<
    PullRequestRef & {
        page: Readonly<typeof rawReviewPageShape.runtimeType>;
    }
>) {
    let pageInfo = page.pageInfo;
    let seenCursors: ReadonlyArray<string> = [];
    yield page.nodes;
    while (pageInfo.hasPreviousPage) {
        const cursor = pageInfo.startCursor;
        if (!cursor || seenCursors.includes(cursor)) {
            throw new Error(
                'The GitHub cursor for the previous page of PR reviews is missing or repeated.',
            );
        }
        const previousPage = assertWrapValidShape(
            await runGraphql(createOlderReviewsGraphql(number), {
                owner,
                name: repoName,
                before: cursor,
            }),
            olderReviewsPageShape,
        ).repository?.pullRequest?.reviews;
        if (!previousPage) {
            throw new Error(`GitHub has no ${owner}/${repoName}#${number}.`);
        }
        seenCursors = [
            ...seenCursors,
            cursor,
        ];
        pageInfo = previousPage.pageInfo;
        yield previousPage.nodes;
    }
}

const rawReviewRequestedEventShape = defineShape({
    id: '',
    createdAt: '',
    actor: nullableShape({
        login: '',
        avatarUrl: '',
    }),
    /** Has no `login` when a team was requested. */
    requestedReviewer: nullableShape({
        login: optionalShape(''),
    }),
});

/**
 * A `ReviewRequestedEvent`.
 *
 * Exported for tests.
 */
export type RawReviewRequestedEvent = typeof rawReviewRequestedEventShape.runtimeType;

const reviewPrUpdatedAtPageShape = defineShape({
    repository: nullableShape({
        pullRequest: nullableShape({
            updatedAt: '',
        }),
    }),
});

const reviewPrPageShape = defineShape({
    viewer: {
        login: '',
        avatarUrl: '',
    },
    repository: nullableShape({
        pullRequest: nullableShape({
            title: '',
            titleHTML: '',
            url: '',
            bodyHTML: '',
            headRefName: '',
            updatedAt: '',
            assignees: {
                nodes: [
                    {
                        login: '',
                    },
                ],
            },
            reviewThreads: {
                nodes: [
                    defineShape({
                        ...rawThreadFields,
                        subjectType: enumShape(RawThreadSubjectType),
                    }),
                ],
            },
            reviews: rawReviewPageShape,
            timelineItems: {
                nodes: [
                    rawReviewRequestedEventShape,
                ],
            },
            commits: {
                nodes: [
                    {
                        id: '',
                        commit: {
                            abbreviatedOid: '',
                            committedDate: '',
                            author: nullableShape({
                                avatarUrl: '',
                                /** Missing when the commit's email matches no GitHub account. */
                                user: nullableShape({
                                    login: '',
                                }),
                            }),
                        },
                    },
                ],
            },
            forcePushes: {
                nodes: [
                    {
                        id: '',
                        createdAt: '',
                        actor: nullableShape({
                            login: '',
                            avatarUrl: '',
                        }),
                        afterCommit: nullableShape({
                            abbreviatedOid: '',
                        }),
                    },
                ],
            },
            reviewRequests: {
                nodes: [
                    rawReviewRequestShape,
                ],
            },
            latestOpinionatedReviews: {
                nodes: [
                    rawReviewShape,
                ],
            },
        }),
    }),
});

/** Exported for tests. */
export function toReviewers({
    requests,
    verdicts,
}: Readonly<{
    requests: ReadonlyArray<Readonly<GitHubReviewRequest>>;
    verdicts: ReadonlyArray<Readonly<GitHubReview>>;
}>) {
    const requested = requests.map((request) => {
        return {
            login: request.reviewer,
            avatarUrl: request.reviewerAvatarUrl,
            state: GitHubReviewState.Pending,
        };
    });
    const requestedLogins = new Set(requested.map(({login}) => login));
    const reviewed = verdicts
        .filter((verdict) => !requestedLogins.has(verdict.author))
        .map((verdict) => {
            return {
                login: verdict.author,
                avatarUrl: verdict.authorAvatarUrl,
                state: verdict.state,
            };
        });
    return [
        ...requested,
        ...reviewed,
    ].toSorted((a, b) => a.login.localeCompare(b.login));
}

/** Exported for tests. */
export function toViewerReviewRequests({
    events,
    login,
}: Readonly<{
    events: ReadonlyArray<Readonly<RawReviewRequestedEvent>>;
    login: string;
}>) {
    return events
        .filter((event) => event.requestedReviewer?.login === login)
        .map((event, index) => {
            return {
                id: event.id,
                requester: event.actor?.login || '',
                requesterAvatarUrl: event.actor?.avatarUrl || '',
                createdAt: event.createdAt,
                isReRequest: index > 0,
            };
        });
}

/**
 * The PR's full detail, with when GitHub last changed the PR and when this fetch started, which
 * {@link refreshReviewPr} compares against later.
 */
async function fetchReviewPr({owner, repoName, number}: Readonly<PullRequestRef>): Promise<{
    reviewPr: ReviewPr;
    updatedAt: string;
    startedAt: number;
}> {
    const startedAt = Date.now();
    const page = assertWrapValidShape(
        await runGraphql(createReviewPrGraphql(number), {
            owner,
            name: repoName,
        }),
        reviewPrPageShape,
    );
    const pullRequest = page.repository?.pullRequest;
    if (!pullRequest) {
        throw new Error(`GitHub has no ${owner}/${repoName}#${number}.`);
    }
    const isViewerAssigned = pullRequest.assignees.nodes.some((assignee) => {
        return assignee.login === page.viewer.login;
    });
    return {
        updatedAt: pullRequest.updatedAt,
        startedAt,
        reviewPr: {
            reviewers: toReviewers({
                requests: toReviewRequests(pullRequest.reviewRequests.nodes),
                verdicts: pullRequest.latestOpinionatedReviews.nodes.map(toReview),
            }),
            viewer: {
                login: page.viewer.login,
                avatarUrl: page.viewer.avatarUrl,
            },
            title: pullRequest.title,
            titleHtml: pullRequest.titleHTML,
            url: pullRequest.url,
            bodyHtml: pullRequest.bodyHTML,
            branchName: pullRequest.headRefName,
            threads: (
                await addReactionGroups({
                    threads: pullRequest.reviewThreads.nodes.filter((rawThread) => {
                        return (
                            (!rawThread.isResolved &&
                                (isViewerAssigned ||
                                    rawThread.comments.nodes.some((comment) => {
                                        return mentionsAny({
                                            body: comment.body,
                                            logins: [
                                                page.viewer.login,
                                            ],
                                        });
                                    }))) ||
                            rawThread.comments.nodes[0]?.author?.login === page.viewer.login
                        );
                    }),
                    comments: [],
                })
            ).threads.map((rawThread) => {
                const thread = toThread(rawThread);
                /** A file-level thread has no line to excerpt, and github.com shows it without one. */
                return rawThread.subjectType === RawThreadSubjectType.File
                    ? {
                          ...thread,
                          diffHunk: '',
                      }
                    : thread;
            }),
            reviews: (
                await fromAsyncIterable(
                    fetchReviewPages({
                        owner,
                        repoName,
                        number,
                        page: pullRequest.reviews,
                    }),
                )
            )
                .toReversed()
                .flat()
                .filter((rawReview) => {
                    return (
                        rawReview.author?.login === page.viewer.login ||
                        rawReview.state === RawReviewState.Approved
                    );
                })
                .map(toReview)
                .filter((review) => {
                    /**
                     * Every inline comment or reply posted on its own lands in a body-less
                     * "commented" review, which would only repeat the thread it belongs to. An
                     * unsubmitted review isn't one yet.
                     */
                    return (
                        review.state !== GitHubReviewState.Pending &&
                        (!!review.body || review.state !== GitHubReviewState.Commented)
                    );
                }),
            reviewRequests: toViewerReviewRequests({
                events: pullRequest.timelineItems.nodes,
                login: page.viewer.login,
            }),
            pushes: [
                ...pullRequest.commits.nodes.map((item) => {
                    return {
                        id: item.id,
                        pusher: item.commit.author?.user?.login || '',
                        pusherAvatarUrl: item.commit.author?.avatarUrl || '',
                        createdAt: item.commit.committedDate,
                        isForcePush: false,
                        commitHash: item.commit.abbreviatedOid,
                    };
                }),
                ...pullRequest.forcePushes.nodes.map((event) => {
                    return {
                        id: event.id,
                        pusher: event.actor?.login || '',
                        pusherAvatarUrl: event.actor?.avatarUrl || '',
                        createdAt: event.createdAt,
                        isForcePush: true,
                        commitHash: event.afterCommit?.abbreviatedOid || '',
                    };
                }),
            ].toSorted((first, second) => first.createdAt.localeCompare(second.createdAt)),
            fetchedAt: Date.now(),
        },
    };
}

/**
 * Answers a forced refresh with the previous fetch when GitHub reports no change to the PR since,
 * which costs far fewer rate-limit points than the full query. A full fetch still runs now and then
 * in case an edit left `updatedAt` alone, and always after this server writes to GitHub.
 */
async function refreshReviewPr({
    owner,
    repoName,
    number,
    previous,
}: Readonly<
    PullRequestRef & {
        previous: Promise<Awaited<ReturnType<typeof fetchReviewPr>>> | undefined;
    }
>) {
    const previousFetch = await previous?.catch(() => undefined);
    if (
        !previousFetch ||
        !isAfterLastGitHubWrite(previousFetch.startedAt) ||
        Date.now() - previousFetch.startedAt >=
            convertDuration(
                {
                    minutes: 5,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
    ) {
        return await fetchReviewPr({
            owner,
            repoName,
            number,
        });
    }
    assertPrNumber(number);
    const updatedAt = assertWrapValidShape(
        await runGraphql(
            [
                'query($owner: String!, $name: String!) {',
                `  repository(owner: $owner, name: $name) { pullRequest(number: ${number}) { updatedAt } }`,
                '}',
            ].join('\n'),
            {
                owner,
                name: repoName,
            },
        ),
        reviewPrUpdatedAtPageShape,
    ).repository?.pullRequest?.updatedAt;
    return updatedAt === previousFetch.updatedAt
        ? previousFetch
        : await fetchReviewPr({
              owner,
              repoName,
              number,
          });
}

type ReviewPrFetch = Awaited<ReturnType<typeof refreshReviewPr>>;

type ReviewPrCacheEntry = {
    number: number;
    fetching: DeferredPromise<ReviewPrFetch>;
    startedAt: number;
};

/** Each branch's latest PR fetch, by `owner/repo>branch`, shared by the Build and Review tabs. */
const reviewPrCache = new Map<string, ReviewPrCacheEntry>();

/** A failed fetch's predecessor, even if another fetch has already replaced it in the cache. */
const failedReviewPrFallbacks = new WeakMap<ReviewPrCacheEntry, ReviewPrCacheEntry | undefined>();

/**
 * `forceRefresh` shares a pending fetch as long as it started after the last GitHub write.
 * Completed fetches use {@link canReuseForForcedRefresh}. A failed refresh falls back to an earlier
 * fetch that hasn't failed.
 */
export async function readReviewPr({
    owner,
    repoName,
    number,
    branchName,
    forceRefresh,
}: Readonly<
    PullRequestRef & {
        branchName: string;
        forceRefresh: boolean;
    }
>) {
    const cacheKey = `${owner.toLowerCase()}/${repoName.toLowerCase()}>${branchName}`;
    const cached = reviewPrCache.get(cacheKey);
    if (
        cached?.number === number &&
        (!forceRefresh || canReuseForForcedRefresh(cached.startedAt, !cached.fetching.isSettled))
    ) {
        return (await cached.fetching.promise).reviewPr;
    }
    const entry = {
        number,
        fetching: new DeferredPromise<ReviewPrFetch>(),
        startedAt: Date.now(),
    };
    reviewPrCache.set(cacheKey, entry);
    refreshReviewPr({
        owner,
        repoName,
        number,
        previous: cached?.number === number ? cached.fetching.promise : undefined,
    }).then(entry.fetching.resolve, (error: unknown) => {
        failedReviewPrFallbacks.set(entry, cached);
        if (reviewPrCache.get(cacheKey) === entry) {
            let fallback = cached;
            while (fallback && failedReviewPrFallbacks.has(fallback)) {
                fallback = failedReviewPrFallbacks.get(fallback);
            }
            if (fallback) {
                reviewPrCache.set(cacheKey, fallback);
            } else {
                reviewPrCache.delete(cacheKey);
            }
        }
        entry.fetching.reject(error);
    });
    return (await entry.fetching.promise).reviewPr;
}

/** Recursive, so the return type can't be inferred. */
async function fetchSearchPages({
    searchQuery,
    seenCursors = [],
}: Readonly<{
    searchQuery: string;
    seenCursors?: ReadonlyArray<string> | undefined;
}>): Promise<SearchPage[]> {
    const afterCursor = seenCursors.at(-1);
    const page = afterCursor
        ? assertWrapValidShape(
              await runGraphql(searchGraphql, {
                  searchQuery,
                  afterCursor,
              }),
              searchPageShape,
          )
        : await fetchFirstSearchPage(searchQuery);
    if (!page.search.pageInfo.hasNextPage || seenCursors.length + 1 >= maxSearchPages) {
        return [
            page,
        ];
    }
    const cursor = page.search.pageInfo.endCursor;
    if (!cursor || seenCursors.includes(cursor)) {
        throw new Error(
            'The GitHub cursor for the next page of the PR list is missing or repeated.',
        );
    }
    return [
        page,
        ...(await fetchSearchPages({
            searchQuery,
            seenCursors: [
                ...seenCursors,
                cursor,
            ],
        })),
    ];
}

/**
 * Port of review-vir's Reviewer list ordering (`@review-vir/adapter-core`
 * `organize-pull-requests.ts` and `@review-vir/github-adapter` `parse-github-data.ts`). The search
 * query already did its filtering, except that a PR whose review by the viewer was dismissed
 * without a new request isn't listed here although review-vir lists it. Change it alongside
 * review-vir, or the two lists drift.
 */
export function organizeReviewQueue({
    prs,
    login,
    trustedBotLogins,
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    login: string;
    trustedBotLogins: ReadonlyArray<string>;
}>) {
    const sortNumbersByPr = new Map<Readonly<RawReviewPr>, number>();
    return organizePrs({
        prs,
        login,
        trustedBotLogins,
        sortNumber(pr) {
            return getOrSetFromMap(sortNumbersByPr, pr, () => reviewerSortNumber(pr, login));
        },
    });
}

/**
 * Port of review-vir's Assignee list ordering, from the same files as {@link organizeReviewQueue}.
 * Review-vir never counts an assigned PR as needing the viewer's review, so of its sort bonuses
 * only the draft one applies.
 */
export function organizeAssigneeQueue({
    prs,
    login,
    trustedBotLogins,
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    login: string;
    trustedBotLogins: ReadonlyArray<string>;
}>) {
    return organizePrs({
        prs,
        login,
        trustedBotLogins,
        sortNumber(pr) {
            return pr.isDraft ? 0 : 10_000;
        },
    });
}

/** PR URLs already logged for an unsafe branch name, so each is only logged once. */
const loggedUnsafeBranchPrUrls = new Set<string>();

function organizePrs({
    prs,
    login,
    trustedBotLogins,
    sortNumber,
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    login: string;
    trustedBotLogins: ReadonlyArray<string>;
    sortNumber: (pr: Readonly<RawReviewPr>) => number;
}>): ReviewQueuePr[] {
    const safePrs = prs.filter((pr) => {
        const branchName = pr.headRef?.name || '';
        if (!branchName || isSafeBranchName(branchName)) {
            return true;
        }
        if (!loggedUnsafeBranchPrUrls.has(pr.url)) {
            loggedUnsafeBranchPrUrls.add(pr.url);
            log.warning(
                `Leaving ${pr.url} out of the queue: unsafe branch name ${JSON.stringify(branchName)}.`,
            );
        }
        return false;
    });
    const prsByOwner = Map.groupBy(safePrs, (pr) => pr.baseRepository.owner.login);

    return [...prsByOwner.keys()].toSorted().flatMap((owner) => {
        return flattenDepthFirst(
            chainPrs({
                prs: assertWrap.isDefined(prsByOwner.get(owner)),
                sortNumber,
            }),
        ).map(({pr, chainDepth}): ReviewQueuePr => {
            return {
                owner,
                repoName: pr.baseRepository.name,
                number: pr.number,
                title: pr.title,
                titleHtml: pr.titleHTML,
                url: pr.url,
                bodyHtml: pr.bodyHTML,
                branchName: pr.headRef?.name || '',
                baseBranchName: pr.baseRef?.name || '',
                headSha: pr.headRefOid,
                isDraft: pr.isDraft,
                chainDepth,
                prStatus: toOpenPrStatus(pr),
                isViewerAuthor: !!login && pr.author?.login === login,
                isAwaitingViewerReview: !!pr.viewerLatestReviewRequest,
                hasViewerReviewed: latestReviewTime(pr) != undefined,
                threadStatus: PaneStatus.None,
                author: pr.author?.login || '',
                authorAvatarUrl: pr.author?.avatarUrl || '',
                isAuthorTrusted:
                    collaboratorAssociations[pr.authorAssociation] ||
                    isTrustedBot({
                        author: pr.author,
                        trustedBotLogins,
                    }),
                assignees: assigneesOf(pr).map((user) => {
                    return {
                        login: user.login,
                        avatarUrl: user.avatarUrl,
                    };
                }),
            };
        });
    });
}

/** Review-vir counts the author as the assignee when a PR has none. */
function assigneesOf(pr: Readonly<RawReviewPr>) {
    return pr.assignees.nodes.length
        ? pr.assignees.nodes
        : pr.author
          ? [
                pr.author,
            ]
          : [];
}

/** Review-vir's `parseDescriptionUsers`, which reads `bodyText`, not the markdown body. */
function parseDescriptionUsers({
    bodyText,
    triggerText,
}: Readonly<{
    bodyText: string;
    triggerText: string;
}>) {
    const match = new RegExp(String.raw`${triggerText}s?\W+((?:@[^@]+)+)(?:\n\n|$|\n#)`, 'i').exec(
        bodyText,
    )?.[1];
    const restrictedMatch = match ? /((?:@[\w-]+[^\w@]*)+)/.exec(match)?.[1] : undefined;
    return Array.from(restrictedMatch?.matchAll(/@[\w-]+/g) || []).map((tag) => tag[0].slice(1));
}

function reviewerSortNumber(pr: Readonly<RawReviewPr>, login: string) {
    const isPrimaryReviewer = parseDescriptionUsers({
        bodyText: pr.bodyText,
        triggerText: 'primary reviewer',
    }).includes(login);
    const isCodeOwner = (
        parseInsertedCodeOwners(pr.body) ??
        parseDescriptionUsers({
            bodyText: pr.bodyText,
            triggerText: 'code owner',
        })
    ).includes(login);

    return (isPrimaryReviewer ? 100 : 0) + (isCodeOwner ? 10 : 0);
}

function readyForReviewTime(pr: Readonly<RawReviewPr>) {
    return Date.parse(pr.timelineItems.nodes[0]?.createdAt || pr.createdAt);
}

function latestReviewTime(pr: Readonly<RawReviewPr>) {
    return pr.viewerLatestReview?.submittedAt
        ? Date.parse(pr.viewerLatestReview.submittedAt)
        : undefined;
}

/** PRs the viewer never reviewed sort first, then the ones they reviewed longest ago. */
function compareLatestReviews({
    a,
    b,
}: Readonly<{
    a: Readonly<RawReviewPr>;
    b: Readonly<RawReviewPr>;
}>) {
    const aReview = latestReviewTime(a);
    const bReview = latestReviewTime(b);
    if (aReview == undefined || bReview == undefined) {
        return (aReview == undefined ? 0 : 1) - (bReview == undefined ? 0 : 1);
    }
    return aReview - bReview;
}

function headKey(pr: Readonly<RawReviewPr>) {
    return [
        pr.headRepository?.owner.login,
        pr.headRepository?.name,
        pr.headRef?.name,
    ].join('/');
}

function baseKey(pr: Readonly<RawReviewPr>) {
    return [
        pr.baseRepository.owner.login,
        pr.baseRepository.name,
        pr.baseRef?.name,
    ].join('/');
}

/**
 * Review-vir's `createChainedPullRequests`: a PR whose base branch is another listed PR's head
 * nests under it. A PR is taken off the top level whenever any listed PR shares its base as a head,
 * even when that PR targets its own head and so can't be a parent, which hides the child entirely.
 * That matches review-vir, which drops the same PRs.
 */
function chainPrs({
    prs,
    sortNumber,
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    sortNumber: (pr: Readonly<RawReviewPr>) => number;
}>) {
    const headKeys = new Set(prs.map(headKey));
    const prsByBase = groupArrayBy(prs, baseKey);

    /**
     * Two PRs from the same head branch can each be the other's parent through a third PR, so a PR
     * already in the chain above isn't nested again.
     *
     * Recursive, so the return type can't be inferred.
     */
    function toChained(pr: Readonly<RawReviewPr>, ancestorUrls: ReadonlyArray<string>): ChainedPr {
        const chainUrls = [
            ...ancestorUrls,
            pr.url,
        ];
        return {
            pr,
            children:
                pr.headRef?.name === pr.baseRef?.name
                    ? []
                    : (prsByBase[headKey(pr)] || [])
                          .filter((child) => !chainUrls.includes(child.url))
                          .map((child) => toChained(child, chainUrls)),
        };
    }

    return prs
        .filter((pr) => !headKeys.has(baseKey(pr)))
        .map((pr) => toChained(pr, []))
        .sort((a, b) => {
            const reviewOrder = compareLatestReviews({
                a: a.pr,
                b: b.pr,
            });
            if (reviewOrder) {
                return reviewOrder;
            }
            const aTime = readyForReviewTime(a.pr);
            const bTime = readyForReviewTime(b.pr);
            const bTimeOrder = bTime > aTime ? 1 : aTime > bTime ? -1 : 0;
            return sortNumber(b.pr) - (sortNumber(a.pr) + bTimeOrder);
        });
}

/** Recursive, so the return type can't be inferred. */
function flattenDepthFirst(
    chained: ReadonlyArray<ChainedPr>,
    chainDepth = 0,
): {
    pr: Readonly<RawReviewPr>;
    chainDepth: number;
}[] {
    return chained.flatMap((entry) => {
        return [
            {
                pr: entry.pr,
                chainDepth,
            },
            ...flattenDepthFirst(entry.children, chainDepth + 1),
        ];
    });
}

/**
 * Runs the first review init command found in a PR's review folder: the user's command for the PR's
 * repo, then the nearest folder settings file's, then the user's global one.
 */
export async function runReviewInitCmd({owner, repoName, number}: Readonly<PullRequestRef>) {
    const [
        reviewFolder,
        settings,
    ] = await Promise.all([
        resolveReviewFolder({
            owner,
            repoName,
            number,
            createFolder: false,
        }),
        readReviewHost()
            .loadSettings()
            .catch(() => undefined),
    ]);
    if (!settings) {
        return;
    }
    const command =
        settings.review.repos.find((repo) => {
            return repo.owner === owner && repo.repoName === repoName;
        })?.initCmd ||
        findNearestFolderSetting(
            await readReviewHost().loadFolderSettings(reviewFolder.folder),
            (folderSettings) => folderSettings.review?.initCmd,
        ) ||
        settings.review.initCmd;
    if (
        command &&
        !(await readReviewHost().runInIdleFolderShell({
            folder: reviewFolder.folder,
            command,
        }))
    ) {
        log.warning(
            `Not running the review init command in ${reviewFolder.folder}: its shell tab is running something.`,
        );
    }
}
