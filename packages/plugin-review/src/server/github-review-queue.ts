// cspell:words unresolve

import {
    addOpenPrDetails,
    collaboratorAssociations,
    findNearestFolderSetting,
    finishedPrStatuses,
    GitHubReviewState,
    isOwedReviewStatus,
    ManualReviewStatus,
    PaneStatus,
    parseInsertedCodeOwners,
    PrReviewNotReadyReason,
    PrStatus,
    RawActorType,
    RawAuthorAssociation,
    RawCheckResult,
    RawMergeState,
    RawPrState,
    RawReviewDecision,
    rawReviewRequestNodeShape,
    RawReviewState,
    RawThreadSubjectType,
    reviewPrShape,
    summarizeAwaitedReviewers,
    toOpenPrStatus,
    type GitHubReview,
    type GitHubReviewRequest,
    type ManualReviewState,
    type PluginCallRequest,
    type PullRequestRef,
    type ReviewPr,
    type ReviewQueue,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {type PrStatusOverride} from '@agent-storm/core/server';
import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    awaitedBlockingMap,
    DeferredPromise,
    extractErrorMessage,
    filterMap,
    getOrSetFromMap,
    log,
    PromiseQueue,
    removeDuplicates,
    wait,
    wrapInTry,
    type MaybePromise,
    type SelectFrom,
} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {isFolderTrusted, manualReviewSkillDir, packGraphqlParts} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {randomUUID} from 'node:crypto';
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
import {type ManualReviewTarget, type reviewApi} from '../review-api.js';
import {isSafeBranchName} from './branch-name.js';
import {
    addReactionGroups,
    canReuseForForcedRefresh,
    commentFields,
    createPrFetchFailureHandler,
    GitHubGatewayError,
    isAfterLastGitHubWrite,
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
    folderReviewStatuses,
    isReviewRunning,
    readManualReviewEntry,
    readManualReviewState,
    readManualReviewStateLookup,
    toReviewFolder,
    updateManualReviewEntry,
} from './manual-review-state.js';
import {createPrCacheFile} from './pr-cache-file.js';
import {isWritingReviewExplanations} from './review-explanations.js';
import {deleteReviewFolder} from './review-folders.js';
import {readReviewHost} from './review-host.js';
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
    /** Search can still match `is:open` for a while after the PR merges or closes. */
    state: enumShape(RawPrState),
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
    reviewRequests: {
        totalCount: 0,
        nodes: optionalShape(
            [
                rawReviewRequestNodeShape,
            ],
            {
                alsoUndefined: true,
            },
        ),
    },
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

const userFields = 'login avatarUrl';

/** Large search batches have returned gateway errors even within the one-point budget. */
const searchPageSize = 25;
const reducedContinuationPageSize = 20;
const searchListsPerPr = 4;
const maxRequestsPerSearchGroup = 1 + searchListsPerPr * searchPageSize;

/** What a search page reads, inside its `search` field. */
const searchPageFields = [
    '    pageInfo { endCursor hasNextPage }',
    '    nodes {',
    '      ... on PullRequest {',
    '        number url title titleHTML body bodyHTML bodyText createdAt isDraft state reviewDecision mergeStateStatus viewerDidAuthor authorAssociation headRefOid',
    '        viewerLatestReview { submittedAt }',
    '        viewerLatestReviewRequest { id }',
    /** Only the count: listing the requested reviewers would add a nested list to every PR. */
    '        reviewRequests { totalCount }',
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

function buildNextSearchPageGraphql(pageSize: number) {
    return [
        'query($afterCursor: String!, $searchQuery: String!) {',
        '  viewer { login }',
        '  rateLimit { cost }',
        `  search(first: ${pageSize}, after: $afterCursor, query: $searchQuery, type: ISSUE) {`,
        searchPageFields,
        '  }',
        '}',
    ].join('\n');
}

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
const maxSearchMatches = 370;

/** Each search's match count at its last fetch, which sizes the first page of its next one. */
const matchCountBySearch = new Map<string, number>();
const firstPageLimitsBySearch = new Map<string, number>();
const searchesWithReducedContinuationPages = new Set<string>();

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

const gitHubPollingPausedMessage = 'GitHub polling is paused.';

/** Lets a rate-limit response pause the other Review polls before they reach GitHub. */
const reviewPollingQueries = new PromiseQueue();

function runReviewPollingQuery(query: string, variables: Readonly<Record<string, string>>) {
    return reviewPollingQueries.add(async () => {
        return await runGraphql(query, variables, readReviewHost());
    });
}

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

/** Starts first pages together when their nested lists fit the request limit. */
function fetchFirstSearchPages(searchQueries: ReadonlyArray<string>) {
    const groups = packGraphqlParts({
        parts: removeDuplicates(searchQueries).map((searchQuery) => {
            return {
                searchQuery,
                pageSize: Math.min(
                    firstPageLimitsBySearch.get(searchQuery) ?? searchPageSize,
                    (matchCountBySearch.get(searchQuery) ?? searchPageSize) + newMatchAllowance,
                ),
            };
        }),
        maxRequestsPerGroup: maxRequestsPerSearchGroup,
        countRequests(part) {
            /** Other aliases could make the combined request just as expensive after a failure. */
            return firstPageLimitsBySearch.has(part.searchQuery)
                ? maxRequestsPerSearchGroup
                : 1 + searchListsPerPr * part.pageSize;
        },
    });
    const pagesByQuery = new Map<string, Promise<SearchPage>>();
    groups.forEach((group) => {
        const pages = fetchSearchPageGroup(group);
        group.forEach(({searchQuery}, index) => {
            pagesByQuery.set(
                searchQuery,
                pages.then((groupPages) => assertWrap.isDefined(groupPages[index])),
            );
        });
    });
    return pagesByQuery;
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
        await runReviewPollingQuery(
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
        ).catch((error: unknown) => {
            if (error instanceof GitHubGatewayError) {
                group.forEach(({searchQuery, pageSize}) => {
                    const limit =
                        group.length === 1 ? Math.max(1, Math.floor(pageSize / 2)) : pageSize;
                    firstPageLimitsBySearch.set(
                        searchQuery,
                        Math.min(firstPageLimitsBySearch.get(searchQuery) ?? searchPageSize, limit),
                    );
                });
            }
            throw error;
        }),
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
                        const searchPages = await fetchSearchPages(searchQuery);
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
            const prsByUrl = new Map<string, Readonly<RawReviewPr>>();
            const latestQueryCost = pages.reduce((total, page) => {
                page.search.nodes.forEach((pr) => {
                    if (!prsByUrl.has(pr.url)) {
                        prsByUrl.set(pr.url, pr);
                    }
                });
                return total + page.rateLimit.cost;
            }, 0);
            const prs = [...prsByUrl.values()];
            const prsWithDetails = await addOpenPrDetails({
                prs,
                runQuery: runReviewPollingQuery,
                onFailure(error, lookupName) {
                    log.warning(`Review queue ${lookupName} failed: ${extractErrorMessage(error)}`);
                },
            });
            const pullRequests = organize({
                prs: prsWithDetails,
                login: cache.viewerLogin,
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
                                ...(pr.prStatus === PrStatus.AwaitingOtherReviews && {
                                    awaitedReviewers: pr.prAwaitedReviewers,
                                }),
                            },
                        });
                    }),
            );
            cache.pullRequests = pullRequests;
            cache.latestQueryCost = latestQueryCost;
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
            if (readReviewHost().readGitHubPause()) {
                cache.error = gitHubPollingPausedMessage;
                return undefined;
            }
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
        const now = Date.now();
        const resumeAtMs = readReviewHost().readGitHubPause()?.resumeAtMs ?? now;
        /** Align the normal refreshes so queues on the same interval can share search calls. */
        cache.scheduledUpdate = setTimeout(
            () => {
                void runScheduledUpdate();
            },
            Math.max(intervalMs - (now % intervalMs), resumeAtMs - now),
        );
    }

    function startAutoUpdates() {
        cache.lastReadAt = Date.now();
        if (!cache.hasStartedAutoUpdates) {
            cache.hasStartedAutoUpdates = true;
            void runScheduledUpdate();
        }
    }

    /** The cached list. The first call starts the auto-refresh loop. */
    function read() {
        startAutoUpdates();
        return snapshot();
    }

    /** Ends the auto-refresh loop. */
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
        startAutoUpdates,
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

/** PRs the viewer has reviewed that no longer wait on that review. */
const reviewedQueue = createPrQueue({
    searchQueries: [
        'is:open is:pr archived:false draft:false reviewed-by:@me -user-review-requested:@me -assignee:@me -author:@me',
    ],
    organize: organizeReviewQueue,
});

const reviewableQueues = [
    reviewQueue,
    reviewedQueue,
    assigneeQueue,
];

function collectQueuedReviewFolders(queues: Readonly<typeof reviewableQueues> = reviewableQueues) {
    const folders = new Set<string>();
    queues.forEach((queue) => {
        queue.cache.pullRequests.forEach((pr) => {
            folders.add(readQueuedPrFolder(pr));
        });
    });
    return folders;
}

/**
 * GitHub's search index lags a review by minutes, so a PR the viewer just approved or rejected can
 * still match `user-review-requested:@me`. The PR's own `viewerLatestReviewRequest` is current, so
 * the stale matches belong with the reviewed PRs.
 */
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
    /** Splits the queue in one pass instead of filtering it twice. */
    const pullRequests: ReviewQueuePr[] = [];
    const reviewedPullRequests: ReviewQueuePr[] = [];
    const staleRequestUrls = new Set<string>();
    queue.pullRequests.forEach((pr) => {
        if (pr.isAwaitingViewerReview) {
            pullRequests.push(pr);
        } else {
            reviewedPullRequests.push(pr);
            staleRequestUrls.add(pr.url);
        }
    });
    assigned.pullRequests.forEach((pr) => {
        pullRequests.push(pr);
    });
    reviewed.pullRequests.forEach((pr) => {
        if (!staleRequestUrls.has(pr.url)) {
            reviewedPullRequests.push(pr);
        }
    });
    return {
        ...queue,
        pullRequests,
        reviewedPullRequests,
        isUpdating: queue.isUpdating || reviewed.isUpdating || assigned.isUpdating,
        error: queue.error || reviewed.error || assigned.error,
    };
}

type PrQueueSnapshot = ReturnType<ReturnType<typeof createPrQueue>['read']>;
type ReadManualReviewLookup = () => ReturnType<typeof readManualReviewStateLookup>;

const reviewFoldersByPr = new WeakMap<Readonly<ReviewQueuePr>, string>();

function readQueuedPrFolder(pr: Readonly<ReviewQueuePr>) {
    return getOrSetFromMap(reviewFoldersByPr, pr, () => toReviewFolder(pr));
}

/**
 * Statuses come from the server's shared branch store, so a newer answer from a folder's PR lookup
 * shows here too.
 */
async function resolvePrQueue({
    queue,
    reviewer,
    readManualReviewLookup = readManualReviewStateLookup,
}: Readonly<{
    queue: Readonly<PrQueueSnapshot>;
    /** Only the Remote list has these, which it shows alongside `queue`. */
    reviewer?:
        | Readonly<{
              reviewed: Readonly<PrQueueSnapshot>;
              assigned: Readonly<PrQueueSnapshot>;
          }>
        | undefined;
    readManualReviewLookup?: ReadManualReviewLookup | undefined;
}>) {
    const findManualReview = [
        queue,
        reviewer?.reviewed,
        reviewer?.assigned,
    ].some((snapshot) => snapshot?.pullRequests.length)
        ? await readManualReviewLookup()
        : undefined;

    function withStatuses({
        pullRequests,
        fetchStartedAt,
        updatedAt,
        getRefreshStatus,
    }: Readonly<PrQueueSnapshot>) {
        return {
            pullRequests: filterMap(
                pullRequests,
                (pr) => {
                    /** Build's folder lookups can learn that a PR merged before the next search. */
                    const branchStatus =
                        readReviewHost().readBranchPrStatus({
                            owner: pr.owner,
                            name: pr.repoName,
                            branchName: pr.branchName,
                            url: pr.url,
                        }) || pr.prStatus;
                    if (finishedPrStatuses[branchStatus]) {
                        return undefined;
                    }
                    const manualReview = findManualReview?.(pr);
                    const isAwaitingViewerReview =
                        pr.isAwaitingViewerReview &&
                        !(
                            manualReview &&
                            !manualReview.isPending &&
                            submittedReviewStatuses[manualReview.status] &&
                            manualReview.lastUpdatedAt > fetchStartedAt
                        );
                    const threadStatus =
                        isReviewRunning(pr.url) ||
                        (!!manualReview?.folder && isWritingReviewExplanations(manualReview.folder))
                            ? PaneStatus.Busy
                            : PaneStatus.None;
                    const prStatusOverride = toManualReviewPrStatus({
                        prStatus: branchStatus,
                        prUrl: pr.url,
                        review: manualReview,
                    });
                    /**
                     * Unchanged PRs keep their object identity so caches keyed on it, like
                     * `reviewFoldersByPr`, stay warm.
                     */
                    return isAwaitingViewerReview === pr.isAwaitingViewerReview &&
                        threadStatus === pr.threadStatus &&
                        prStatusOverride.prStatus === pr.prStatus &&
                        prStatusOverride.reviewNotReadyReason === pr.prReviewNotReadyReason
                        ? pr
                        : {
                              ...pr,
                              isAwaitingViewerReview,
                              threadStatus,
                              prStatus: prStatusOverride.prStatus,
                              prReviewNotReadyReason: prStatusOverride.reviewNotReadyReason,
                          };
                },
                check.isDefined,
            ),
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

async function readAssignedCheckouts() {
    const assigned = assigneeQueue.read();
    const checkouts = await findReviewedCheckouts({
        deps: readReviewHost(),
        branches: assigned.pullRequests,
    });
    return {
        assigned,
        checkouts,
    };
}

type AssignedCheckoutRead = ReturnType<typeof readAssignedCheckouts>;

/** A matching Build checkout puts an assigned PR in Local. Remote shows the rest. */
async function readAssignedQueue({
    hasCheckout,
    checkoutRead = readAssignedCheckouts(),
}: Readonly<{hasCheckout: boolean; checkoutRead?: AssignedCheckoutRead | undefined}>) {
    const {assigned, checkouts} = await checkoutRead;
    return {
        ...assigned,
        pullRequests: assigned.pullRequests.filter((_pr, index) => {
            return Boolean(checkouts[index]) === hasCheckout;
        }),
    };
}

export async function readReviewQueue(
    checkoutRead?: AssignedCheckoutRead,
    readManualReviewLookup?: ReadManualReviewLookup,
) {
    return await resolvePrQueue({
        queue: reviewQueue.read(),
        reviewer: {
            reviewed: reviewedQueue.read(),
            assigned: await readAssignedQueue({
                hasCheckout: false,
                checkoutRead,
            }),
        },
        readManualReviewLookup,
    });
}

export function startPrQueues() {
    reviewableQueues.forEach((queue) => queue.startAutoUpdates());
}

/** Ends every queue's auto-refresh loop. */
export function stopPrQueues() {
    reviewableQueues.forEach((queue) => queue.stop());
}

export async function readLocalQueue(
    checkoutRead?: AssignedCheckoutRead,
    readManualReviewLookup?: ReadManualReviewLookup,
) {
    return await resolvePrQueue({
        queue: await readAssignedQueue({
            hasCheckout: true,
            checkoutRead,
        }),
        readManualReviewLookup,
    });
}

async function readQueueResult(queueRead: Promise<ReviewQueue>) {
    try {
        return {
            queue: await queueRead,
        };
    } catch (error) {
        return {
            loadError: extractErrorMessage(error),
        };
    }
}

export async function readPrQueues() {
    const checkoutRead = readAssignedCheckouts();
    const manualReview: {
        lookup?: ReturnType<ReadManualReviewLookup> | undefined;
    } = {};
    function readManualReviewLookup() {
        manualReview.lookup ||= readManualReviewStateLookup();
        return manualReview.lookup;
    }
    const [
        review,
        local,
    ] = await Promise.all([
        readQueueResult(readReviewQueue(checkoutRead, readManualReviewLookup)),
        readQueueResult(readLocalQueue(checkoutRead, readManualReviewLookup)),
    ]);
    return {
        review,
        local,
    };
}

const prQueueResponse: {
    latest: {queues: Awaited<ReturnType<typeof readPrQueues>>; revision: string} | undefined;
} = {
    latest: undefined,
};

export async function readPrQueuesIfChanged({
    knownRevision,
}: Readonly<PluginCallRequest<typeof reviewApi, 'readPrQueues'>>) {
    const queues = await readPrQueues();
    const latest =
        prQueueResponse.latest && check.deepEquals(prQueueResponse.latest.queues, queues)
            ? prQueueResponse.latest
            : {
                  queues,
                  revision: randomUUID(),
              };
    prQueueResponse.latest = latest;
    return knownRevision === latest.revision
        ? {
              unchangedRevision: latest.revision,
          }
        : {
              ...queues,
              revision: latest.revision,
          };
}

async function handleDroppedReviewFolders() {
    /** Until every queue has loaded, a folder missing from them may only be in another one. */
    if (reviewableQueues.some((queue) => !queue.cache.updatedAt)) {
        return;
    }
    const paneFolders = await wrapInTry(() => readReviewHost().listPaneFolders(), {
        fallbackValue: [],
    });
    /** Another queue can publish a returning PR while the daemon answers. */
    const queuedFolders = collectQueuedReviewFolders();
    await killDroppedReviewPanes({
        paneFolders,
        queuedFolders,
    });
    await deleteFinishedReviewFolders();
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

/**
 * PRs in these lists still wait on the viewer, so their folders are kept. A PR the viewer reviewed
 * moves to `reviewedQueue`, and a PR can leave every list while still open, as a draft.
 */
const pendingWorkQueues = [
    reviewQueue,
    assigneeQueue,
];

/**
 * Deletes the review folders whose PR is no longer open, or that the viewer approved and isn't
 * requested to review again. A folder is kept whenever GitHub can't answer for it.
 */
async function deleteFinishedReviewFolders() {
    const now = Date.now();
    if (
        readReviewHost().readGitHubPause() ||
        now - reviewFolderCleanup.lastRunAt <
            convertDuration(reviewFolderCleanupInterval, {
                milliseconds: true,
            }).milliseconds
    ) {
        return;
    }
    reviewFolderCleanup.lastRunAt = now;
    try {
        const queuedFolders = collectQueuedReviewFolders(pendingWorkQueues);
        /** One PR at a time, so a big backlog doesn't spend the rate limit in a burst. */
        const doneFolders = (
            await awaitedBlockingMap(await listReviewFolders(), async (reviewFolder) => {
                const folder = toReviewFolder(reviewFolder);
                return !queuedFolders.has(folder) && (await isReviewFinished(reviewFolder))
                    ? [
                          folder,
                      ]
                    : [];
            })
        ).flat();
        if (!doneFolders.length) {
            return;
        }
        /** A queue can publish new work for a folder while the GitHub checks are in progress. */
        const currentQueuedFolders = collectQueuedReviewFolders(pendingWorkQueues);
        const finishedFolders = doneFolders.filter((folder) => {
            return !currentQueuedFolders.has(folder);
        });
        await Promise.all(
            finishedFolders.map(async (folder) => {
                /**
                 * {@link killDroppedReviewPanes} spares a listed PR's panes, and `reviewedQueue`
                 * lists an approved PR.
                 */
                await readReviewHost().killFolderPanes({
                    folder,
                });
                await deleteReviewFolder(folder);
                await readReviewHost().deleteFolderState(folder);
            }),
        );
        if (finishedFolders.length) {
            log.info(
                [
                    'Deleted review folders whose PR closed or that you approved:',
                    ...finishedFolders,
                ].join('\n'),
            );
        }
    } catch (error) {
        log.warning(`Review folder cleanup failed: ${extractErrorMessage(error)}`);
    }
}

async function listSubfolderNames(folder: string) {
    return filterMap(
        await readdir(folder, {
            withFileTypes: true,
        }).catch(() => []),
        (entry) => (entry.isDirectory() ? entry.name : undefined),
        check.isDefined,
    );
}

/** Every `<owner>/<repo>/<PR number>` folder in {@link manualReviewSkillDir}. */
async function listReviewFolders() {
    const owners = await listSubfolderNames(manualReviewSkillDir);
    return (
        await Promise.all(
            owners.map(async (owner) => {
                const repoNames = await listSubfolderNames(join(manualReviewSkillDir, owner));
                return await Promise.all(
                    repoNames.map(async (repoName) => {
                        return filterMap(
                            await listSubfolderNames(join(manualReviewSkillDir, owner, repoName)),
                            (name) => {
                                return /^[1-9]\d*$/.test(name)
                                    ? {
                                          owner,
                                          repoName,
                                          number: Number(name),
                                      }
                                    : undefined;
                            },
                            check.isDefined,
                        );
                    }),
                );
            }),
        )
    ).flat(2);
}

const finishedReviewResponseShape = defineShape({
    repository: nullableShape({
        pullRequest: nullableShape({
            state: enumShape(RawPrState),
            url: '',
            headRefName: '',
            viewerLatestReviewRequest: nullableShape({
                id: '',
            }),
            /**
             * Each reviewer's latest approval or change request. Comment-only reviews aren't
             * listed.
             */
            latestOpinionatedReviews: {
                nodes: [
                    {
                        state: enumShape(RawReviewState),
                        viewerDidAuthor: false,
                    },
                ],
            },
        }),
    }),
});

/**
 * Whether the PR closed, or is open with the viewer's approval and no new request for their review
 * or manual review in progress. A change request keeps its folder: a request to review again
 * usually follows, and the folder's reviewed files make that review incremental. False whenever
 * GitHub can't say, including for a PR it doesn't know.
 */
async function isReviewFinished({owner, repoName, number}: Readonly<PullRequestRef>) {
    try {
        const pullRequest = assertWrapValidShape(
            await runReviewPollingQuery(
                /** `runGraphql` sends every variable as a string, so the number is written in. */
                `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequest(number: ${number}) { state url headRefName viewerLatestReviewRequest { id } latestOpinionatedReviews(first: 20) { nodes { state viewerDidAuthor } } } } }`,
                {
                    owner,
                    name: repoName,
                },
            ),
            finishedReviewResponseShape,
        ).repository?.pullRequest;
        if (!pullRequest) {
            return false;
        } else if (pullRequest.state !== RawPrState.Open) {
            return true;
        } else if (
            pullRequest.viewerLatestReviewRequest ||
            isReviewRunning(pullRequest.url) ||
            !pullRequest.latestOpinionatedReviews.nodes.some((review) => {
                return review.viewerDidAuthor && review.state === RawReviewState.Approved;
            })
        ) {
            return false;
        }
        const review = await readManualReviewEntry({
            owner,
            repoName,
            branchName: pullRequest.headRefName,
            number,
        });
        return !review?.status || (!review.isPending && !folderReviewStatuses[review.status]);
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

/**
 * Turns a review the viewer owes into `ReviewStarted` once the manual review has finished setting
 * it up, its AI explanations are written, and watch mode is done changing the branch. Otherwise
 * reports why the review is not ready yet.
 */
export function applyManualReviewStatus({
    prStatus,
    watchModeNotReadyReason,
    ...branch
}: Readonly<
    ManualReviewTarget & {
        prStatus: PrStatus;
        /** From watch mode's `getWatchModeReviewNotReadyReason` for the branch's checkout. */
        watchModeNotReadyReason: PrReviewNotReadyReason | undefined;
    }
>): MaybePromise<PrStatusOverride> {
    if (!isOwedReviewStatus(prStatus)) {
        return {
            prStatus,
        };
    } else if (watchModeNotReadyReason) {
        return {
            prStatus,
            reviewNotReadyReason: watchModeNotReadyReason,
        };
    } else {
        return readManualReviewState(branch).then((review) => {
            return toManualReviewPrStatus({
                prStatus,
                prUrl: branch.url,
                review,
            });
        });
    }
}

/** Why an owed review isn't ready once its manual review is past `Started` and idle. */
const settledReviewNotReadyReasons: Readonly<
    Record<Exclude<ManualReviewStatus, ManualReviewStatus.Started>, PrReviewNotReadyReason>
> = {
    [ManualReviewStatus.Approved]: PrReviewNotReadyReason.ManualReviewNotStarted,
    [ManualReviewStatus.RequestedChanges]: PrReviewNotReadyReason.ManualReviewNotStarted,
    [ManualReviewStatus.Commented]: PrReviewNotReadyReason.ManualReviewNotStarted,
    [ManualReviewStatus.Aborted]: PrReviewNotReadyReason.ManualReviewAborted,
    [ManualReviewStatus.PostFailed]: PrReviewNotReadyReason.ManualReviewPostFailed,
};

/** Exported for tests. */
export function toManualReviewPrStatus({
    prStatus,
    prUrl,
    review,
}: Readonly<{
    prStatus: PrStatus;
    prUrl?: string | undefined;
    review: Readonly<ManualReviewState> | undefined;
}>): PrStatusOverride {
    if (!isOwedReviewStatus(prStatus)) {
        return {
            prStatus,
        };
    } else if (review?.status === ManualReviewStatus.Started) {
        if (review.isPending) {
            return {
                prStatus,
                reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewStarting,
            };
        } else if (review.folder && isWritingReviewExplanations(review.folder)) {
            return {
                prStatus,
                reviewNotReadyReason: PrReviewNotReadyReason.WritingReviewExplanations,
            };
        } else {
            return {
                prStatus: PrStatus.ReviewStarted,
            };
        }
    } else if (review?.isPending) {
        return {
            prStatus,
            reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewUpdating,
        };
    } else if (prUrl && isReviewRunning(prUrl)) {
        return {
            prStatus,
            reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewStarting,
        };
    } else {
        return {
            prStatus,
            reviewNotReadyReason: review
                ? settledReviewNotReadyReasons[review.status]
                : PrReviewNotReadyReason.ManualReviewNotStarted,
        };
    }
}

/**
 * The PR from the Review or Assignee queue. Waits for the first fetch when GitHub hasn't been
 * queried yet, so a reloaded review URL still resolves. Throws when neither queue has it.
 */
export async function findQueuedPr({owner, repoName, number}: Readonly<PullRequestRef>) {
    function findRequestedPr() {
        for (const queue of reviewableQueues) {
            const pullRequest = queue.cache.pullRequests.find((pr) => {
                return pr.owner === owner && pr.repoName === repoName && pr.number === number;
            });
            if (pullRequest) {
                return pullRequest;
            }
        }
        return undefined;
    }

    async function waitForRequestedPr() {
        const startedAt = Date.now();
        await Promise.all(
            reviewableQueues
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
        return findRequestedPr();
    }

    const pullRequest = findRequestedPr() || (await waitForRequestedPr());
    if (!pullRequest?.branchName) {
        throw new Error(
            !pullRequest && readReviewHost().readGitHubPause()
                ? gitHubPollingPausedMessage
                : `${owner}/${repoName}#${number} isn't in your Review or Assignee queue.`,
        );
    }
    return pullRequest;
}

/**
 * Creates the folder a queued PR is reviewed in, if it's missing, and answers with it. Records the
 * PR's author on a review recorded without one, which its review folder's trust needs.
 */
export async function resolveReviewFolder({
    createFolder,
    ...ref
}: Readonly<
    PullRequestRef & {
        createFolder: boolean;
    }
>) {
    const pullRequest = await findQueuedPr(ref);
    const {owner, repoName, number} = pullRequest;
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
    const entry = await readManualReviewEntry(pullRequest);
    if (entry && !entry.author && pullRequest.author) {
        await updateManualReviewEntry({
            repo: `${owner}/${repoName}`,
            branchName: pullRequest.branchName,
            update(stored) {
                return {
                    ...stored,
                    author: pullRequest.author,
                };
            },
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

const rawPrAuthorShape = defineShape({
    repository: {
        pullRequest: {
            author: nullableShape({
                ...githubUserFields,
                __typename: enumShape(RawActorType),
            }),
            authorAssociation: enumShape(RawAuthorAssociation),
        },
    },
});

/**
 * What the trust prompt shows about whoever opened the PR. Undefined when GitHub doesn't say who
 * that is.
 */
export async function fetchPrAuthorProfile({owner, repoName, number}: Readonly<PullRequestRef>) {
    assertPrNumber(number);
    const {pullRequest} = assertWrapValidShape(
        await runGraphql(
            [
                'query($owner: String!, $name: String!) {',
                `  repository(owner: $owner, name: $name) { pullRequest(number: ${number}) { authorAssociation author { __typename ${userFields} } } }`,
                '}',
            ].join('\n'),
            {
                owner,
                name: repoName,
            },
        ),
        rawPrAuthorShape,
    ).repository;
    return pullRequest.author
        ? {
              avatarUrl: pullRequest.author.avatarUrl,
              isBot: pullRequest.author.__typename === RawActorType.Bot,
              isCollaborator: collaboratorAssociations[pullRequest.authorAssociation],
          }
        : undefined;
}

function createReviewPrGraphql(number: number) {
    assertPrNumber(number);
    return [
        'query($owner: String!, $name: String!) {',
        '  viewer { login avatarUrl }',
        '  repository(owner: $owner, name: $name) {',
        `    pullRequest(number: ${number}) {`,
        '      title titleHTML url bodyHTML headRefName baseRefName updatedAt',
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

/** GitHub returns the newest page first, with the reviews within each page ordered oldest first. */
async function fetchReviewTimeline({
    owner,
    repoName,
    number,
    page: firstPage,
    viewerLogin,
}: Readonly<
    PullRequestRef & {
        page: Readonly<typeof rawReviewPageShape.runtimeType>;
        viewerLogin: string;
    }
>) {
    const seenCursors = new Set<string>();
    const reviews: GitHubReview[] = [];
    let page = firstPage;
    /** Walks each page backward by index, so no page is copied or reversed. */
    for (;;) {
        for (let reviewIndex = page.nodes.length - 1; reviewIndex >= 0; reviewIndex--) {
            const rawReview = assertWrap.isDefined(page.nodes[reviewIndex]);
            if (
                rawReview.author?.login !== viewerLogin &&
                rawReview.state !== RawReviewState.Approved &&
                rawReview.state !== RawReviewState.ChangesRequested
            ) {
                continue;
            }
            const review = toReview(rawReview);
            /**
             * Every inline comment or reply posted on its own lands in a body-less "commented"
             * review, which would only repeat the thread it belongs to. An unsubmitted review isn't
             * one yet.
             */
            if (
                review.state !== GitHubReviewState.Pending &&
                (!!review.body || review.state !== GitHubReviewState.Commented)
            ) {
                reviews.push(review);
            }
        }
        if (!page.pageInfo.hasPreviousPage) {
            break;
        }
        const cursor = page.pageInfo.startCursor;
        if (!cursor || seenCursors.has(cursor)) {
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
        seenCursors.add(cursor);
        page = previousPage;
    }
    return reviews.toReversed();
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
            baseRefName: '',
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
    const reviewers: ReviewPr['reviewers'] = [];
    requests.forEach(({reviewer, reviewerAvatarUrl}) => {
        reviewers.push({
            login: reviewer,
            avatarUrl: reviewerAvatarUrl,
            state: GitHubReviewState.Pending,
        });
    });
    verdicts.forEach(({author, authorAvatarUrl, state}) => {
        reviewers.push({
            login: author,
            avatarUrl: authorAvatarUrl,
            state,
        });
    });
    return removeDuplicates(reviewers, ({login}) => login.toLowerCase()).toSorted(
        (first, second) => {
            return first.login.localeCompare(second.login);
        },
    );
}

/** Exported for tests. */
export function toViewerReviewRequests({
    events,
    login,
}: Readonly<{
    events: ReadonlyArray<Readonly<RawReviewRequestedEvent>>;
    login: string;
}>) {
    const requests: ReviewPr['reviewRequests'] = [];
    events.forEach((event) => {
        if (event.requestedReviewer?.login === login) {
            requests.push({
                id: event.id,
                requester: event.actor?.login || '',
                requesterAvatarUrl: event.actor?.avatarUrl || '',
                createdAt: event.createdAt,
                isReRequest: requests.length > 0,
            });
        }
    });
    return requests;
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
    const normalizedViewerLogin = page.viewer.login.toLowerCase();
    function mentionsViewer({body}: Readonly<{body: string}>) {
        if (!body.includes('@')) {
            return false;
        }
        for (const [mention] of body.matchAll(/@[\w-]+(?:\/[\w-]+|\[bot\])?/gi)) {
            if (mention.slice(1).toLowerCase() === normalizedViewerLogin) {
                return true;
            }
        }
        return false;
    }
    function readPushes({
        commits,
        forcePushes,
    }: Readonly<SelectFrom<NonNullable<typeof pullRequest>, {commits: true; forcePushes: true}>>) {
        const pushes: ReviewPr['pushes'] = [];
        commits.nodes.forEach((item) => {
            pushes.push({
                id: item.id,
                pusher: item.commit.author?.user?.login || '',
                pusherAvatarUrl: item.commit.author?.avatarUrl || '',
                createdAt: item.commit.committedDate,
                isForcePush: false,
                commitHash: item.commit.abbreviatedOid,
            });
        });
        forcePushes.nodes.forEach((event) => {
            pushes.push({
                id: event.id,
                pusher: event.actor?.login || '',
                pusherAvatarUrl: event.actor?.avatarUrl || '',
                createdAt: event.createdAt,
                isForcePush: true,
                commitHash: event.afterCommit?.abbreviatedOid || '',
            });
        });
        return pushes.toSorted((first, second) => first.createdAt.localeCompare(second.createdAt));
    }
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
            baseBranchName: pullRequest.baseRefName,
            threads: (
                await addReactionGroups({
                    threads: pullRequest.reviewThreads.nodes.filter((rawThread) => {
                        const isUnresolved = !rawThread.isResolved;
                        return (
                            (isUnresolved && isViewerAssigned) ||
                            rawThread.comments.nodes[0]?.author?.login === page.viewer.login ||
                            (isUnresolved && rawThread.comments.nodes.some(mentionsViewer))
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
            reviews: await fetchReviewTimeline({
                owner,
                repoName,
                number,
                page: pullRequest.reviews,
                viewerLogin: page.viewer.login,
            }),
            reviewRequests: toViewerReviewRequests({
                events: pullRequest.timelineItems.nodes,
                login: page.viewer.login,
            }),
            pushes: readPushes(pullRequest),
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
const handleReviewPrFetchFailure = createPrFetchFailureHandler(reviewPrCache);
const reviewPrCacheFile = createPrCacheFile({
    fileName: 'review-prs.json',
    savedShape: defineShape({
        number: 0,
        startedAt: 0,
        fetched: {
            reviewPr: reviewPrShape,
            updatedAt: '',
            startedAt: 0,
        },
    }),
    cache: reviewPrCache,
    toSaved(entry, fetched) {
        return {
            number: entry.number,
            startedAt: entry.startedAt,
            fetched,
        };
    },
});

/**
 * Puts back the branch PRs saved before the server last stopped. One no one has opened in a while
 * is dropped, so PRs merged long ago don't pile up in the file. Branches read before this finishes
 * keep what they fetched.
 */
export async function restoreReviewPrCache(dataDir: string) {
    (await reviewPrCacheFile.load(dataDir)).forEach(
        ([
            key,
            {number, startedAt, fetched},
        ]) => {
            if (
                reviewPrCache.has(key) ||
                Date.now() - startedAt >
                    convertDuration(
                        {
                            days: 14,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds
            ) {
                return;
            }
            const fetching = new DeferredPromise<ReviewPrFetch>();
            fetching.resolve(fetched);
            reviewPrCache.set(key, {
                number,
                fetching,
                startedAt,
            });
        },
    );
}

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
    }).then(
        (fetched) => {
            entry.fetching.resolve(fetched);
            void reviewPrCacheFile.save();
        },
        (error: unknown) => {
            handleReviewPrFetchFailure({
                cacheKey,
                entry,
                previous: cached,
            });
            entry.fetching.reject(error);
        },
    );
    return (await entry.fetching.promise).reviewPr;
}

async function fetchSearchPages(searchQuery: string) {
    let page = await fetchFirstSearchPage(searchQuery);
    let remaining = maxSearchMatches - page.search.nodes.length;
    const useReducedPages = searchesWithReducedContinuationPages.has(searchQuery);
    const continuationPageSize = useReducedPages ? reducedContinuationPageSize : searchPageSize;
    const pages = [
        page,
    ];
    const seenCursors = new Set<string>();
    while (page.search.pageInfo.hasNextPage && remaining > 0) {
        const cursor = page.search.pageInfo.endCursor;
        if (!cursor || seenCursors.has(cursor)) {
            throw new Error(
                'The GitHub cursor for the next page of the PR list is missing or repeated.',
            );
        }
        seenCursors.add(cursor);
        const pageSize = Math.min(continuationPageSize, remaining);
        page = assertWrapValidShape(
            await runReviewPollingQuery(buildNextSearchPageGraphql(pageSize), {
                searchQuery,
                afterCursor: cursor,
            }).catch((error: unknown) => {
                if (error instanceof GitHubGatewayError && pageSize > reducedContinuationPageSize) {
                    searchesWithReducedContinuationPages.add(searchQuery);
                }
                throw error;
            }),
            searchPageShape,
        );
        remaining -= pageSize;
        pages.push(page);
    }
    if (useReducedPages) {
        searchesWithReducedContinuationPages.delete(searchQuery);
    }
    return pages;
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
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    login: string;
}>) {
    const sortNumbersByPr = new Map<Readonly<RawReviewPr>, number>();
    return organizePrs({
        prs,
        login,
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
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    login: string;
}>) {
    return organizePrs({
        prs,
        login,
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
    sortNumber,
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    login: string;
    sortNumber: (pr: Readonly<RawReviewPr>) => number;
}>): ReviewQueuePr[] {
    const prsByOwner = new Map<string, Readonly<RawReviewPr>[]>();
    prs.forEach((pr) => {
        if (pr.state !== RawPrState.Open) {
            return;
        }
        const branchName = pr.headRef?.name || '';
        if (branchName && !isSafeBranchName(branchName)) {
            if (!loggedUnsafeBranchPrUrls.has(pr.url)) {
                loggedUnsafeBranchPrUrls.add(pr.url);
                log.warning(
                    `Leaving ${pr.url} out of the queue: unsafe branch name ${JSON.stringify(branchName)}.`,
                );
            }
            return;
        }
        getOrSetFromMap(prsByOwner, pr.baseRepository.owner.login, () => []).push(pr);
    });

    const queue: ReviewQueuePr[] = [];
    [...prsByOwner.keys()].toSorted().forEach((owner) => {
        forEachChainedPr({
            prs: assertWrap.isDefined(prsByOwner.get(owner)),
            sortNumber,
            visit(pr, chainDepth) {
                const prStatus = toOpenPrStatus(pr);
                queue.push({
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
                    prStatus,
                    ...(prStatus === PrStatus.AwaitingOtherReviews && {
                        prAwaitedReviewers: summarizeAwaitedReviewers(pr),
                    }),
                    isViewerAuthor: !!login && pr.author?.login === login,
                    isAwaitingViewerReview: !!pr.viewerLatestReviewRequest,
                    hasViewerReviewed: !!pr.viewerLatestReview?.submittedAt,
                    threadStatus: PaneStatus.None,
                    author: pr.author?.login || '',
                    authorAvatarUrl: pr.author?.avatarUrl || '',
                    assignees: assigneesOf(pr).map((user) => {
                        return {
                            login: user.login,
                            avatarUrl: user.avatarUrl,
                        };
                    }),
                });
            },
        });
    });
    return queue;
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

function createDescriptionUserPattern(label: string) {
    return new RegExp(String.raw`${label}s?\W+((?:@[^@]+)+)(?:\n\n|$|\n#)`, 'i');
}

const primaryReviewerPattern = createDescriptionUserPattern('primary reviewer');
const codeOwnerPattern = createDescriptionUserPattern('code owner');

/** Uses Review-vir's `parseDescriptionUsers` rules on GitHub's `bodyText`. */
function hasDescriptionUser({
    bodyText,
    pattern,
    login,
}: Readonly<{
    bodyText: string;
    pattern: RegExp;
    login: string;
}>) {
    const match = pattern.exec(bodyText)?.[1];
    const restrictedMatch = match ? /((?:@[\w-]+[^\w@]*)+)/.exec(match)?.[1] : undefined;
    if (!restrictedMatch) {
        return false;
    }
    for (const [
        ,
        candidate,
    ] of restrictedMatch.matchAll(/@([\w-]+)/g)) {
        if (candidate === login) {
            return true;
        }
    }
    return false;
}

function reviewerSortNumber(pr: Readonly<RawReviewPr>, login: string) {
    const isPrimaryReviewer = hasDescriptionUser({
        bodyText: pr.bodyText,
        pattern: primaryReviewerPattern,
        login,
    });
    const isCodeOwner =
        parseInsertedCodeOwners(pr.body)?.includes(login) ??
        hasDescriptionUser({
            bodyText: pr.bodyText,
            pattern: codeOwnerPattern,
            login,
        });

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
    first,
    second,
}: Readonly<{
    first: number | undefined;
    second: number | undefined;
}>) {
    if (first == undefined || second == undefined) {
        return (first == undefined ? 0 : 1) - (second == undefined ? 0 : 1);
    }
    return first - second;
}

function headKey({headRepository, headRef}: Readonly<RawReviewPr>) {
    return `${headRepository?.owner.login || ''}/${headRepository?.name || ''}/${headRef?.name || ''}`;
}

function baseKey({baseRepository, baseRef}: Readonly<RawReviewPr>) {
    return `${baseRepository.owner.login}/${baseRepository.name}/${baseRef?.name || ''}`;
}

/**
 * Review-vir's `createChainedPullRequests`: a PR whose base branch is another listed PR's head
 * nests under it. A PR is taken off the top level whenever any listed PR shares its base as a head,
 * even when that PR targets its own head and so can't be a parent, which hides the child entirely.
 * That matches review-vir, which drops the same PRs.
 */
function forEachChainedPr({
    prs,
    sortNumber,
    visit,
}: Readonly<{
    prs: ReadonlyArray<Readonly<RawReviewPr>>;
    sortNumber: (pr: Readonly<RawReviewPr>) => number;
    visit: (pr: Readonly<RawReviewPr>, chainDepth: number) => void;
}>) {
    const headKeys = new Set(prs.map(headKey));
    const prsByBase = new Map<string, Readonly<RawReviewPr>[]>();
    const ancestorUrls = new Set<string>();

    /**
     * Two PRs from the same head branch can each be the other's parent through a third PR, so a PR
     * already in the chain above isn't nested again.
     */
    function appendChained(pr: Readonly<RawReviewPr>, chainDepth: number) {
        visit(pr, chainDepth);
        const children =
            pr.headRef?.name === pr.baseRef?.name ? undefined : prsByBase.get(headKey(pr));
        if (!children) {
            return;
        }
        ancestorUrls.add(pr.url);
        children.forEach((child) => {
            if (!ancestorUrls.has(child.url)) {
                appendChained(child, chainDepth + 1);
            }
        });
        ancestorUrls.delete(pr.url);
    }

    filterMap(
        prs,
        (pr) => {
            const base = baseKey(pr);
            if (headKeys.has(base)) {
                getOrSetFromMap(prsByBase, base, () => []).push(pr);
                return undefined;
            }
            return {
                pr,
                reviewTime: latestReviewTime(pr),
                readyTime: readyForReviewTime(pr),
            };
        },
        check.isDefined,
    )
        .sort((first, second) => {
            const reviewOrder = compareLatestReviews({
                first: first.reviewTime,
                second: second.reviewTime,
            });
            if (reviewOrder) {
                return reviewOrder;
            }
            const readyOrder =
                second.readyTime > first.readyTime
                    ? 1
                    : first.readyTime > second.readyTime
                      ? -1
                      : 0;
            return sortNumber(second.pr) - (sortNumber(first.pr) + readyOrder);
        })
        .forEach(({pr}) => appendChained(pr, 0));
}

/**
 * Runs the first review init command found for a PR's review folder: the user's command for the
 * PR's repo, then the nearest folder settings file's, then the user's global one.
 */
export async function runReviewInitCmd({
    owner,
    repoName,
    folder,
}: Readonly<
    SelectFrom<PullRequestRef, {owner: true; repoName: true}> & {
        /** The PR's review folder. */
        folder: string;
    }
>) {
    const settings = await readReviewHost()
        .loadSettings()
        .catch(() => undefined);
    if (!settings || !(await isFolderTrusted(folder))) {
        return;
    }
    const command =
        settings.review.repos.find((repo) => {
            return repo.owner === owner && repo.repoName === repoName;
        })?.initCmd ||
        findNearestFolderSetting(
            await readReviewHost().loadFolderSettings(folder),
            (folderSettings) => folderSettings.review?.initCmd,
        ) ||
        settings.review.initCmd;
    if (
        command &&
        !(await readReviewHost().runInIdleFolderShell({
            folder,
            command,
        }))
    ) {
        log.warning(
            `Not running the review init command in ${folder}: its shell tab is running something.`,
        );
    }
}
