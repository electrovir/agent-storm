// cspell:words meslo menlo

import {isOwedReviewStatus, PaneStatus, PrStatus, type ReviewQueuePr} from '@agent-storm/common';
import {
    defineAppElement,
    formatAwaitedReviewersTooltip,
    formatReviewNotReadyTooltip,
    prStatusIcons,
    sidebarContextMenuOffset,
    sidebarTooltipOptions,
    spinAnimationCss,
    spinKeyframesCss,
} from '@agent-storm/core/frontend';
import {colorCss} from '@electrovir/color';
import {css, defineElementEvent, html, type HTMLTemplateResult, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideCircleExclamationPointIcon,
    LucideEyeIcon,
    LucideEyeOffIcon,
    LucideLoaderIcon,
    LucideRotateCwIcon,
    LucideShieldQuestionMarkIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    tooltip,
    ViraIcon,
    type ViraIconSvg,
    ViraLink,
    ViraMenuTrigger,
    viraThemeByKeys,
    ViraThemeColorName,
} from 'vira';
import {renderGitHubHtml} from '../../util/github-markdown.js';
import {PrQueueKind} from '../../util/pr-queues.js';
import {queuePrStatusDisplays} from './review-sidebar-display.js';

function renderAiStatus({
    className,
    statusTooltip,
    icon,
    color,
    label,
}: Readonly<{
    className: string;
    statusTooltip: string;
    icon: ViraIconSvg;
    color: ViraThemeColorName;
    label: string | undefined;
}>) {
    return html`
        <span
            class=${className}
            ${tooltip(statusTooltip, sidebarTooltipOptions)}
            style=${css`
                color: ${viraThemeByKeys[color].foreground.body.foreground.value};
            `}
        >
            <${ViraIcon.assign({
                icon,
            })}></${ViraIcon}>
            ${label || nothing}
        </span>
    `;
}

/** Matches the Build sidebar's thread statuses: the spinner sits in the row's left padding. */
const busyAiStatus = renderAiStatus({
    className: 'leading spinner',
    statusTooltip: 'The AI is working on this pull request.',
    icon: createSizedIcon(LucideLoaderIcon, 12),
    color: ViraThemeColorName.pink,
    label: undefined,
});

/**
 * Idle and missing AI threads show nothing, like idle Build threads. Busy shows as the leading
 * `busyAiStatus` spinner instead.
 */
const trailingAiStatuses: Record<PaneStatus, HTMLTemplateResult | undefined> = {
    [PaneStatus.None]: undefined,
    [PaneStatus.Idle]: undefined,
    [PaneStatus.Busy]: undefined,
    [PaneStatus.Stalled]: renderAiStatus({
        className: 'status',
        statusTooltip: 'The AI is waiting for your answer or approval.',
        icon: createSizedIcon(LucideShieldQuestionMarkIcon, 12),
        color: ViraThemeColorName.yellow,
        label: 'Needs you',
    }),
    [PaneStatus.Exited]: renderAiStatus({
        className: 'status',
        statusTooltip: 'The AI session ended with an error. Open the pull request to see why.',
        icon: createSizedIcon(LucideCircleExclamationPointIcon, 12),
        color: ViraThemeColorName.red,
        label: 'Failed',
    }),
};

/** One pull request in the Review sidebar, with its AI status, assignees, PR status, and menu. */
export const VirReviewSidebarRow = defineAppElement<{
    pr: Readonly<ReviewQueuePr>;
    /** Decides which statuses get an icon and what their tooltips say. */
    queueKind: PrQueueKind;
    isActive: boolean;
    /** The PR this one is stacked on is listed too, which draws the connector to it. */
    isUnderParent: boolean;
    /** The user hid the PR, so its menu offers to unhide it. */
    isHidden: boolean;
    mobileModal?: boolean | undefined;
}>()({
    tagName: 'vir-review-sidebar-row',
    events: {
        rowClicked: defineElementEvent<ReviewQueuePr>(),
        restartPanesRequested: defineElementEvent<ReviewQueuePr>(),
        hiddenToggled: defineElementEvent<ReviewQueuePr>(),
    },
    state() {
        return {
            isMenuOpen: false,
        };
    },
    styles: css`
        :host {
            display: block;
        }

        ${spinKeyframesCss}

        /* A menu trigger is inline by default, which would shrink the row to its content. */
        ${ViraMenuTrigger} {
            display: flex;
        }

        /* The menu trigger wraps the row in a button, which centers its text. */
        .row {
            position: relative;
            flex-grow: 1;
            box-sizing: border-box;
            min-height: 22px;
            text-align: start;
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 1px 5px 1px 20px;
            cursor: pointer;
            user-select: none;
            font-size: 13px;
            font-weight: 400;
            letter-spacing: normal;
            color: ${viraThemeByKeys.grey.foreground['small-body'].foreground.value};

            &:hover,
            &[data-menu-open] {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            &[data-active] {
                background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                    .value};
            }

            &[data-draft] {
                opacity: 0.5;
            }

            &[data-mobile] {
                min-height: 48px;
                gap: 12px;
                padding: 6px 16px 6px 32px;
                font-size: 16px;
            }
        }

        .leading {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 4px;
            display: flex;
            width: 12px;
            align-items: center;
            justify-content: center;
        }

        .spinner ${ViraIcon} {
            ${spinAnimationCss}
        }

        .row[data-mobile] .leading {
            left: 10px;
            width: 16px;
        }

        .chain-connector {
            align-self: flex-start;
            flex-shrink: 0;
            width: 8px;
            height: 0.7em;
            margin-right: -6px;
            border-left: 1px solid ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            border-bottom: 1px solid ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .avatars {
            display: flex;
            align-items: center;
            flex-shrink: 0;
            margin-right: -6px;
        }

        .trailing {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 6px;
        }

        .status {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-size: 11px;
            font-weight: 500;
        }

        .pr-status {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 16px;
            height: 16px;
            flex-shrink: 0;
        }

        .avatar {
            width: 16px;
            height: 16px;
            border-radius: 50%;

            & + & {
                margin-left: -4px;
            }
        }

        .name {
            flex-grow: 1;
            min-width: 0;
            overflow-wrap: anywhere;
            padding: 2px 0;

            /* The title is one line of markdown, so only its inline code needs styling. */
            & code {
                padding: 0 3px;
                border-radius: 3px;
                font-family: 'MesloLGS NF', Menlo, monospace;
                font-size: 0.85em;
                ${colorCss(viraThemeByKeys.grey['behind-fg']['small-body'])};
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        /**
         * The viewer's own PR has no review of theirs to mark, so it shows what the Local tab
         * would.
         */
        const statusDisplay =
            queuePrStatusDisplays[inputs.pr.isViewerAuthor ? PrQueueKind.Local : inputs.queueKind];
        const statusIcon = statusDisplay.shownStatuses.includes(inputs.pr.prStatus)
            ? prStatusIcons[inputs.pr.prStatus]
            : undefined;
        const statusTooltip =
            inputs.pr.prStatus === PrStatus.AwaitingOtherReviews
                ? formatAwaitedReviewersTooltip({
                      prefix: statusDisplay.awaitedReviewersPrefix,
                      fallback: statusDisplay.tooltips[PrStatus.AwaitingOtherReviews],
                      awaitedReviewers: inputs.pr.prAwaitedReviewers,
                  })
                : statusDisplay.includeReviewNotReadyReason &&
                    isOwedReviewStatus(inputs.pr.prStatus)
                  ? formatReviewNotReadyTooltip({
                        prStatus: inputs.pr.prStatus,
                        reason: inputs.pr.prReviewNotReadyReason,
                    })
                  : statusDisplay.tooltips[inputs.pr.prStatus];

        return html`
            <${ViraMenuTrigger.assign({
                trigger: PopoverTrigger.ContextMenu,
                popoverAnchor: PopoverAnchor.Mouse,
                popoverOffset: sidebarContextMenuOffset,
            })}
                ${listen(ViraMenuTrigger.events.openChange, (event) => {
                    updateState({
                        isMenuOpen: event.detail,
                    });
                })}
            >
                <div
                    class="row"
                    slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                    ?data-active=${inputs.isActive}
                    aria-current=${inputs.isActive ? 'page' : nothing}
                    ?data-draft=${inputs.pr.isDraft}
                    ?data-menu-open=${state.isMenuOpen}
                    ?data-mobile=${inputs.mobileModal}
                    ${listen('click', () => {
                        dispatch(
                            new events.rowClicked({
                                detail: inputs.pr,
                            }),
                        );
                    })}
                >
                    ${inputs.pr.threadStatus === PaneStatus.Busy ? busyAiStatus : nothing}
                    ${inputs.isUnderParent
                        ? html`
                              <span class="chain-connector"></span>
                          `
                        : nothing}
                    <span class="avatars">
                        ${inputs.pr.assignees.map((assignee) => {
                            return html`
                                <img
                                    class="avatar"
                                    src=${assignee.avatarUrl}
                                    alt=${assignee.login}
                                    ${tooltip(assignee.login, sidebarTooltipOptions)}
                                />
                            `;
                        })}
                    </span>
                    <span class="name">
                        ${inputs.pr.titleHtml
                            ? renderGitHubHtml(inputs.pr.titleHtml)
                            : inputs.pr.title}
                    </span>
                    <span class="trailing">
                        ${trailingAiStatuses[inputs.pr.threadStatus] || nothing}
                        ${statusIcon
                            ? html`
                                  <span
                                      class="pr-status"
                                      ${tooltip(statusTooltip, sidebarTooltipOptions)}
                                  >
                                      <${ViraIcon.assign({
                                          icon: statusIcon,
                                      })}></${ViraIcon}>
                                  </span>
                              `
                            : nothing}
                    </span>
                </div>
                ${renderMenuItemEntries([
                    {
                        content: html`
                            <${ViraLink.assign({
                                link: {
                                    url: inputs.pr.url,
                                    newTab: true,
                                },
                                disableLinkStyles: true,
                            })}>
                                Open PR
                            </${ViraLink}>
                        `,
                    },
                    {
                        content: inputs.isHidden ? 'Unhide PR' : 'Hide PR',
                        iconOverride: inputs.isHidden ? LucideEyeIcon : LucideEyeOffIcon,
                        onClick() {
                            dispatch(
                                new events.hiddenToggled({
                                    detail: inputs.pr,
                                }),
                            );
                        },
                    },
                    {
                        content: 'Restart panes',
                        iconOverride: LucideRotateCwIcon,
                        onClick() {
                            dispatch(
                                new events.restartPanesRequested({
                                    detail: inputs.pr,
                                }),
                            );
                        },
                    },
                ])}
            </${ViraMenuTrigger}>
        `;
    },
});
