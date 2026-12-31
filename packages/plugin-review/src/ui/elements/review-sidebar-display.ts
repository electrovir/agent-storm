import {PrStatus, type ReviewQueue, type ReviewQueuePr} from '@agent-storm/common';
import {prStatusTooltips} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {
    getObjectTypedEntries,
    getObjectTypedValues,
    getOrSetFromMap,
    groupArrayBy,
    type SelectFrom,
} from '@augment-vir/common';
import {
    getHiddenPullRequestKeys,
    groupPullRequestsByHidden,
    PrQueueKind,
    pullRequestRouteKey,
} from '../../util/pr-queues.js';
import {toRepoKey} from '../../util/pr-reviews.js';

/** Spares each render from re-filtering a queue while the queue and the search text are unchanged. */
const searchMatchesByList = new WeakMap<
    ReadonlyArray<ReviewQueuePr>,
    Readonly<{needle: string; matches: ReadonlyArray<ReviewQueuePr>}>
>();

const searchFieldsByPr = new WeakMap<Readonly<ReviewQueuePr>, ReadonlyArray<string>>();

function readSearchFields(pr: Readonly<ReviewQueuePr>) {
    const cached = searchFieldsByPr.get(pr);
    if (cached) {
        return cached;
    }
    const fields = [
        pr.title.toLowerCase(),
        toRepoKey(pr).toLowerCase(),
        `#${pr.number}`.toLowerCase(),
        pr.author.toLowerCase(),
        pr.branchName.toLowerCase(),
    ];
    searchFieldsByPr.set(pr, fields);
    return fields;
}

/** Matches a PR whose title, repo, number, author, or branch contains the query, ignoring case. */
export function filterPullRequestsBySearch(
    pullRequests: ReadonlyArray<ReviewQueuePr>,
    query: string,
) {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return pullRequests;
    }
    const cached = searchMatchesByList.get(pullRequests);
    if (cached?.needle === needle) {
        return cached.matches;
    }
    const candidates = cached && needle.includes(cached.needle) ? cached.matches : pullRequests;
    const filtered = candidates.filter((pr) => {
        return readSearchFields(pr).some((field) => field.includes(needle));
    });
    const matches = filtered.length === candidates.length ? candidates : filtered;
    searchMatchesByList.set(pullRequests, {
        needle,
        matches,
    });
    return matches;
}

const emptyPullRequests: ReadonlyArray<ReviewQueuePr> = [];
/** Spares each render from recombining the reviewed lists while both are unchanged. */
const reviewedPullRequestsByInputs = new WeakMap<
    ReadonlyArray<ReviewQueuePr>,
    WeakMap<ReadonlyArray<ReviewQueuePr>, ReadonlyArray<ReviewQueuePr>>
>();

export function combineReviewedPullRequests({
    reviewed,
    hidden,
}: Readonly<{
    reviewed: ReadonlyArray<ReviewQueuePr> | undefined;
    hidden: ReadonlyArray<ReviewQueuePr> | undefined;
}>) {
    if (!reviewed?.length) {
        return hidden || emptyPullRequests;
    } else if (!hidden?.length) {
        return reviewed;
    }
    const listsByHidden = getOrSetFromMap(
        reviewedPullRequestsByInputs,
        reviewed,
        () => new WeakMap(),
    );
    return getOrSetFromMap(listsByHidden, hidden, () => {
        return [
            ...reviewed,
            ...hidden,
        ];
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
        awaitedReviewersPrefix: string;
        includeReviewNotReadyReason: boolean;
    }
> = {
    [PrQueueKind.Review]: {
        shownStatuses: reviewerPrStatuses,
        tooltips: prStatusTooltips,
        awaitedReviewersPrefix: 'PR is waiting on',
        includeReviewNotReadyReason: true,
    },
    [PrQueueKind.Local]: {
        shownStatuses: getObjectTypedValues(PrStatus),
        tooltips: assigneePrStatusTooltips,
        awaitedReviewersPrefix: 'Waiting on',
        includeReviewNotReadyReason: false,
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

/** Spares each render from regrouping a queue by repo while the queue is unchanged. */
const repoGroupsByList = new WeakMap<
    ReadonlyArray<ReviewQueuePr>,
    Readonly<ReturnType<typeof collectRepoGroups>>
>();

/** PRs keep the server's order within each repo. */
export function groupByRepo(pullRequests: ReadonlyArray<ReviewQueuePr>) {
    return getOrSetFromMap(repoGroupsByList, pullRequests, () => collectRepoGroups(pullRequests));
}

function collectRepoGroups(pullRequests: ReadonlyArray<ReviewQueuePr>) {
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

/**
 * The PR in the row below `pullRequest` in the sidebar's `queueKind` list, ignoring the sidebar's
 * search. Undefined when `pullRequest` is the list's last row or isn't in the list.
 */
export function findNextListedPullRequest({
    pullRequest,
    queues,
    queueKind,
    hiddenPullRequests,
}: Readonly<{
    pullRequest: Readonly<SelectFrom<ReviewQueuePr, {owner: true; repoName: true; number: true}>>;
    queues: ReviewSidebarQueues;
    queueKind: PrQueueKind;
    hiddenPullRequests: ReadonlyArray<string>;
}>) {
    const queuedPullRequests = queues[queueKind].queue?.pullRequests || [];
    const hiddenKeys = getHiddenPullRequestKeys(hiddenPullRequests);
    const listedGroups = groupByRepo(
        hiddenKeys
            ? groupPullRequestsByHidden(queuedPullRequests, hiddenKeys).get(false) || []
            : queuedPullRequests,
    );
    const repoKey = toRepoKey(pullRequest);
    const groupIndex = listedGroups.findIndex(({repo}) => repo === repoKey);
    const group = listedGroups[groupIndex];
    if (!group) {
        return undefined;
    }
    const routeKey = pullRequestRouteKey(pullRequest);
    const index = group.pullRequests.findIndex((listedPullRequest) => {
        return pullRequestRouteKey(listedPullRequest) === routeKey;
    });
    return index < 0
        ? undefined
        : group.pullRequests[index + 1] || listedGroups[groupIndex + 1]?.pullRequests[0];
}
