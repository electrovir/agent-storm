import {
    reviewQueueResponseShape,
    type PluginCallResponse,
    type ReviewQueue,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {defineSetting} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    arrayToObject,
    extractErrorMessage,
    filterMap,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
    mapObjectValues,
    type SelectFrom,
} from '@augment-vir/common';
import {type AnyDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {checkValidShape} from 'object-shape-tester';
import {type reviewApi} from '../review-api.js';
import {createPollResponseOrder} from './poll-response-order.js';
import {
    getVerdictPrStatus,
    hasRecentVerdict,
    toRepoKey,
    verdictOverrideDuration,
    type PrReviews,
    type ReviewedRepo,
} from './pr-reviews.js';
import {reviewClient} from './review-client.js';
import {startVisiblePoll} from './visible-poll.js';

/** The PR lists the Review sidebar switches between. */
export enum PrQueueKind {
    Review = 'review',
    Local = 'local',
}

/** The server's last answer for each queue, shown on startup until it answers again. */
const prQueueCaches = arrayToObject(
    getObjectTypedValues(PrQueueKind),
    (kind) => {
        return {
            key: kind,
            value: defineSetting<ReviewQueue | undefined>({
                key: `agent-storm:review:${kind}-queue-cache`,
                defaultValue: undefined,
                parse(raw) {
                    const parsed: unknown = JSON.parse(raw);
                    return checkValidShape(parsed, reviewQueueResponseShape) ? parsed : undefined;
                },
                serialize(value) {
                    return value && JSON.stringify(value);
                },
            }),
        };
    },
    {
        useRequired: true,
    },
);

/**
 * Identifies a PR by number, the way the review route does (`owner/repoName/number`). Not
 * interchangeable with core's `reviewPrKey`, which keys by branch.
 */
export function pullRequestRouteKey({
    owner,
    repoName,
    number,
}: Readonly<SelectFrom<ReviewQueuePr, {owner: true; repoName: true; number: true}>>) {
    return `${owner}/${repoName}/${number}`;
}

/** Spares each render from rebuilding the hidden-key set while the hidden list is unchanged. */
const hiddenPullRequestKeysByList = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

export function getHiddenPullRequestKeys(hiddenPullRequests: ReadonlyArray<string>) {
    return hiddenPullRequests.length
        ? getOrSetFromMap(
              hiddenPullRequestKeysByList,
              hiddenPullRequests,
              () => new Set(hiddenPullRequests),
          )
        : undefined;
}

/** Spares each render from regrouping a queue while the queue and the hidden keys are unchanged. */
const visibilityGroupsByList = new WeakMap<
    Readonly<ReviewQueue['pullRequests']>,
    WeakMap<ReadonlySet<string>, ReadonlyMap<boolean, Readonly<ReviewQueue['pullRequests']>>>
>();

export function groupPullRequestsByHidden(
    pullRequests: Readonly<ReviewQueue['pullRequests']>,
    hiddenKeys: ReadonlySet<string>,
) {
    const groupsByHiddenKeys = getOrSetFromMap(visibilityGroupsByList, pullRequests, () => {
        return new WeakMap();
    });
    return getOrSetFromMap(groupsByHiddenKeys, hiddenKeys, () => {
        return Map.groupBy(pullRequests, (pr) => hiddenKeys.has(pullRequestRouteKey(pr)));
    });
}

export type PrQueues = Record<
    PrQueueKind,
    {
        /**
         * The server's queue from this page load. Undefined until it first answers. Unlike the cached
         * copy, this is current enough to decide which pull requests can be selected.
         */
        queue: ReviewQueue | undefined;
        /** The last page load's queue, shown until `queue` loads. */
        cachedQueue: ReviewQueue | undefined;
        /** Why the server couldn't be reached. GitHub failures arrive in `queue.error` instead. */
        loadError: string | undefined;
    }
>;

export type PrQueuesObservable = ReturnType<typeof createPrQueues>;

function findDisplayQueue({queue, cachedQueue}: Readonly<PrQueues[PrQueueKind]>) {
    return queue || cachedQueue;
}

/** The review is posted well after the click. */
const reviewQueueVerdictWindow = {
    minutes: 15,
} as const satisfies AnyDuration;

type QueuedVerdictRows = ReadonlyArray<
    Readonly<{
        index: number;
        url: ReviewQueuePr['url'];
    }>
>;

const verdictQueueLookupByVerdicts = new WeakMap<
    PrReviews['verdicts'],
    | Readonly<{
          latestVerdictUrl: ReviewQueuePr['url'];
          getRows(pullRequests: Readonly<ReviewQueue['pullRequests']>): QueuedVerdictRows;
      }>
    | undefined
>();

function getVerdictQueueLookup(verdicts: PrReviews['verdicts']) {
    return getOrSetFromMap(verdictQueueLookupByVerdicts, verdicts, () => {
        let latestVerdictUrl: ReviewQueuePr['url'] | undefined;
        let latestRequestedAt = -Infinity;
        getObjectTypedKeys(verdicts).forEach((url) => {
            const requestedAt = verdicts[url]?.requestedAt;
            if (requestedAt != undefined && requestedAt > latestRequestedAt) {
                latestRequestedAt = requestedAt;
                latestVerdictUrl = url;
            }
        });
        if (latestVerdictUrl == undefined) {
            return undefined;
        }
        const rowsByQueue = new WeakMap<Readonly<ReviewQueue['pullRequests']>, QueuedVerdictRows>();
        return {
            latestVerdictUrl,
            getRows(pullRequests) {
                return getOrSetFromMap(rowsByQueue, pullRequests, () => {
                    return filterMap(
                        pullRequests,
                        ({url}, index) => {
                            return verdicts[url]
                                ? {
                                      index,
                                      url,
                                  }
                                : undefined;
                        },
                        check.isDefined,
                    );
                });
            },
        };
    });
}

/** Counts the Review queue's PRs still waiting on the user, leaving out the ones they hid. */
export function countPendingReviewPrs({
    prQueues,
    prReviews,
    hiddenPullRequests,
}: Readonly<{
    prQueues: Readonly<PrQueues>;
    prReviews: Readonly<PrReviews>;
    hiddenPullRequests: ReadonlyArray<string>;
}>) {
    const queuedPullRequests = findDisplayQueue(prQueues[PrQueueKind.Review])?.pullRequests;
    if (!queuedPullRequests) {
        return undefined;
    }
    const hiddenKeys = getHiddenPullRequestKeys(hiddenPullRequests);
    /** Keeps the queue's own array when nothing is hidden, so its cached verdict rows stay valid. */
    const pullRequests = hiddenKeys
        ? groupPullRequestsByHidden(queuedPullRequests, hiddenKeys).get(false)
        : queuedPullRequests;

    if (!pullRequests?.length) {
        return 0;
    }
    const verdictLookup = getVerdictQueueLookup(prReviews.verdicts);
    if (!verdictLookup) {
        return pullRequests.length;
    }
    const now = Date.now();
    if (
        !hasRecentVerdict({
            prReviews,
            url: verdictLookup.latestVerdictUrl,
            within: reviewQueueVerdictWindow,
            now,
        })
    ) {
        return pullRequests.length;
    }
    return verdictLookup.getRows(pullRequests).reduce((count, {url}) => {
        return hasRecentVerdict({
            prReviews,
            url,
            within: reviewQueueVerdictWindow,
            now,
        })
            ? count - 1
            : count;
    }, pullRequests.length);
}

/**
 * Each queue as it should be shown: this page load's copy, else the cached one, with each PR's
 * status replaced by a just-sent verdict's. A Remote list PR with a just-sent verdict moves to its
 * already-reviewed list, since GitHub keeps the review request until the review is posted.
 */
export function getShownPrQueues({
    prQueues,
    prReviews,
}: Readonly<{
    prQueues: Readonly<PrQueues>;
    prReviews: Readonly<PrReviews>;
}>) {
    let now: number | undefined;
    return mapObjectValues(prQueues, (kind, queueState) => {
        const shownQueue = findDisplayQueue(queueState);
        const verdictLookup = shownQueue?.pullRequests.length
            ? getVerdictQueueLookup(prReviews.verdicts)
            : undefined;
        const verdictWindow =
            kind === PrQueueKind.Review ? reviewQueueVerdictWindow : verdictOverrideDuration;
        if (verdictLookup) {
            now ??= Date.now();
        }
        const verdictRows =
            shownQueue &&
            verdictLookup &&
            hasRecentVerdict({
                prReviews,
                url: verdictLookup.latestVerdictUrl,
                within: verdictWindow,
                now,
            })
                ? verdictLookup.getRows(shownQueue.pullRequests)
                : undefined;
        if (
            !shownQueue ||
            !verdictRows?.some(({url}) => {
                return hasRecentVerdict({
                    prReviews,
                    url,
                    within: verdictWindow,
                    now,
                });
            })
        ) {
            return {
                queue: shownQueue,
                loadError: queueState.loadError,
            };
        }
        const queuedPullRequests = shownQueue.pullRequests;
        const verdictSentPrs: ReviewQueuePr[] = [];
        let pullRequests: ReviewQueuePr[] | undefined;
        let nextUnchangedIndex = 0;
        function appendUnchangedRows(endIndex: number) {
            if (!pullRequests) {
                return;
            }
            for (let index = nextUnchangedIndex; index < endIndex; index++) {
                const pr = queuedPullRequests[index];
                if (pr) {
                    pullRequests.push(pr);
                }
            }
        }

        verdictRows.forEach(({index, url}) => {
            const pr = queuedPullRequests[index];
            if (!pr) {
                return;
            }
            const shouldMoveToReviewed =
                kind === PrQueueKind.Review &&
                hasRecentVerdict({
                    prReviews,
                    url,
                    within: reviewQueueVerdictWindow,
                    now,
                });
            const prStatus = shouldMoveToReviewed
                ? undefined
                : getVerdictPrStatus({
                      prReviews,
                      url,
                      prStatus: pr.prStatus,
                      now,
                  });
            const shownPr = shouldMoveToReviewed
                ? undefined
                : prStatus && prStatus !== pr.prStatus
                  ? {
                        ...pr,
                        prStatus,
                    }
                  : pr;
            if (shownPr === pr) {
                return;
            }
            appendUnchangedRows(index);
            pullRequests ||= queuedPullRequests.slice(0, index);
            nextUnchangedIndex = index + 1;
            if (shownPr) {
                pullRequests.push(shownPr);
            } else {
                verdictSentPrs.push(pr);
            }
        });
        appendUnchangedRows(queuedPullRequests.length);
        return {
            queue: pullRequests
                ? {
                      ...shownQueue,
                      reviewedPullRequests: verdictSentPrs.length
                          ? [
                                ...verdictSentPrs,
                                ...(shownQueue.reviewedPullRequests || []),
                            ]
                          : shownQueue.reviewedPullRequests,
                      pullRequests,
                  }
                : shownQueue,
            loadError: queueState.loadError,
        };
    });
}

const emptyLocalPullRequests: ReadonlyArray<Readonly<ReviewQueuePr>> = [];

/** Spares each lookup from rebuilding the route key index while the queues are unchanged. */
const reviewablePrsByReviewQueue = new WeakMap<
    Readonly<ReviewQueue>,
    WeakMap<ReadonlyArray<Readonly<ReviewQueuePr>>, ReadonlyMap<string, Readonly<ReviewQueuePr>>>
>();

/**
 * The PRs that can be selected for review, from this page load's queues only. Undefined until the
 * Review queue first answers. Review entries take precedence when both queues list the same PR.
 */
export function getReviewablePrsByRouteKey(prQueues: Readonly<PrQueues>) {
    const reviewQueue = prQueues[PrQueueKind.Review].queue;
    if (!reviewQueue) {
        return undefined;
    }
    const localPullRequests =
        prQueues[PrQueueKind.Local].queue?.pullRequests || emptyLocalPullRequests;
    const indexesByLocalList = getOrSetFromMap(reviewablePrsByReviewQueue, reviewQueue, () => {
        return new WeakMap();
    });
    return getOrSetFromMap(indexesByLocalList, localPullRequests, () => {
        const byRouteKey = new Map<string, Readonly<ReviewQueuePr>>();
        [
            reviewQueue.pullRequests,
            reviewQueue.reviewedPullRequests,
            localPullRequests,
        ].forEach((pullRequests) => {
            pullRequests?.forEach((pullRequest) => {
                getOrSetFromMap(byRouteKey, pullRequestRouteKey(pullRequest), () => pullRequest);
            });
        });
        return byRouteKey;
    });
}

/** Every repo with a pull request in any queue, each once, sorted by `owner/repoName`. */
export function listQueueRepos(prQueues: Readonly<PrQueues>) {
    const reposByKey = new Map<string, ReviewedRepo>();
    function collectRepos(pullRequests: ReadonlyArray<Readonly<ReviewQueuePr>> | undefined) {
        pullRequests?.forEach((pullRequest) => {
            getOrSetFromMap(reposByKey, toRepoKey(pullRequest), () => {
                return {
                    owner: pullRequest.owner,
                    repoName: pullRequest.repoName,
                };
            });
        });
    }
    getObjectTypedValues(prQueues).forEach((queueState) => {
        const shownQueue = findDisplayQueue(queueState);
        collectRepos(shownQueue?.pullRequests);
        collectRepos(shownQueue?.reviewedPullRequests);
    });
    return [...reposByKey]
        .toSorted(([firstKey], [secondKey]) => firstKey.localeCompare(secondKey))
        .map(
            ([
                ,
                repo,
            ]) => repo,
        );
}

/** The server's PR queues. Nothing loads until `startPolling`. */
export function createPrQueues() {
    const observable = new Observable<PrQueues>({
        defaultValue: mapObjectValues(prQueueCaches, (_kind, cache) => {
            return {
                queue: undefined,
                cachedQueue: cache.read(),
                loadError: undefined,
            };
        }),
    });
    const pollOrder = createPollResponseOrder();
    const lastResponse: {
        value:
            | Exclude<
                  PluginCallResponse<typeof reviewApi, 'readPrQueues'>,
                  {unchangedRevision: string}
              >
            | undefined;
    } = {
        value: undefined,
    };

    async function loadPrQueues() {
        const requestNumber = pollOrder.startRequest();
        const knownResponse = lastResponse.value;
        const response = await reviewClient
            .call('readPrQueues', {
                knownRevision: knownResponse?.revision,
            })
            .catch((error: unknown) => {
                const failure = {
                    loadError: extractErrorMessage(error),
                };
                return {
                    [PrQueueKind.Review]: failure,
                    [PrQueueKind.Local]: failure,
                };
            });
        if (!pollOrder.acceptResponse(requestNumber)) {
            return;
        }
        const queues =
            'unchangedRevision' in response
                ? response.unchangedRevision === knownResponse?.revision
                    ? knownResponse
                    : undefined
                : response;
        if (!queues || queues === lastResponse.value) {
            return;
        }
        lastResponse.value = queues;
        const previous = observable.value;
        const next = mapObjectValues(previous, (kind, current) => {
            const result = queues[kind];
            const receivedQueue = 'queue' in result ? result.queue : undefined;
            const loadError = 'loadError' in result ? result.loadError : undefined;
            const cachedQueue =
                receivedQueue && !check.deepEquals(current.cachedQueue, receivedQueue)
                    ? receivedQueue
                    : current.cachedQueue;
            const queue = receivedQueue ? cachedQueue : current.queue;
            if (cachedQueue !== current.cachedQueue) {
                prQueueCaches[kind].write(cachedQueue);
            }
            return queue === current.queue &&
                cachedQueue === current.cachedQueue &&
                loadError === current.loadError
                ? current
                : {
                      queue,
                      cachedQueue,
                      loadError,
                  };
        });
        if (
            next[PrQueueKind.Review] !== previous[PrQueueKind.Review] ||
            next[PrQueueKind.Local] !== previous[PrQueueKind.Local]
        ) {
            observable.setValue(next);
        }
    }

    return Object.assign(observable, {
        /**
         * Polls the queues while the browser window is visible, so the Review tab's count is
         * available from any activity. Returns the poll's remover.
         */
        startPolling() {
            /**
             * The server decides when GitHub is actually queried, so this only bounds how far the
             * shown queues lag behind the server's.
             */
            const stopPolling = startVisiblePoll({
                interval: {
                    seconds: 5,
                },
                poll: loadPrQueues,
            });
            return () => {
                stopPolling();
                pollOrder.discardPendingResponses();
            };
        },
    });
}
