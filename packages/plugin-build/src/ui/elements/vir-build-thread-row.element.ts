import {type FolderInfo, WatchModeStatus} from '@agent-storm/common';
import {
    defineAppElement,
    getPrRingDisplay,
    sidebarContextMenuOffset,
    sidebarFolderMenuStyles,
    sidebarTooltipOptions,
    spinAnimationCss,
    spinKeyframesCss,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {getOrSetFromMap, type SelectFrom} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {
    css,
    defineElementEvent,
    type DirectiveOutput,
    guard,
    html,
    type HTMLTemplateResult,
    listen,
    nothing,
    onDomCreated,
} from 'element-vir';
import {
    createColoredIcon,
    createSizedIcon,
    LucideEyeIcon,
    LucideEyeOffIcon,
    LucideFlagIcon,
    LucideGitBranchIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    tooltip,
    ViraIcon,
    type ViraIconSvg,
    ViraMenuTrigger,
    viraThemeByKeys,
    ViraThemeColorName,
} from 'vira';
import {type SidebarThread, ThreadStatus} from '../../build-api.js';
import {findWorktreeBranch} from '../../util/thread-timeline.js';
import {
    backgroundTaskSidebarStatusDisplay,
    companionQuestionSidebarStatusDisplay,
    type paneThreadSidebarStatus,
    questionSidebarStatusDisplay,
    sidebarStatusDisplays,
} from './thread-display.js';
import {unapprovedSettingsIcons} from './vir-folder-settings-modal.element.js';

const prStatusMarkupByFolder = new WeakMap<Readonly<FolderInfo>, DirectiveOutput>();
const folderStatusIconBindings = new WeakMap<
    Readonly<ViraIconSvg>,
    ReturnType<typeof ViraIcon.assign>
>();

type SidebarStatus = NonNullable<(typeof sidebarStatusDisplays)[ThreadStatus]['status']>;
const sidebarStatusMarkup = new WeakMap<SidebarStatus, HTMLTemplateResult>();
const emptyTrailingStatus = html`
    <span class="status"></span>
`;
const unreadReplyStatus = html`
    <span class="leading">
        <span class="unread-dot" role="img" aria-label="New reply"></span>
    </span>
`;

function renderSidebarStatus(status: SidebarStatus) {
    return getOrSetFromMap(sidebarStatusMarkup, status, () => {
        return html`
            <span
                class=${status.isSpinning ? 'leading spinner' : 'status has-status'}
                ${status.tooltip
                    ? tooltip(status.tooltip, {
                          delay: {
                              milliseconds: 300,
                          },
                      })
                    : nothing}
                style=${css`
                    color: ${viraThemeByKeys[status.color].foreground.body.foreground.value};
                `}
            >
                <${ViraIcon.assign({
                    icon: status.icon,
                })}></${ViraIcon}>
                ${status.isSpinning ? nothing : status.label || nothing}
            </span>
        `;
    });
}

function renderFolderStatus({
    icon,
    tooltip: statusTooltip,
}: Readonly<SelectFrom<ReturnType<typeof getPrRingDisplay>, {icon: true; tooltip: true}>>) {
    if (!icon) {
        return nothing;
    }
    const iconBinding = getOrSetFromMap(folderStatusIconBindings, icon, () => {
        return ViraIcon.assign({
            icon,
        });
    });
    return html`
        <span
            class="folder-status"
            ${statusTooltip ? tooltip(statusTooltip, sidebarTooltipOptions) : nothing}
        >
            <${iconBinding}></${ViraIcon}>
        </span>
    `;
}

const branchIcon = createColoredIcon(createSizedIcon(LucideGitBranchIcon, 12), {
    'vira-icon-stroke-color': viraThemeByKeys.grey.foreground.placeholder.foreground.value,
});

const priorityIcon = ViraIcon.assign({
    icon: createColoredIcon(createSizedIcon(LucideFlagIcon, 14), {
        'vira-icon-stroke-color': viraThemeByKeys.red.foreground.header.foreground.value,
    }),
});

function createWatchModeIconBinding(icon: Readonly<ViraIconSvg>, color: ViraThemeColorName) {
    return ViraIcon.assign({
        icon: createColoredIcon(createSizedIcon(icon, 14), {
            'vira-icon-stroke-color': viraThemeByKeys[color].foreground.header.foreground.value,
        }),
    });
}

const watchModeIconBindings: Record<WatchModeStatus, ReturnType<typeof ViraIcon.assign>> = {
    /** Only shown when watch mode stopped on its own, so its message says why. */
    [WatchModeStatus.Off]: createWatchModeIconBinding(LucideEyeOffIcon, ViraThemeColorName.grey),
    [WatchModeStatus.Watching]: createWatchModeIconBinding(LucideEyeIcon, ViraThemeColorName.grey),
    [WatchModeStatus.Working]: createWatchModeIconBinding(LucideEyeIcon, ViraThemeColorName.blue),
    [WatchModeStatus.Paused]: createWatchModeIconBinding(LucideEyeIcon, ViraThemeColorName.yellow),
};

const watchStatusMarkup = new WeakMap<Readonly<FolderInfo['watchMode']>, HTMLTemplateResult>();

function renderWatchStatus(watchMode: Readonly<FolderInfo['watchMode']>) {
    return getOrSetFromMap(watchStatusMarkup, watchMode, () => {
        const statusLabel =
            watchMode.status === WatchModeStatus.Off ? 'Watch mode stopped.' : 'Watch mode is on.';
        return html`
            <span
                class="watch-status"
                ${tooltip(
                    watchMode.message ? `${statusLabel} ${watchMode.message}` : statusLabel,
                    sidebarTooltipOptions,
                )}
            >
                <${watchModeIconBindings[watchMode.status]}></${ViraIcon}>
            </span>
        `;
    });
}

const threadMenuTrigger = ViraMenuTrigger.assign({
    trigger: PopoverTrigger.ContextMenu,
    popoverAnchor: PopoverAnchor.Mouse,
    popoverOffset: sidebarContextMenuOffset,
});

const settingsApprovalTooltip = tooltip(
    "This folder's Agent Storm settings file waits on your approval. Click to review it.",
    sidebarTooltipOptions,
);
const settingsApprovalIcon = ViraIcon.assign({
    icon: unapprovedSettingsIcons.file,
});

/** Aggregated activity across a sidebar thread's active peer chats. */
export type SidebarThreadActivity = Readonly<{
    status: ThreadStatus;
    isAskingQuestion: boolean;
    backgroundTaskCount: number;
    hasUnreadReply: boolean;
    hasActiveChat: boolean;
}>;

/** One thread in the Build sidebar: its title, status, and latest activity. */
export const VirBuildThreadRow = defineAppElement<{
    thread: Readonly<SidebarThread>;
    activity: Readonly<SidebarThreadActivity>;
    /** The folder the thread runs in, which carries its PR status. */
    folderInfo: Readonly<FolderInfo> | undefined;
    priorityTooltip: string | undefined;
    isActive: boolean;
    /** Shows the new-reply dot even while the row is active. */
    isMarkedUnread: boolean;
    isArchiving: boolean;
    /** The folder's working AI Review or AI Watch thread spinner, when no chat is spinning. */
    companionSpinner: typeof paneThreadSidebarStatus | undefined;
    /** Whether the folder's AI Review or AI Watch thread asks a question. */
    isCompanionAsking: boolean;
    /** Sizes the row for fingers, inside the mobile drawer. */
    mobileModal: boolean;
}>()({
    tagName: 'vir-build-thread-row',
    events: {
        selected: defineElementEvent<void>(),
        renamed: defineElementEvent<string>(),
        archived: defineElementEvent<void>(),
        priorityChanged: defineElementEvent<boolean>(),
        markedUnread: defineElementEvent<void>(),
        /** Whether watch mode should be on for the thread's folder. */
        watchChanged: defineElementEvent<boolean>(),
        /** The user asked to review the folder's settings file that waits on their approval. */
        settingsReviewOpened: defineElementEvent<void>(),
    },
    state() {
        return {
            /** The title being typed while renaming. Undefined when not renaming. */
            renameText: undefined as string | undefined,
            isMenuOpen: false,
        };
    },
    hostClasses: {
        'vir-build-thread-row-mobile'({inputs}) {
            return inputs.mobileModal;
        },
    },
    styles({hostClasses}) {
        return css`
            ${sidebarFolderMenuStyles}

            :host {
                display: block;
                min-height: 0;
            }

            /* A menu trigger is inline by default, which would shrink the row to its content. */
            ${ViraMenuTrigger} {
                display: flex;
            }

            .row {
                position: relative;
                display: flex;
                box-sizing: border-box;
                width: 100%;
                min-height: 22px;
                align-items: center;
                padding: 1px 5px 1px 20px;
                overflow: hidden;
                cursor: pointer;
                user-select: none;
                -webkit-user-select: none;
                outline: none;
                text-align: left;
                color: ${viraThemeByKeys.grey.foreground['small-body'].foreground.value};

                &:hover,
                &.menu-open {
                    background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                        .value};
                }

                &:focus-visible {
                    outline: 2px solid ${viraThemeByKeys.blue.foreground.body.foreground.value};
                    outline-offset: -2px;
                }

                &.active {
                    background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                        .value};
                }

                &.dim-while-running {
                    opacity: 0.7;
                    transition: opacity 120ms;

                    &:hover,
                    &:focus-within {
                        opacity: 1;
                    }
                }
            }

            .top {
                display: flex;
                flex-grow: 1;
                min-width: 0;
                min-height: 20px;
                align-items: center;
                gap: 10px;
            }

            .title {
                flex-grow: 1;
                min-width: 0;
                padding: 2px 0;
                overflow-wrap: anywhere;
                font-size: 13px;
                font-weight: 400;
                transition: opacity 120ms;

                &.receded {
                    opacity: 0.75;
                }
            }

            .row:hover .title.receded,
            .row:focus-visible .title.receded {
                opacity: 1;
            }

            .rename-input {
                flex-grow: 1;
                min-width: 0;
                box-sizing: border-box;
                padding: 0 4px;
                border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
                border-radius: 4px;
                outline: none;
                font: inherit;
                font-size: 13px;
                font-weight: 500;
                /** The sidebar turns off text selection, which Safari also applies to typing. */
                user-select: text;
                -webkit-user-select: text;
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                color: ${viraThemeByKeys.grey.foreground.body.foreground.value};

                &:focus {
                    border-color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                }
            }

            .trailing {
                position: relative;
                display: flex;
                flex-shrink: 0;
                min-width: 32px;
                height: 20px;
                align-items: center;
                justify-content: flex-end;
                gap: 6px;
            }

            .status {
                display: inline-flex;
                align-items: center;
                justify-content: flex-end;
                gap: 4px;
                font-size: 11px;
                font-variant-numeric: tabular-nums;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

                &.has-status {
                    font-weight: 500;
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

            .folder-status,
            .watch-status,
            .priority-status {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 16px;
                height: 16px;
                flex-shrink: 0;
            }

            .priority-status {
                height: 20px;
                margin-right: -6px;
            }

            .settings-approval {
                display: inline-flex;
                align-items: center;
                height: 20px;
                margin-right: -6px;
                padding: 0;
                flex-shrink: 0;
                border: none;
                background: none;
                cursor: pointer;
            }

            .unread-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background-color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            }

            ${hostClasses['vir-build-thread-row-mobile'].selector} {
                & .row {
                    min-height: 48px;
                    padding: 6px 16px 6px 32px;
                }

                & .top {
                    gap: 12px;
                }

                /* 16px also keeps iOS from zooming in when the rename input is focused. */
                & .title,
                & .rename-input {
                    font-size: 16px;
                }

                & .status,
                & .leading {
                    left: 10px;
                    width: 16px;
                }

                & .trailing {
                    height: 24px;
                }
            }

            ${spinKeyframesCss}
        `;
    },
    render({inputs, state, updateState, dispatch, events}) {
        const display = inputs.activity.isAskingQuestion
            ? questionSidebarStatusDisplay
            : inputs.isCompanionAsking
              ? companionQuestionSidebarStatusDisplay
              : inputs.activity.status === ThreadStatus.Idle && inputs.activity.backgroundTaskCount
                ? backgroundTaskSidebarStatusDisplay
                : sidebarStatusDisplays[inputs.activity.status];
        /** Spinning statuses sit in the row's left padding so they never shift the title. */
        const ownSpinnerStatus = display.status?.isSpinning ? display.status : undefined;
        const spinnerStatus = ownSpinnerStatus || inputs.companionSpinner;
        const trailingStatus = ownSpinnerStatus ? undefined : display.status;
        const isWatchOff = inputs.folderInfo?.watchMode.status === WatchModeStatus.Off;
        const shouldRecede = display.shouldRecede && !inputs.isActive;
        const folderInfo = inputs.folderInfo;
        const hasPrUrl = !!folderInfo?.prUrl;
        const worktreeBranch = hasPrUrl
            ? undefined
            : findWorktreeBranch({
                  thread: inputs.thread,
                  folderInfo,
              });
        const folderStatus = hasPrUrl
            ? getOrSetFromMap(prStatusMarkupByFolder, folderInfo, () => {
                  const display = getPrRingDisplay(folderInfo);
                  const markup = renderFolderStatus(display);
                  return guard(
                      [
                          display.icon,
                          display.tooltip,
                      ],
                      () => markup,
                  );
              })
            : worktreeBranch
              ? guard([worktreeBranch], () => {
                    return renderFolderStatus({
                        icon: branchIcon,
                        tooltip: worktreeBranch,
                    });
                })
              : nothing;

        function select() {
            dispatch(
                new events.selected({
                    detail: undefined,
                }),
            );
        }

        function archive() {
            dispatch(
                new events.archived({
                    detail: undefined,
                }),
            );
        }

        function startRename() {
            updateState({
                renameText: inputs.thread.title,
            });
        }

        function commitRename() {
            const title = state.renameText?.trim();
            updateState({
                renameText: undefined,
            });
            if (title && title !== inputs.thread.title) {
                dispatch(
                    new events.renamed({
                        detail: title,
                    }),
                );
            }
        }

        const title =
            state.renameText == undefined
                ? html`
                      <span class=${shouldRecede ? 'title receded' : 'title'}>
                          ${inputs.thread.title || 'New thread'}${inputs.thread.cwd !==
                              inputs.thread.repoPath && inputs.folderInfo?.git.dirty
                              ? '*'
                              : ''}
                      </span>
                  `
                : html`
                      <input
                          class="rename-input"
                          .value=${state.renameText}
                          aria-label="Thread title"
                          ${onDomCreated((element) => {
                              if (element instanceof HTMLInputElement) {
                                  element.focus();
                                  element.select();
                              }
                          })}
                          ${listen('input', (event) => {
                              updateState({
                                  renameText: extractEventTarget(event, HTMLInputElement).value,
                              });
                          })}
                          ${listen('keydown', (event) => {
                              event.stopPropagation();
                              if (event.key === 'Enter') {
                                  commitRename();
                              } else if (event.key === 'Escape') {
                                  updateState({
                                      renameText: undefined,
                                  });
                              }
                          })}
                          ${listen('blur', () => {
                              if (state.renameText != undefined) {
                                  commitRename();
                              }
                          })}
                          ${listen('click', (event) => {
                              event.stopPropagation();
                          })}
                          ${listen('dblclick', (event) => {
                              event.stopPropagation();
                          })}
                      />
                  `;

        const priorityTooltip = inputs.priorityTooltip;
        return html`
            <${threadMenuTrigger}
                ${listen(ViraMenuTrigger.events.openChange, (event) => {
                    updateState({
                        isMenuOpen: event.detail,
                    });
                })}
            >
                <div
                    slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                    role="button"
                    tabindex="0"
                    aria-label=${inputs.thread.title}
                    aria-current=${inputs.isActive ? 'page' : nothing}
                    class=${`row${inputs.isActive ? ' active' : ''}${
                        state.isMenuOpen ? ' menu-open' : ''
                    }${
                        shouldRecede && inputs.activity.status === ThreadStatus.Running
                            ? ' dim-while-running'
                            : ''
                    }`}
                    ${listen('click', select)}
                    ${listen('dblclick', startRename)}
                    ${listen('keydown', (event) => {
                        if (
                            event.target === event.currentTarget &&
                            [
                                'Enter',
                                ' ',
                            ].includes(event.key)
                        ) {
                            event.preventDefault();
                            select();
                        }
                    })}
                >
                    ${spinnerStatus
                        ? renderSidebarStatus(spinnerStatus)
                        : inputs.activity.hasUnreadReply &&
                            (!inputs.isActive || inputs.isMarkedUnread)
                          ? unreadReplyStatus
                          : nothing}
                    <div class="top">
                        ${check.isDefined(priorityTooltip)
                            ? guard([priorityTooltip], () => {
                                  return html`
                                      <span
                                          class="priority-status"
                                          ${tooltip(priorityTooltip, sidebarTooltipOptions)}
                                      >
                                          <${priorityIcon}></${ViraIcon}>
                                      </span>
                                  `;
                              })
                            : nothing}
                        ${inputs.folderInfo?.hasUnapprovedSettings
                            ? html`
                                  <button
                                      type="button"
                                      class="settings-approval"
                                      aria-label="Review this folder's Agent Storm settings file"
                                      ${settingsApprovalTooltip}
                                      ${listen('click', (event) => {
                                          event.stopPropagation();
                                          dispatch(
                                              new events.settingsReviewOpened({
                                                  detail: undefined,
                                              }),
                                          );
                                      })}
                                      ${listen('dblclick', (event) => {
                                          event.stopPropagation();
                                      })}
                                  >
                                      <${settingsApprovalIcon}></${ViraIcon}>
                                  </button>
                              `
                            : nothing}
                        ${title}
                        <span class="trailing">
                            ${trailingStatus
                                ? renderSidebarStatus(trailingStatus)
                                : emptyTrailingStatus}
                            ${folderInfo && (!isWatchOff || folderInfo.watchMode.message)
                                ? renderWatchStatus(folderInfo.watchMode)
                                : nothing}
                            ${folderStatus}
                        </span>
                    </div>
                </div>
                ${state.isMenuOpen
                    ? renderMenuItemEntries([
                          {
                              content: 'Rename',
                              onClick: startRename,
                          },
                          {
                              content: inputs.thread.isPriority
                                  ? 'Remove priority'
                                  : 'Mark as priority',
                              onClick() {
                                  dispatch(
                                      new events.priorityChanged({
                                          detail: !inputs.thread.isPriority,
                                      }),
                                  );
                              },
                          },
                          {
                              disabled:
                                  inputs.activity.hasUnreadReply || !inputs.activity.hasActiveChat,
                              content: 'Mark unread',
                              onClick() {
                                  dispatch(
                                      new events.markedUnread({
                                          detail: undefined,
                                      }),
                                  );
                              },
                          },
                          {
                              hidden: !folderInfo || (!hasPrUrl && isWatchOff),
                              content: isWatchOff ? 'Watch PR' : 'Stop watching PR',
                              iconOverride: isWatchOff ? LucideEyeIcon : LucideEyeOffIcon,
                              onClick() {
                                  dispatch(
                                      new events.watchChanged({
                                          detail: isWatchOff,
                                      }),
                                  );
                              },
                          },
                          {
                              disabled: inputs.isArchiving,
                              content: 'Archive',
                              onClick: archive,
                          },
                      ])
                    : nothing}
            </${ViraMenuTrigger}>
        `;
    },
});
