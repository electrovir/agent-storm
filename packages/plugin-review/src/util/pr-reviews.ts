import {
    GitHubReviewState,
    ManualReviewVerdict,
    PrStatus,
    type ReviewPr,
    type ReviewQueuePr,
} from '@agent-storm/common';
import {reportClientError} from '@agent-storm/core/frontend';
import {extractErrorMessage, omitObjectKeys, type SelectFrom} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {reviewClient} from './review-client.js';

/** The verdicts the Review pane's buttons send. */
export type ReviewVerdict = Exclude<ManualReviewVerdict, ManualReviewVerdict.Comment>;

export const reviewVerdicts: Record<
    ReviewVerdict,
    {
        /** What the PR's rings show as soon as the verdict is sent. */
        prStatus: PrStatus;
        /** The viewer's review the Review pane shows until GitHub returns the posted one. */
        reviewState: GitHubReviewState;
    }
> = {
    [ManualReviewVerdict.Approve]: {
        prStatus: PrStatus.Approved,
        reviewState: GitHubReviewState.Approved,
    },
    [ManualReviewVerdict.RequestChanges]: {
        prStatus: PrStatus.ChangesRequested,
        reviewState: GitHubReviewState.ChangesRequested,
    },
};

/** How long a sent verdict's status is shown in place of GitHub's, which lags behind it. */
export const verdictOverrideDuration = {
    minutes: 2,
} as const satisfies AnyDuration;

export type ReviewedRepo = SelectFrom<ReviewQueuePr, {owner: true; repoName: true}>;

export function toRepoKey({owner, repoName}: Readonly<ReviewedRepo>) {
    return `${owner}/${repoName}`;
}

type ReviewedBranch = SelectFrom<ReviewQueuePr, {owner: true; repoName: true; branchName: true}>;

/**
 * Keys {@link PrReviews.reviewPrs} by branch, so a Build folder and its PR's review share one entry.
 * Not interchangeable with a PR's route key, which keys by PR number.
 */
export function reviewPrKey({owner, repoName, branchName}: Readonly<ReviewedBranch>) {
    return `${toRepoKey({
        owner,
        repoName,
    })}>${branchName}`;
}

export type PrReviews = {
    /**
     * The Review pane's PR details, by {@link reviewPrKey}, so the Build and Review tabs show the
     * same copy of a branch's PR.
     */
    reviewPrs: Readonly<
        Record<
            string,
            | Readonly<{
                  number: number;
                  /** Undefined until the first fetch of this PR lands. */
                  details: ReviewPr | undefined;
                  isRefreshing: boolean;
                  loadError: string;
              }>
            | undefined
        >
    >;
    /** Approvals and change requests sent from either tab, by PR url. */
    verdicts: Readonly<
        Record<
            string,
            | Readonly<{
                  verdict: ReviewVerdict;
                  prStatus: PrStatus;
                  requestedAt: number;
              }>
            | undefined
        >
    >;
};

export type PrReviewsObservable = ReturnType<typeof createPrReviews>;

/** Whether a verdict was sent for the PR at `url` less than `within` ago. */
export function hasRecentVerdict({
    prReviews,
    url,
    within,
    now,
}: Readonly<{
    prReviews: Readonly<PrReviews>;
    url: string;
    within: AnyDuration;
    now?: number | undefined;
}>) {
    const verdict = prReviews.verdicts[url];
    return (
        !!verdict &&
        (now ?? Date.now()) - verdict.requestedAt <
            convertDuration(within, {
                milliseconds: true,
            }).milliseconds
    );
}

/**
 * The status a verdict sent for the PR at `url` will leave it in, while GitHub may not show it yet.
 * Undefined otherwise, including while the PR's polled `prStatus` shows unresolved comments, which
 * outrank an approval.
 */
export function getVerdictPrStatus({
    prReviews,
    url,
    prStatus,
    now,
}: Readonly<{
    prReviews: Readonly<PrReviews>;
    url: string;
    prStatus: PrStatus;
    now?: number | undefined;
}>) {
    const verdict = prReviews.verdicts[url];
    return verdict &&
        (prStatus !== PrStatus.UnresolvedComments ||
            verdict.prStatus === PrStatus.ChangesRequested) &&
        hasRecentVerdict({
            prReviews,
            url,
            within: verdictOverrideDuration,
            now,
        })
        ? verdict.prStatus
        : undefined;
}

/**
 * Puts the PR's status in the server's PR store, which every ring and watch mode read, and fetches
 * the folders again so the rings show it now. An undefined `status` drops it.
 */
async function holdPrStatus({
    url,
    status,
    refreshFolders,
}: Readonly<{
    url: string;
    status: PrStatus | undefined;
    refreshFolders: () => Promise<void>;
}>) {
    try {
        await reviewClient.call('holdPrStatus', {
            url,
            status,
        });
        await refreshFolders();
    } catch (error) {
        reportClientError({
            error,
            source: 'holdPrStatus',
        });
    }
}

/** PR details and sent verdicts, shared by every tab that reviews a PR. */
export function createPrReviews() {
    const observable = new Observable<PrReviews>({
        defaultValue: {
            reviewPrs: {},
            verdicts: {},
        },
    });

    function update(updateValue: Partial<PrReviews>) {
        observable.setValue({
            ...observable.value,
            ...updateValue,
        });
    }

    function updateReviewPr({
        key,
        ...reviewPr
    }: Readonly<
        NonNullable<PrReviews['reviewPrs'][string]> & {
            key: string;
        }
    >) {
        update({
            reviewPrs: {
                ...observable.value.reviewPrs,
                [key]: reviewPr,
            },
        });
    }

    /**
     * The latest `loadReviewPr` call per {@link reviewPrKey}, so an earlier call that answers late
     * doesn't overwrite a newer one's result.
     */
    const latestReviewPrRequests = new Map<string, number>();

    function clearVerdict(url: string) {
        update({
            verdicts: omitObjectKeys(observable.value.verdicts, [
                url,
            ]),
        });
    }

    async function recordVerdict({
        pullRequest,
        verdict,
        refreshFolders,
    }: Readonly<{
        pullRequest: Readonly<SelectFrom<ReviewQueuePr, {url: true}>>;
        verdict: ReviewVerdict;
        /** Fetches the app's folder list, which carries each folder's PR status. */
        refreshFolders: () => Promise<void>;
    }>) {
        update({
            verdicts: {
                ...observable.value.verdicts,
                [pullRequest.url]: {
                    verdict,
                    prStatus: reviewVerdicts[verdict].prStatus,
                    requestedAt: Date.now(),
                },
            },
        });
        await holdPrStatus({
            url: pullRequest.url,
            status: reviewVerdicts[verdict].prStatus,
            refreshFolders,
        });
    }

    return Object.assign(observable, {
        async loadReviewPr({
            number,
            forceRefresh,
            ...branch
        }: Readonly<
            ReviewedBranch & {
                number: number;
                forceRefresh: boolean;
            }
        >) {
            const key = reviewPrKey(branch);
            const requestId = (latestReviewPrRequests.get(key) ?? 0) + 1;
            latestReviewPrRequests.set(key, requestId);
            const previous = observable.value.reviewPrs[key];
            const details = previous?.number === number ? previous.details : undefined;
            updateReviewPr({
                key,
                number,
                details,
                isRefreshing: true,
                loadError: '',
            });
            try {
                const fetchedDetails = await reviewClient.call('readReviewPr', {
                    ...branch,
                    number,
                    forceRefresh,
                });
                if (latestReviewPrRequests.get(key) !== requestId) {
                    return;
                }
                updateReviewPr({
                    key,
                    number,
                    details: fetchedDetails,
                    isRefreshing: false,
                    loadError: '',
                });
            } catch (error) {
                if (latestReviewPrRequests.get(key) !== requestId) {
                    return;
                }
                updateReviewPr({
                    key,
                    number,
                    details,
                    isRefreshing: false,
                    loadError: extractErrorMessage(error),
                });
            }
        },
        /**
         * Shows the verdict's status while posting it through `sendVerdict`. Resolves to whether
         * the verdict was sent, after clearing the displayed status if the post failed.
         */
        async requestVerdict({
            sendVerdict,
            ...verdictRequest
        }: Readonly<
            Parameters<typeof recordVerdict>[0] & {
                /** Has the manual review post the review, resolving to whether it was sent. */
                sendVerdict: () => Promise<boolean>;
            }
        >) {
            const [
                ,
                isSent,
            ] = await Promise.all([
                recordVerdict(verdictRequest),
                sendVerdict(),
            ]);
            if (!isSent) {
                clearVerdict(verdictRequest.pullRequest.url);
                await holdPrStatus({
                    url: verdictRequest.pullRequest.url,
                    status: undefined,
                    refreshFolders: verdictRequest.refreshFolders,
                });
            }
            return isSent;
        },
        /** For a verdict that failed to post. */
        clearVerdict,
    });
}
