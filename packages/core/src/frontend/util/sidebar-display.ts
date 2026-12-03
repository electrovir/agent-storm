import {
    finishedPrStatuses,
    type FolderInfo,
    PaneStatus,
    PrStatus,
    SidebarSorting,
} from '@agent-storm/common';
import {html} from 'element-vir';
import {
    createColoredIcon,
    createSizedIcon,
    LucideCheckIcon,
    LucideHourglassIcon,
    LucideLoaderIcon,
    LucideMinusIcon,
    LucideXIcon,
    Ring116Icon,
    Ring216Icon,
    Ring316Icon,
    Ring416Icon,
    Ring4Dot16Icon,
    tooltip,
    type TooltipOptions,
    ViraIcon,
    type ViraIconSvg,
    viraThemeByKeys,
    ViraThemeColorName,
} from 'vira';

const paneBusyIcon = createSizedIcon(LucideLoaderIcon, 12);
const paneIdleIcon = createSizedIcon(LucideMinusIcon, 12);
const paneExitedIcon = createSizedIcon(LucideXIcon, 12);
const paneStalledIcon = createSizedIcon(LucideHourglassIcon, 12);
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

export const prStatusTooltips: Record<PrStatus, string> = {
    [PrStatus.None]: '',
    [PrStatus.AwaitingReview]: 'Your review is requested, but it is not ready to review yet.',
    [PrStatus.ReviewStarted]: 'Ready for your review.',
    [PrStatus.ReReviewRequested]: 'You requested changes, and the PR awaits your review again.',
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
 * The PR status ring a folder's sidebar row shows. While an open PR's checkout has changes the PR
 * doesn't have yet, that's the local-changes ring instead, with both tooltips.
 */
export function getPrRingDisplay(folder: Readonly<FolderInfo>) {
    const showsLocalChanges = hasLocalPrChanges(folder);
    const statusTooltip =
        folder.prStatus === PrStatus.AwaitingOtherReviews && folder.prAwaitedReviewerCount
            ? `PR is waiting on ${folder.prAwaitedReviewerCount} other ${folder.prAwaitedReviewerCount === 1 ? 'reviewer' : 'reviewers'}.`
            : prStatusTooltips[folder.prStatus];

    return {
        showsLocalChanges,
        icon: showsLocalChanges ? localChangesIcon : prStatusIcons[folder.prStatus],
        tooltip: showsLocalChanges
            ? [
                  localChangesTooltip,
                  statusTooltip,
              ]
                  .filter(Boolean)
                  .join(' ')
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

const paneStatusColor: Record<PaneStatus, string> = {
    [PaneStatus.None]: String(viraThemeByKeys.grey.foreground.decoration.foreground.value),
    [PaneStatus.Busy]: String(viraThemeByKeys.pink.foreground.header.foreground.value),
    [PaneStatus.Stalled]: String(viraThemeByKeys.yellow.foreground.header.foreground.value),
    [PaneStatus.Idle]: String(viraThemeByKeys.grey.foreground.header.foreground.value),
    [PaneStatus.Exited]: String(viraThemeByKeys.red.foreground.header.foreground.value),
};

const paneStatusIcon: Record<PaneStatus, ViraIconSvg> = {
    [PaneStatus.None]: paneIdleIcon,
    [PaneStatus.Busy]: paneBusyIcon,
    [PaneStatus.Stalled]: paneStalledIcon,
    [PaneStatus.Idle]: paneIdleIcon,
    [PaneStatus.Exited]: paneExitedIcon,
};

/** Expects the rendering element's styles to define the `.chip` class. */
export function renderPaneChip(label: string, status: PaneStatus) {
    if (status === PaneStatus.None) {
        return html`
            <span class="chip" ${tooltip(`${label} pane: ${status}`, sidebarTooltipOptions)}></span>
        `;
    }
    const icon = paneStatusIcon[status];
    return html`
        <span
            class="chip"
            ?data-busy=${status === PaneStatus.Busy}
            style="color: ${paneStatusColor[status]};"
            ${tooltip(`${label} pane: ${status}`, sidebarTooltipOptions)}
        >
            <${ViraIcon.assign({
                icon,
            })}></${ViraIcon}>
        </span>
    `;
}
