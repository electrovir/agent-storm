import {check} from '@augment-vir/assert';
import {removeDuplicates, type Overwrite} from '@augment-vir/common';
import {defineShape, enumShape, nullableShape, optionalShape} from 'object-shape-tester';
import {PrStatus} from './enums.js';
import {
    failedCheckResults,
    RawCheckResult,
    RawMergeState,
    RawPrState,
    RawReviewDecision,
    RawReviewState,
} from './github-raw-enums.js';

/** One open PR as the server's repo PRs GraphQL query and the review queue's query fetch it. */
export const openPrNodeShape = defineShape({
    url: '',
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
    return removeDuplicates(
        Array.from(ownerLines.matchAll(/@[\w-]+/g)).map((tag) => tag[0].slice(1)),
    );
}

type ReviewedPr = Readonly<
    Overwrite<
        Pick<OpenPrNode, 'body' | 'author'>,
        {
            latestOpinionatedReviews: Readonly<{
                nodes: ReadonlyArray<OpenPrNode['latestOpinionatedReviews']['nodes'][number]>;
            }>;
        }
    >
>;

/** Pull-request-vir skips the author's own rules and counts only approvals. */
function listUnapprovedCodeOwners({body, author, latestOpinionatedReviews}: ReviewedPr) {
    return (parseInsertedCodeOwners(body) || []).filter((owner) => {
        return (
            owner.toLowerCase() !== author?.login.toLowerCase() &&
            !latestOpinionatedReviews.nodes.some((review) => {
                return (
                    review.state === RawReviewState.Approved &&
                    review.author?.login.toLowerCase() === owner.toLowerCase()
                );
            })
        );
    });
}

/**
 * How many reviewers the PR still waits on: the larger of its open review requests, the viewer's
 * own included, and its code owners who haven't approved. Code owners usually have a review request
 * too, so the two mostly overlap, but only the request count is fetched, so code owners can't be
 * matched against the requests.
 */
export function countAwaitedReviewers({
    body,
    author,
    latestOpinionatedReviews,
    reviewRequests,
}: Readonly<ReviewedPr & Pick<OpenPrNode, 'reviewRequests'>>) {
    return Math.max(
        reviewRequests.totalCount,
        listUnapprovedCodeOwners({
            body,
            author,
            latestOpinionatedReviews,
        }).length,
    );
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
        Pick<
            OpenPrNode,
            | 'mergeStateStatus'
            | 'reviewDecision'
            | 'body'
            | 'author'
            | 'headRef'
            | 'viewerLatestReviewRequest'
            | 'viewerDidAuthor'
            | 'reviewRequests'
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
    const reviews = latestOpinionatedReviews.nodes;
    const viewerReviewState = reviews.find((review) => review.viewerDidAuthor)?.state;
    /** GitHub doesn't let a PR's author approve or request changes on it. */
    const viewerVerdict =
        !viewerDidAuthor && check.isEnumValue(viewerReviewState, RawReviewState)
            ? viewerReviewPrStatuses[viewerReviewState]
            : undefined;
    const rollupState = headRef?.target?.statusCheckRollup?.state;
    const hasUnresolvedThread = reviewThreads.nodes.some((thread) => !thread.isResolved);
    const isViewerSignedOff = viewerDidAuthor || viewerVerdict === PrStatus.Approved;
    const isViewerDone = isViewerSignedOff && !hasUnresolvedThread;
    const hasUnapprovedCodeOwner = !!listUnapprovedCodeOwners({
        body,
        author,
        latestOpinionatedReviews,
    }).length;
    /**
     * `CLEAN` only means GitHub would allow the merge, which it does with the viewer's review
     * request still open when the repo doesn't require reviews.
     */
    if (viewerLatestReviewRequest) {
        return viewerVerdict === PrStatus.ChangesRequested
            ? PrStatus.ReReviewRequested
            : PrStatus.AwaitingReview;
    } else if (mergeStateStatus === RawMergeState.Clean) {
        return PrStatus.ReadyToMerge;
    } else if (
        isViewerSignedOff &&
        reviews.some((review) => {
            return !review.viewerDidAuthor && review.state === RawReviewState.ChangesRequested;
        })
    ) {
        return PrStatus.OthersRequestedChanges;
    } else if (
        isViewerDone &&
        /**
         * Pull-request-vir enforces code-owner review with a CI check rather than GitHub's own
         * rule, which leaves `reviewDecision` at `APPROVED` while a code owner still hasn't.
         */
        (reviewDecision === RawReviewDecision.ReviewRequired ||
            hasUnapprovedCodeOwner ||
            /**
             * Re-requesting a review leaves that reviewer's old approval in
             * `latestOpinionatedReviews`, while pull-request-vir counts them as not approved.
             */
            reviewRequests.totalCount > 0)
    ) {
        return PrStatus.AwaitingOtherReviews;
    } else if (
        isViewerDone &&
        check.isEnumValue(rollupState, RawCheckResult) &&
        failedCheckResults[rollupState]
    ) {
        return PrStatus.ChecksFailed;
    } else if (viewerVerdict === PrStatus.ChangesRequested) {
        return viewerVerdict;
    } else {
        return hasUnresolvedThread
            ? PrStatus.UnresolvedComments
            : viewerVerdict || PrStatus.AwaitingReview;
    }
}
