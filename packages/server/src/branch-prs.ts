import {PrStatus} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {filterObject, type SelectFrom} from '@augment-vir/common';
import {type AnyDuration} from 'date-vir';
import {type PrInfo, type RepoSlug} from './git.js';

type RepoPrCacheEntry = {
    fetchedAt: number;
    prsByBranch: ReadonlyMap<string, PrInfo>;
};

/**
 * Every PR the server knows about, by repo and then head branch. Both the folder sweeps and the
 * Review tab's queues keep their PRs here.
 *
 * Key: lowercase `${owner}/${name}`. See {@link repoCacheKey}.
 */
export const repoPrCache = new Map<string, RepoPrCacheEntry>();

export function repoCacheKey(repo: Readonly<RepoSlug> | string) {
    return (check.isString(repo) ? repo : `${repo.owner}/${repo.name}`).toLowerCase();
}

/**
 * The GitHub statuses each status held by {@link holdPrStatus} stands in for: the ones GitHub still
 * answers with before it shows the change. Any other answer means GitHub caught up.
 */
const heldStatusReplacements: Readonly<Record<PrStatus, ReadonlyArray<PrStatus>>> = {
    [PrStatus.None]: [],
    [PrStatus.AwaitingReview]: [],
    [PrStatus.ReviewStarted]: [],
    [PrStatus.ReReviewRequested]: [],
    [PrStatus.UnresolvedComments]: [],
    [PrStatus.ChangesRequested]: [
        PrStatus.AwaitingReview,
        PrStatus.ReviewStarted,
        PrStatus.ReReviewRequested,
        PrStatus.UnresolvedComments,
        PrStatus.Approved,
        PrStatus.AwaitingOtherReviews,
        PrStatus.ChecksFailed,
        PrStatus.ReadyToMerge,
    ],
    /** Unresolved threads outrank an approval, as they do in GitHub's own status. */
    [PrStatus.Approved]: [
        PrStatus.AwaitingReview,
        PrStatus.ReviewStarted,
        PrStatus.ReReviewRequested,
        PrStatus.ChangesRequested,
    ],
    [PrStatus.OthersRequestedChanges]: [],
    [PrStatus.AwaitingOtherReviews]: [],
    [PrStatus.ChecksFailed]: [],
    [PrStatus.ReadyToMerge]: [],
    [PrStatus.Merged]: [],
    [PrStatus.Closed]: [],
};

const heldPrDuration = {
    milliseconds: 15 * 60_000,
} as const satisfies AnyDuration;

/** By PR url. */
const heldPrStatuses = new Map<
    string,
    Readonly<{
        status: PrStatus;
        expiresAtMs: number;
    }>
>();

/**
 * Shows `status` for the PR at `url` in place of the cached GitHub answers that predate it, for a
 * change made in agent-storm that GitHub doesn't show yet. An undefined `status` drops the hold.
 */
export function holdPrStatus({
    url,
    status,
}: Readonly<{
    url: string;
    status: PrStatus | undefined;
}>) {
    if (status) {
        heldPrStatuses.set(url, {
            status,
            expiresAtMs: Date.now() + heldPrDuration.milliseconds,
        });
    } else {
        heldPrStatuses.delete(url);
    }
}

function readHeldPrStatus({url, status}: Readonly<SelectFrom<PrInfo, {url: true; status: true}>>) {
    const held = heldPrStatuses.get(url);
    if (!held) {
        return undefined;
    }
    const isHeld =
        heldStatusReplacements[held.status].includes(status) && Date.now() < held.expiresAtMs;
    if (!isHeld) {
        heldPrStatuses.delete(url);
        return undefined;
    }
    return held.status;
}

/**
 * `prInfo` with the status held for its PR by {@link holdPrStatus}. A GitHub answer that caught up,
 * or a hold GitHub never confirmed, ends the hold.
 */
export function applyHeldPrStatus(prInfo: Readonly<PrInfo>) {
    const status = readHeldPrStatus(prInfo);
    return status == undefined
        ? prInfo
        : {
              ...prInfo,
              status,
          };
}

/**
 * Records one PR fetched outside its repo's lookup. The repo's `fetchedAt` is left alone, so its
 * own lookup still refreshes on schedule. Fields `prInfo` leaves undefined keep their recorded
 * value while the branch's recorded PR is the same PR.
 */
export function recordBranchPr({
    owner,
    name,
    branchName,
    prInfo,
}: Readonly<
    RepoSlug & {
        branchName: string;
        prInfo: Readonly<PrInfo>;
    }
>) {
    const key = repoCacheKey({
        owner,
        name,
    });
    const cached = repoPrCache.get(key);
    const recorded = cached?.prsByBranch.get(branchName);
    const previous = recorded?.url === prInfo.url ? recorded : undefined;
    const updated = {
        ...prInfo,
        ...previous,
        ...(previous && filterObject(prInfo, (_key, value) => value !== undefined)),
    };
    if (previous && check.deepEquals(previous, updated)) {
        return previous;
    }
    repoPrCache.set(key, {
        fetchedAt: cached?.fetchedAt || 0,
        prsByBranch: new Map(cached?.prsByBranch).set(branchName, updated),
    });
    return updated;
}

/** Includes a held verdict when the recorded PR matches the lookup. */
export function readBranchPrStatus({
    owner,
    name,
    branchName,
    url,
    baseBranch,
    awaitedReviewers,
}: Parameters<PluginServerHost['readBranchPrStatus']>[0]) {
    const prInfo = repoPrCache
        .get(
            repoCacheKey({
                owner,
                name,
            }),
        )
        ?.prsByBranch.get(branchName);
    return prInfo?.url === url &&
        (baseBranch == undefined || prInfo.baseBranch === baseBranch) &&
        (awaitedReviewers == undefined ||
            check.deepEquals(prInfo.awaitedReviewers, awaitedReviewers))
        ? readHeldPrStatus(prInfo) || prInfo.status
        : undefined;
}
