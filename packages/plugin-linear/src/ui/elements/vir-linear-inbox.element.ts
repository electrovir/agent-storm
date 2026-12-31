import {type AppContext, defineAppElement, formatLocalTime} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {asyncProp, classMap, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {type LinearNotification} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {linearIconStyles, renderAvatar, renderStateIcon} from '../../util/linear-icons.js';
import {type LinearState} from '../../util/linear-state.js';
import {linearMessageStyles} from '../linear-ui-shared.js';

/** Linear's inbox: the user's notifications, newest first. Opening one marks it read. */
export const VirLinearInbox = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    accountId: string;
}>()({
    tagName: 'vir-linear-inbox',
    events: {
        /** The identifier of the issue whose notification the user opened. */
        issueSelected: defineElementEvent<string>(),
    },
    state() {
        return {
            notifications: asyncProp({
                async updateCallback(accountId: string) {
                    return (
                        await linearClient.call('readInbox', {
                            accountId,
                        })
                    ).notifications;
                },
            }),
            /** Notifications read here since the inbox last loaded. */
            readIds: [] as ReadonlyArray<string>,
            readError: '',
        };
    },
    styles: css`
        ${linearIconStyles}
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            font-size: 13px;
        }

        .notification {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            padding: 10px 12px;
            border: none;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            background: none;
            color: inherit;
            font: inherit;
            text-align: start;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            &.read {
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }
        }

        .unread-dot {
            flex-shrink: 0;
            width: 6px;
            height: 6px;
            margin-top: 6px;
            border-radius: 50%;
            background-color: ${viraThemeByKeys.blue.foreground.body.foreground.value};

            .read & {
                visibility: hidden;
            }
        }

        .content {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            gap: 2px;
            min-width: 0;
        }

        .issue {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            font-weight: 500;

            .read & {
                font-weight: 400;
            }
        }

        .ellipsis {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .summary,
        .time {
            flex-shrink: 0;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .empty,
        .error {
            padding: 32px 16px;
            text-align: center;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        state.notifications.update(inputs.accountId);

        async function open(notification: Readonly<LinearNotification>) {
            if (notification.issue) {
                dispatch(
                    new events.issueSelected({
                        detail: notification.issue.identifier,
                    }),
                );
            }
            if (notification.isRead || state.readIds.includes(notification.id)) {
                return;
            }
            updateState({
                readIds: [
                    ...state.readIds,
                    notification.id,
                ],
            });
            const workspace = inputs.linearState.workspaces.value[inputs.accountId];
            if (workspace) {
                inputs.linearState.workspaces.setValue({
                    ...inputs.linearState.workspaces.value,
                    [inputs.accountId]: {
                        ...workspace,
                        unreadNotificationCount: Math.max(workspace.unreadNotificationCount - 1, 0),
                    },
                });
            }
            try {
                await linearClient.call('markNotificationRead', {
                    accountId: inputs.accountId,
                    id: notification.id,
                });
            } catch (error) {
                updateState({
                    readError: extractErrorMessage(error),
                });
            }
        }

        if (state.notifications.isError()) {
            return html`
                <span class="error">${extractErrorMessage(state.notifications.value)}</span>
            `;
        } else if (!state.notifications.isResolved()) {
            return html`
                <span class="empty">Loading…</span>
            `;
        } else if (state.notifications.value.length) {
            return html`
                ${state.readError
                    ? html`
                          <span class="error">${state.readError}</span>
                      `
                    : nothing}
                ${state.notifications.value.map((notification) => {
                    return html`
                        <button
                            class=${classMap({
                                notification: true,
                                read:
                                    notification.isRead || state.readIds.includes(notification.id),
                            })}
                            ${listen('click', async () => {
                                await open(notification);
                            })}
                        >
                            <span class="unread-dot"></span>
                            ${renderAvatar(notification.actor || undefined)}
                            <span class="content">
                                ${notification.issue
                                    ? html`
                                          <span class="issue">
                                              ${renderStateIcon(notification.issue.state)}
                                              <span class="ellipsis">
                                                  ${notification.issue.identifier}
                                                  ${notification.issue.title}
                                              </span>
                                          </span>
                                      `
                                    : nothing}
                                <span class="summary ellipsis">
                                    ${[
                                        notification.actor?.name,
                                        notification.summary,
                                    ]
                                        .filter(check.isTruthy)
                                        .join(' · ')}
                                    ${notification.commentBody
                                        ? `: ${notification.commentBody}`
                                        : ''}
                                </span>
                            </span>
                            <span class="time">
                                ${formatLocalTime(notification.createdAtMs, {
                                    hourCycle: inputs.context.hourCycle,
                                    month: 'short',
                                    day: 'numeric',
                                })}
                            </span>
                        </button>
                    `;
                })}
            `;
        } else {
            return html`
                <span class="empty">No notifications.</span>
            `;
        }
    },
});
