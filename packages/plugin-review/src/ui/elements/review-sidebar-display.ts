import {PrStatus, type ReviewQueue, type ReviewQueuePr} from '@agent-storm/common';
import {prStatusTooltips} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {getObjectTypedEntries, getObjectTypedValues, groupArrayBy} from '@augment-vir/common';
import {PrQueueKind} from '../../util/pr-queues.js';
import {toRepoKey} from '../../util/pr-reviews.js';

/** Matches a PR whose title, repo, number, author, or branch contains the query, ignoring case. */
export function filterPullRequestsBySearch(
    pullRequests: ReadonlyArray<ReviewQueuePr>,
    query: string,
) {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [...pullRequests];
    }
    return pullRequests.filter((pr) => {
        return [
            pr.title,
            `${pr.owner}/${pr.repoName}`,
            `#${pr.number}`,
            pr.author,
            pr.branchName,
        ].some((text) => text.toLowerCase().includes(needle));
    });
}

export type ReviewSidebarQueues = Readonly<
    Record<
        PrQueueKind,
        {
            /** Undefined until the server first answers, so the empty state doesn't flash. */
            queue: Readonly<ReviewQueue> | undefined;
            /** Why the server couldn't be reached. GitHub failures arrive in `queue.error` instead. */
            loadError: string | undefined;
        }
    >
>;

/** {@link prStatusTooltips} describe the viewer's own review, which an assignee doesn't give. */
const assigneePrStatusTooltips: Record<PrStatus, string> = {
    [PrStatus.None]: '',
    [PrStatus.AwaitingReview]: 'Awaiting review.',
    [PrStatus.ReviewStarted]: 'Ready for your review.',
    [PrStatus.ReReviewRequested]: 'Awaiting re-review.',
    [PrStatus.UnresolvedComments]: 'Unresolved comments.',
    [PrStatus.ChangesRequested]: 'Changes requested.',
    [PrStatus.OthersRequestedChanges]: 'Changes requested.',
    [PrStatus.Approved]: 'Approved.',
    [PrStatus.AwaitingOtherReviews]: 'Waiting on other reviews.',
    [PrStatus.ChecksFailed]: 'Checks failed.',
    [PrStatus.ReadyToMerge]: 'Ready to merge.',
    [PrStatus.Merged]: 'Merged.',
    [PrStatus.Closed]: 'Closed without merging.',
};

/** The Remote tab only marks where the viewer's own review stands. */
const reviewerPrStatuses: ReadonlyArray<PrStatus> = [
    PrStatus.AwaitingReview,
    PrStatus.ReReviewRequested,
    PrStatus.ReviewStarted,
    PrStatus.Approved,
    PrStatus.ChangesRequested,
];

export const queuePrStatusDisplays: Record<
    PrQueueKind,
    {
        shownStatuses: ReadonlyArray<PrStatus>;
        tooltips: Record<PrStatus, string>;
    }
> = {
    [PrQueueKind.Review]: {
        shownStatuses: reviewerPrStatuses,
        tooltips: prStatusTooltips,
    },
    [PrQueueKind.Local]: {
        shownStatuses: getObjectTypedValues(PrStatus),
        tooltips: assigneePrStatusTooltips,
    },
};

export const prQueueTabs: Record<
    PrQueueKind,
    {
        label: string;
        tooltip: string;
        emptyMessage: string;
    }
> = {
    [PrQueueKind.Review]: {
        label: 'Remote',
        tooltip:
            "PRs waiting on your review, assigned to you, or opened by you that aren't checked out in this Agent Storm instance's Build tab.",
        emptyMessage: 'No pull requests involving you are outside the Build tab.',
    },
    [PrQueueKind.Local]: {
        label: 'Local',
        tooltip:
            "PRs assigned to you that are already checked out in this Agent Storm instance's Build tab.",
        emptyMessage: 'No pull requests assigned to you are checked out in the Build tab.',
    },
};

/** PRs keep the server's order within each repo. */
export function groupByRepo(pullRequests: ReadonlyArray<ReviewQueuePr>) {
    return getObjectTypedEntries(
        groupArrayBy(pullRequests, toRepoKey, {
            useRequired: true,
        }),
    )
        .map(
            ([
                repo,
                repoPullRequests,
            ]) => {
                const firstPullRequest = assertWrap.isDefined(repoPullRequests[0]);
                return {
                    repo,
                    owner: firstPullRequest.owner,
                    repoName: firstPullRequest.repoName,
                    pullRequests: repoPullRequests,
                };
            },
        )
        .toSorted((first, second) => first.repo.localeCompare(second.repo));
}
