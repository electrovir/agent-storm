import {reviewQueueResponseShape, type ReviewQueue, type ReviewQueuePr} from '@agent-storm/common';
import {defineSetting} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
    mapObjectValues,
    type SelectFrom,
} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {checkValidShape} from 'object-shape-tester';
import {createPollResponseOrder} from './poll-response-order.js';
import {
    getVerdictPrStatus,
    hasRecentVerdict,
    toRepoKey,
    type PrReviews,
    type ReviewedRepo,
} from './pr-reviews.js';
import {reviewClient} from './review-client.js';

/** The PR lists the Review sidebar switches between. */
export enum PrQueueKind {
    Review = 'review',
    Local = 'local',
}

/** The Review plugin's server call that reads each queue. */
const prQueueCalls: Readonly<Record<PrQueueKind, 'readReviewQueue' | 'readLocalQueue'>> = {
    [PrQueueKind.Review]: 'readReviewQueue',
    [PrQueueKind.Local]: 'readLocalQueue',
};

/** The server's last answer for each queue, shown on startup until it answers again. */
const prQueueCaches = mapObjectValues(prQueueCalls, (kind) => {
    return defineSetting<ReviewQueue | undefined>({
        key: `agent-storm:review:${kind}-queue-cache`,
        defaultValue: undefined,
        parse(raw) {
            const parsed: unknown = JSON.parse(raw);
            return checkValidShape(parsed, reviewQueueResponseShape) ? parsed : undefined;
        },
        serialize(value) {
            return value && JSON.stringify(value);
        },
    });
});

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
         * The server's queue from this page load. Undefined until it first answers. Unlike the
         * cached copy, this is current enough to decide which pull requests can be selected.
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

/** Spares each count from refiltering the queue for PRs that have a verdict. */
const queuedVerdictUrlsByVerdicts = new WeakMap<
    PrReviews['verdicts'],
    WeakMap<Readonly<ReviewQueue['pullRequests']>, ReadonlyArray<ReviewQueuePr['url']>> | undefined
>();

function getQueuedVerdictUrls(
    pullRequests: Readonly<ReviewQueue['pullRequests']>,
    verdicts: PrReviews['verdicts'],
) {
    const verdictUrlsByQueue = getOrSetFromMap(queuedVerdictUrlsByVerdicts, verdicts, () => {
        return getObjectTypedKeys(verdicts).length ? new WeakMap() : undefined;
    });
    return (
        verdictUrlsByQueue &&
        getOrSetFromMap(verdictUrlsByQueue, pullRequests, () => {
            return filterMap(
                pullRequests,
                ({url}) => (verdicts[url] ? url : undefined),
                check.isDefined,
            );
        })
    );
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
    /** Keeps the queue's own array when nothing is hidden, so its cached verdict URLs stay valid. */
    const pullRequests = hiddenKeys
        ? groupPullRequestsByHidden(queuedPullRequests, hiddenKeys).get(false)
        : queuedPullRequests;

    if (!pullRequests) {
        return 0;
    }
    return (
        getQueuedVerdictUrls(pullRequests, prReviews.verdicts)?.reduce((count, url) => {
            return hasRecentVerdict({
                prReviews,
                url,
                within: reviewQueueVerdictWindow,
            })
                ? count - 1
                : count;
        }, pullRequests.length) ?? pullRequests.length
    );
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
    return mapObjectValues(prQueues, (kind, queueState) => {
        const shownQueue = findDisplayQueue(queueState);
        if (
            !shownQueue ||
            !getQueuedVerdictUrls(shownQueue.pullRequests, prReviews.verdicts)?.length
        ) {
            return {
                queue: shownQueue,
                loadError: queueState.loadError,
            };
        }
        const verdictSentPrs: ReviewQueuePr[] = [];
        let pullRequests: ReviewQueuePr[] | undefined;
        shownQueue.pullRequests.forEach((pr, index) => {
            if (!prReviews.verdicts[pr.url]) {
                pullRequests?.push(pr);
                return;
            }
            const shouldMoveToReviewed =
                kind === PrQueueKind.Review &&
                hasRecentVerdict({
                    prReviews,
                    url: pr.url,
                    within: reviewQueueVerdictWindow,
                });
            const prStatus = shouldMoveToReviewed
                ? undefined
                : getVerdictPrStatus({
                      prReviews,
                      url: pr.url,
                      prStatus: pr.prStatus,
                  });
            const shownPr = shouldMoveToReviewed
                ? undefined
                : prStatus && prStatus !== pr.prStatus
                  ? {
                        ...pr,
                        prStatus,
                    }
                  : pr;
            if (shownPr !== pr) {
                pullRequests ||= shownQueue.pullRequests.slice(0, index);
            }
            if (shownPr) {
                pullRequests?.push(shownPr);
            } else {
                verdictSentPrs.push(pr);
            }
        });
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
    const pollOrders = mapObjectValues(prQueueCalls, () => createPollResponseOrder());

    async function loadPrQueue(kind: PrQueueKind) {
        const requestNumber = pollOrders[kind].startRequest();
        const response = await reviewClient.call(prQueueCalls[kind], {}).then(
            (queue) => {
                return {
                    queue,
                    loadError: undefined,
                };
            },
            (error: unknown) => {
                return {
                    queue: undefined,
                    loadError: extractErrorMessage(error),
                };
            },
        );
        if (!pollOrders[kind].acceptResponse(requestNumber)) {
            return;
        }
        const current = observable.value[kind];
        /** Every poll answers with a fresh copy, which would otherwise re-render every listener. */
        const cachedQueue =
            response.queue && !check.deepEquals(current.cachedQueue, response.queue)
                ? response.queue
                : current.cachedQueue;
        const queue = response.queue ? cachedQueue : current.queue;
        if (cachedQueue !== current.cachedQueue) {
            prQueueCaches[kind].write(cachedQueue);
        }
        if (
            queue !== current.queue ||
            cachedQueue !== current.cachedQueue ||
            response.loadError !== current.loadError
        ) {
            observable.setValue({
                ...observable.value,
                [kind]: {
                    queue,
                    cachedQueue,
                    loadError: response.loadError,
                },
            });
        }
    }

    function loadAllPrQueues() {
        getObjectTypedValues(PrQueueKind).forEach((kind) => {
            void loadPrQueue(kind);
        });
    }

    return Object.assign(observable, {
        /**
         * Loads the queues now and then keeps polling them, so the Review tab's count is available
         * from any tab. Returns the poll's remover.
         */
        startPolling() {
            loadAllPrQueues();
            /**
             * The server decides when GitHub is actually queried, so this only bounds how far the
             * shown queues lag behind the server's.
             */
            const pollHandle = setInterval(
                () => {
                    loadAllPrQueues();
                },
                convertDuration(
                    {
                        seconds: 5,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            );
            return () => {
                clearInterval(pollHandle);
            };
        },
    });
}
