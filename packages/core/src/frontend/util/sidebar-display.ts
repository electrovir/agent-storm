import {
    type AwaitedReviewers,
    finishedPrStatuses,
    type FolderInfo,
    isOwedReviewStatus,
    type OwedReviewStatus,
    PrReviewNotReadyReason,
    PrStatus,
    SidebarSorting,
} from '@agent-storm/common';
import {joinWithFinalConjunction} from '@augment-vir/common';
import {
    createColoredIcon,
    createSizedIcon,
    LucideCheckIcon,
    LucideXIcon,
    Ring116Icon,
    Ring216Icon,
    Ring316Icon,
    Ring416Icon,
    Ring4Dot16Icon,
    type TooltipOptions,
    type ViraIconSvg,
    viraThemeByKeys,
    ViraThemeColorName,
} from 'vira';

const mergedCheckIcon = createColoredIcon(createSizedIcon(LucideCheckIcon, 14), {
    'vira-icon-stroke-color': viraThemeByKeys.green.foreground.header.foreground.value,
});
const closedXIcon = createColoredIcon(createSizedIcon(LucideXIcon, 14), {
    'vira-icon-stroke-color': viraThemeByKeys.red.foreground.header.foreground.value,
});

/** Every sidebar tooltip's hover delay, much shorter than the browser's own `title` delay. */
export const sidebarTooltipOptions: TooltipOptions = {
    delay: {
        milliseconds: 150,
    },
};

function createPrRingIcon(icon: Readonly<ViraIconSvg>, fill: ViraThemeColorName) {
    return createColoredIcon(icon, {
        'vira-icon-stroke-color': viraThemeByKeys.grey.foreground.decoration.foreground.value,
        'vira-icon-fill-color': viraThemeByKeys[fill].foreground.header.foreground.value,
    });
}

export const prStatusIcons: Record<PrStatus, ViraIconSvg | undefined> = {
    [PrStatus.None]: undefined,
    [PrStatus.AwaitingReview]: createPrRingIcon(Ring116Icon, ViraThemeColorName.yellow),
    [PrStatus.ReviewStarted]: createPrRingIcon(Ring116Icon, ViraThemeColorName.green),
    [PrStatus.ReReviewRequested]: createPrRingIcon(Ring116Icon, ViraThemeColorName.red),
    [PrStatus.UnresolvedComments]: createPrRingIcon(Ring216Icon, ViraThemeColorName.yellow),
    [PrStatus.ChangesRequested]: createPrRingIcon(Ring316Icon, ViraThemeColorName.red),
    [PrStatus.OthersRequestedChanges]: createPrRingIcon(Ring216Icon, ViraThemeColorName.red),
    [PrStatus.Approved]: createPrRingIcon(Ring316Icon, ViraThemeColorName.green),
    [PrStatus.AwaitingOtherReviews]: createPrRingIcon(Ring416Icon, ViraThemeColorName.yellow),
    [PrStatus.ChecksFailed]: createPrRingIcon(Ring416Icon, ViraThemeColorName.red),
    [PrStatus.ReadyToMerge]: createPrRingIcon(Ring4Dot16Icon, ViraThemeColorName.green),
    [PrStatus.Merged]: mergedCheckIcon,
    [PrStatus.Closed]: closedXIcon,
};

/** Shown in place of an open PR's status while the checkout has changes the PR doesn't have yet. */
export const localChangesIcon = createPrRingIcon(Ring116Icon, ViraThemeColorName.grey);
export const localChangesTooltip = 'Has uncommitted or not pushed changes.';

const owedReviewOpenings: Readonly<Record<OwedReviewStatus, string>> = {
    [PrStatus.AwaitingReview]: 'Your review is requested, but',
    [PrStatus.ReReviewRequested]: 'You requested changes and were asked to review again, but',
};

export const prStatusTooltips: Record<PrStatus, string> = {
    [PrStatus.None]: '',
    [PrStatus.AwaitingReview]: `${owedReviewOpenings[PrStatus.AwaitingReview]} it is not ready to review yet.`,
    [PrStatus.ReviewStarted]: 'Ready for your review.',
    [PrStatus.ReReviewRequested]: `${owedReviewOpenings[PrStatus.ReReviewRequested]} it is not ready to review yet.`,
    [PrStatus.UnresolvedComments]: 'PR has unresolved comments.',
    [PrStatus.ChangesRequested]: 'You requested changes on this PR.',
    [PrStatus.OthersRequestedChanges]: 'Someone else requested changes on this PR.',
    [PrStatus.Approved]: 'You approved this PR.',
    [PrStatus.AwaitingOtherReviews]: 'PR is waiting on other reviews.',
    [PrStatus.ChecksFailed]: 'PR checks failed.',
    [PrStatus.ReadyToMerge]: 'PR is ready to merge.',
    [PrStatus.Merged]: 'PR was merged.',
    [PrStatus.Closed]: 'PR was closed without merging.',
};

function hasLocalPrChanges({prUrl, prStatus, git}: Readonly<FolderInfo>) {
    return !!prUrl && !finishedPrStatuses[prStatus] && (git.dirty || git.notPushed);
}

/**
 * Names the awaited reviewers in the `AwaitingOtherReviews` tooltip, counting any whose names are
 * unknown as other reviewers. Returns `fallback` when there are no names and no count.
 */
export function formatAwaitedReviewersTooltip({
    prefix,
    fallback,
    awaitedReviewers,
}: Readonly<{
    prefix: string;
    fallback: string;
    awaitedReviewers: Readonly<AwaitedReviewers> | undefined;
}>) {
    const names = awaitedReviewers?.names || [];
    const hiddenCount = (awaitedReviewers?.count || 0) - names.length;
    const parts = hiddenCount
        ? [
              ...names,
              `${hiddenCount} other ${hiddenCount === 1 ? 'reviewer' : 'reviewers'}`,
          ]
        : names;
    return parts.length ? `${prefix} ${joinWithFinalConjunction(parts)}.` : fallback;
}

const reviewNotReadyReasonClauses: Readonly<Record<PrReviewNotReadyReason, string>> = {
    [PrReviewNotReadyReason.WatchModeWorking]: 'watch mode is still working on this PR',
    [PrReviewNotReadyReason.ChecksRunning]: 'PR checks are still running',
    [PrReviewNotReadyReason.ManualReviewNotStarted]: 'manual review has not started yet',
    [PrReviewNotReadyReason.ManualReviewStarting]: 'manual review is still starting',
    [PrReviewNotReadyReason.WritingReviewExplanations]:
        'AI review explanations are still being written',
    [PrReviewNotReadyReason.ManualReviewAborted]: 'manual review was aborted',
    [PrReviewNotReadyReason.ManualReviewPostFailed]: 'posting your previous review failed',
    [PrReviewNotReadyReason.ManualReviewUpdating]: 'a manual review action is still running',
};

/**
 * Explains why an `AwaitingReview` or `ReReviewRequested` PR is not ready to review yet, falling
 * back to {@link prStatusTooltips} when no specific reason is known.
 */
export function formatReviewNotReadyTooltip({
    prStatus,
    reason,
}: Readonly<{
    prStatus: OwedReviewStatus;
    reason: PrReviewNotReadyReason | undefined;
}>) {
    if (!reason) {
        return prStatusTooltips[prStatus];
    }
    return `${owedReviewOpenings[prStatus]} ${reviewNotReadyReasonClauses[reason]}.`;
}

/**
 * The PR status ring a folder's sidebar row shows. While an open PR's checkout has changes the PR
 * doesn't have yet, that's the local-changes ring instead, with both tooltips.
 */
export function getPrRingDisplay(folder: Readonly<FolderInfo>) {
    const showsLocalChanges = hasLocalPrChanges(folder);
    const statusTooltip =
        folder.prStatus === PrStatus.AwaitingOtherReviews
            ? formatAwaitedReviewersTooltip({
                  prefix: 'PR is waiting on',
                  fallback: prStatusTooltips[PrStatus.AwaitingOtherReviews],
                  awaitedReviewers: folder.prAwaitedReviewers,
              })
            : isOwedReviewStatus(folder.prStatus)
              ? formatReviewNotReadyTooltip({
                    prStatus: folder.prStatus,
                    reason: folder.prReviewNotReadyReason,
                })
              : prStatusTooltips[folder.prStatus];

    return {
        showsLocalChanges,
        icon: showsLocalChanges ? localChangesIcon : prStatusIcons[folder.prStatus],
        tooltip: showsLocalChanges
            ? statusTooltip
                ? `${localChangesTooltip} ${statusTooltip}`
                : localChangesTooltip
            : statusTooltip,
    };
}

/**
 * Sidebar status sort order, higher first. This only orders rows: which status a PR gets is decided
 * by the server's `toOpenPrStatus`, where unresolved comments outrank only an approval, so this
 * order deliberately differs from that precedence. Negative for statuses with no ring worth
 * ranking, which sort below the local-changes ring's 0.
 */
export const prRingRanks: Readonly<Record<PrStatus, number>> = {
    [PrStatus.None]: -1,
    [PrStatus.Closed]: -1,
    [PrStatus.Approved]: 1,
    [PrStatus.ChangesRequested]: 2,
    [PrStatus.ChecksFailed]: 3,
    [PrStatus.AwaitingOtherReviews]: 4,
    [PrStatus.OthersRequestedChanges]: 5,
    [PrStatus.AwaitingReview]: 6,
    [PrStatus.ReReviewRequested]: 7,
    [PrStatus.ReviewStarted]: 8,
    [PrStatus.UnresolvedComments]: 9,
    [PrStatus.ReadyToMerge]: 10,
    [PrStatus.Merged]: 11,
};

/** The folder's {@link prRingRanks} entry, or 0 while it shows the local-changes ring. */
export function getPrRingRank(folder: Readonly<FolderInfo>) {
    return hasLocalPrChanges(folder) ? 0 : prRingRanks[folder.prStatus];
}

/** In the order the sidebar menus list them. */
export const sidebarSortingLabels: Readonly<Record<SidebarSorting, string>> = {
    [SidebarSorting.Activity]: 'Sort by activity',
    [SidebarSorting.Date]: 'Sort by created',
    [SidebarSorting.Name]: 'Sort by name',
    [SidebarSorting.Status]: 'Sort by status',
    [SidebarSorting.Manual]: 'Sort manually',
};
