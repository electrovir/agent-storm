import {
    type ActivityRoute,
    type AppContext,
    createSettingsTarget,
    defineAppElement,
    ScreenSize,
} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {classMap, css, html, type HtmlInterpolation, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronDownIcon,
    LucideChevronRightIcon,
    LucideCircleUserIcon,
    LucideInboxIcon,
    LucideLayersIcon,
    LucideRefreshCwIcon,
    LucideSettingsIcon,
    renderMenuItemEntries,
    ViraIcon,
    type ViraIconSvg,
    ViraMenuTrigger,
    viraThemeByKeys,
} from 'vira';
import {
    LinearFavoriteKind,
    LinearListKind,
    type LinearView,
    type LinearWorkspace,
} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {linearIconStyles, renderColorDot} from '../../util/linear-icons.js';
import {linearMemory} from '../../util/linear-memory.js';
import {inboxSegment, toListSegment} from '../../util/linear-routes.js';
import {
    clearLinearCache,
    findActiveAccount,
    findActiveWorkspace,
    findConnectedAccounts,
    isLinearConnected,
    type LinearState,
    refreshLinear,
} from '../../util/linear-state.js';
import {linearMessageStyles, renderIconButton} from '../linear-ui-shared.js';
import {linearSettingsSection} from './linear-settings-section.js';
import {VirLinearConnectPrompt} from './vir-linear-connect-prompt.element.js';

enum SidebarNesting {
    Nested = 'nested',
    NestedTwice = 'nested-twice',
}

const icons = {
    inbox: createSizedIcon(LucideInboxIcon, 14),
    myIssues: createSizedIcon(LucideCircleUserIcon, 14),
    teamIssues: createSizedIcon(LucideLayersIcon, 14),
    collapsed: createSizedIcon(LucideChevronRightIcon, 12),
    expanded: createSizedIcon(LucideChevronDownIcon, 12),
};

/** Where each kind of favorite opens. An issue opens over the page already shown. */
const favoriteSegments: Readonly<
    Record<
        LinearFavoriteKind,
        (
            params: Readonly<{
                id: string;
                activeSegment: string | undefined;
            }>,
        ) => ReadonlyArray<string>
    >
> = {
    [LinearFavoriteKind.View]({id}) {
        return [
            toListSegment({
                kind: LinearListKind.View,
                id,
            }),
        ];
    },
    [LinearFavoriteKind.Project]({id}) {
        return [
            toListSegment({
                kind: LinearListKind.Project,
                id,
            }),
        ];
    },
    [LinearFavoriteKind.Issue]({id, activeSegment}) {
        return [
            activeSegment ||
                toListSegment({
                    kind: LinearListKind.MyIssues,
                    id: '',
                }),
            id,
        ];
    },
};

/**
 * The Linear tab's sidebar, laid out like Linear's own: the inbox, the user's issues, favorites,
 * each team's issues, projects, and views, then the workspace's views.
 */
export const VirLinearSidebar = defineAppElement<{
    context: AppContext;
    route: ActivityRoute;
    linearState: LinearState;
    /** The first route segment of the page shown. */
    activeSegment: string | undefined;
}>()({
    tagName: 'vir-linear-sidebar',
    styles: css`
        ${linearIconStyles}
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            font-size: 13px;
            border-right: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        :host([data-mobile]) {
            font-size: 16px;
            border-right: none;
        }

        .header {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 4px;
            padding: 8px 5px 8px 12px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .header-title {
            flex-grow: 1;
            min-width: 0;
            overflow: hidden;
            font-weight: 600;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .org-trigger {
            display: flex;
            align-items: center;
            gap: 4px;
            max-width: 100%;
            min-width: 0;
            padding: 3px 6px;
            margin-left: -6px;
            border: none;
            border-radius: 4px;
            background: none;
            color: inherit;
            font: inherit;
            font-weight: 600;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }
        }

        .org-switcher-wrap {
            flex-grow: 1;
            min-width: 0;
        }

        .list {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;
            padding: 4px 0 32px;
        }

        .item {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 5px 12px;
            border: none;
            background: none;
            color: inherit;
            font: inherit;
            text-align: start;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            &.active {
                background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                    .value};
            }

            &.nested {
                padding-left: 28px;
            }

            &.nested-twice {
                padding-left: 44px;
            }
        }

        .section {
            margin-top: 12px;
            font-size: 12px;
            font-weight: 600;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .name {
            flex-grow: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .badge {
            flex-shrink: 0;
            padding: 0 6px;
            border-radius: 8px;
            font-size: 11px;
            background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
        }

        .empty,
        .error {
            padding: 16px 12px;
        }
    `,
    render({inputs, host}) {
        if (inputs.context.screenSize === ScreenSize.Mobile) {
            host.setAttribute('data-mobile', '');
        } else {
            host.removeAttribute('data-mobile');
        }
        const connection = inputs.linearState.connection.value;

        async function toggleCollapsed(key: string) {
            const currentConnection = inputs.linearState.connection.value;
            if (!currentConnection) {
                return;
            }
            const collapsedSidebarKeys = currentConnection.collapsedSidebarKeys.includes(key)
                ? currentConnection.collapsedSidebarKeys.filter(
                      (collapsedKey) => collapsedKey !== key,
                  )
                : [
                      ...currentConnection.collapsedSidebarKeys,
                      key,
                  ];
            /** Keeps a poll already in flight from undoing this toggle with its older answer. */
            inputs.linearState.readOrder.preferences++;
            inputs.linearState.connection.setValue({
                ...currentConnection,
                collapsedSidebarKeys,
            });
            try {
                inputs.linearState.connection.setValue(
                    await linearClient.call('writePreferences', {
                        collapsedSidebarKeys,
                    }),
                );
            } catch (error) {
                inputs.linearState.loadError.setValue(extractErrorMessage(error));
            }
        }

        function renderItem({
            icon,
            name,
            subPaths,
            nesting,
            badge,
        }: Readonly<{
            icon: HtmlInterpolation;
            name: string;
            subPaths: ReadonlyArray<string>;
            nesting?: SidebarNesting | undefined;
            badge?: number | undefined;
        }>) {
            return html`
                <button
                    class=${classMap({
                        item: true,
                        active: subPaths.length === 1 && subPaths[0] === inputs.activeSegment,
                        ...(nesting
                            ? {
                                  [nesting]: true,
                              }
                            : {}),
                    })}
                    ${listen('click', () => {
                        inputs.route.navigate(subPaths);
                    })}
                >
                    ${icon}
                    <span class="name">${name}</span>
                    ${badge
                        ? html`
                              <span class="badge">${badge}</span>
                          `
                        : nothing}
                </button>
            `;
        }

        function renderIcon(icon: ViraIconSvg) {
            return html`
                <${ViraIcon.assign({
                    icon,
                })}></${ViraIcon}>
            `;
        }

        function renderSection({
            key,
            title,
            nesting,
            content,
        }: Readonly<{
            key: string;
            title: HtmlInterpolation;
            nesting?: SidebarNesting | undefined;
            content: () => HtmlInterpolation;
        }>) {
            const isCollapsed = !!connection?.collapsedSidebarKeys.includes(key);
            return html`
                <button
                    class=${classMap({
                        item: true,
                        section: !nesting,
                        ...(nesting
                            ? {
                                  [nesting]: true,
                              }
                            : {}),
                    })}
                    ${listen('click', async () => {
                        await toggleCollapsed(key);
                    })}
                >
                    ${title} ${renderIcon(isCollapsed ? icons.collapsed : icons.expanded)}
                </button>
                ${isCollapsed ? nothing : content()}
            `;
        }

        function renderView(view: Readonly<LinearView>, nesting?: SidebarNesting | undefined) {
            return renderItem({
                icon: renderColorDot(view.color),
                name: view.name,
                nesting,
                subPaths: [
                    toListSegment({
                        kind: LinearListKind.View,
                        id: view.id,
                    }),
                ],
            });
        }

        function renderWorkspace(workspace: Readonly<LinearWorkspace>) {
            const views = connection?.isFavoritesOnly
                ? workspace.views.filter((view) => view.isFavorite)
                : workspace.views;
            const workspaceViews = views.filter((view) => !view.teamId);
            return html`
                ${renderItem({
                    icon: renderIcon(icons.inbox),
                    name: 'Inbox',
                    badge: workspace.unreadNotificationCount,
                    subPaths: [
                        inboxSegment,
                    ],
                })}
                ${renderItem({
                    icon: renderIcon(icons.myIssues),
                    name: 'My issues',
                    subPaths: [
                        toListSegment({
                            kind: LinearListKind.MyIssues,
                            id: '',
                        }),
                    ],
                })}
                ${workspace.favorites.length
                    ? renderSection({
                          key: 'favorites',
                          title: 'Favorites',
                          content() {
                              return workspace.favorites.map((favorite) => {
                                  return renderItem({
                                      icon: renderColorDot(favorite.color),
                                      name: favorite.name,
                                      subPaths: favoriteSegments[favorite.kind]({
                                          id: favorite.id,
                                          activeSegment: inputs.activeSegment,
                                      }),
                                  });
                              });
                          },
                      })
                    : nothing}
                ${renderSection({
                    key: 'teams',
                    title: 'Your teams',
                    content() {
                        return workspace.teams.map((team) => {
                            const teamViews = views.filter((view) => view.teamId === team.id);
                            return renderSection({
                                key: `team:${team.id}`,
                                title: html`
                                    ${renderColorDot(team.color)}
                                    <span class="name">${team.name}</span>
                                `,
                                content() {
                                    return html`
                                        ${renderItem({
                                            icon: renderIcon(icons.teamIssues),
                                            name: 'Issues',
                                            nesting: SidebarNesting.Nested,
                                            subPaths: [
                                                toListSegment({
                                                    kind: LinearListKind.Team,
                                                    id: team.id,
                                                }),
                                            ],
                                        })}
                                        ${team.projects.length
                                            ? renderSection({
                                                  key: `projects:${team.id}`,
                                                  title: html`
                                                      <span class="name">Projects</span>
                                                  `,
                                                  nesting: SidebarNesting.Nested,
                                                  content() {
                                                      return team.projects.map((project) => {
                                                          return renderItem({
                                                              icon: renderColorDot(project.color),
                                                              name: project.name,
                                                              nesting: SidebarNesting.NestedTwice,
                                                              subPaths: [
                                                                  toListSegment({
                                                                      kind: LinearListKind.Project,
                                                                      id: project.id,
                                                                  }),
                                                              ],
                                                          });
                                                      });
                                                  },
                                              })
                                            : nothing}
                                        ${teamViews.length
                                            ? renderSection({
                                                  key: `views:${team.id}`,
                                                  title: html`
                                                      <span class="name">Views</span>
                                                  `,
                                                  nesting: SidebarNesting.Nested,
                                                  content() {
                                                      return teamViews.map((view) => {
                                                          return renderView(
                                                              view,
                                                              SidebarNesting.NestedTwice,
                                                          );
                                                      });
                                                  },
                                              })
                                            : nothing}
                                    `;
                                },
                            });
                        });
                    },
                })}
                ${workspaceViews.length
                    ? renderSection({
                          key: 'workspace-views',
                          title: 'Views',
                          content() {
                              return workspaceViews.map((view) => renderView(view));
                          },
                      })
                    : nothing}
            `;
        }

        function renderList() {
            const workspace = findActiveWorkspace(inputs.linearState);
            if (!connection) {
                return html`
                    <span class="empty">Loading…</span>
                `;
            } else if (!isLinearConnected(connection)) {
                const firstError =
                    connection.accounts.find((account) => !!account.errorMessage)?.errorMessage ||
                    '';
                return html`
                    <${VirLinearConnectPrompt.assign({
                        context: inputs.context,
                        errorMessage: firstError,
                    })}></${VirLinearConnectPrompt}>
                `;
            } else if (workspace) {
                return renderWorkspace(workspace);
            } else {
                return inputs.linearState.loadError.value
                    ? nothing
                    : html`
                          <span class="empty">Loading…</span>
                      `;
            }
        }

        const connectedAccounts = findConnectedAccounts(connection);
        const activeAccount = findActiveAccount(inputs.linearState);

        const headerTitle =
            connectedAccounts.length > 1 && activeAccount
                ? html`
                      <span class="org-switcher-wrap">
                          <${ViraMenuTrigger.assign({})}>
                              <button
                                  class="org-trigger"
                                  slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                              >
                                  <span class="name">
                                      ${activeAccount.organizationName || 'Linear'}
                                  </span>
                                  ${renderIcon(icons.expanded)}
                              </button>
                              ${renderMenuItemEntries(
                                  connectedAccounts.map((account) => {
                                      const unread =
                                          inputs.linearState.workspaces.value[account.id]
                                              ?.unreadNotificationCount || 0;
                                      return {
                                          selected: account.id === activeAccount.id,
                                          content: unread
                                              ? `${account.organizationName || 'Linear'} (${unread})`
                                              : account.organizationName || 'Linear',
                                          onClick() {
                                              if (account.id === activeAccount.id) {
                                                  return;
                                              }
                                              inputs.linearState.activeAccountId.setValue(
                                                  account.id,
                                              );
                                              inputs.context.uiLayout.rememberSelection({
                                                  memory: linearMemory.selectedAccount,
                                                  value: account.id,
                                              });
                                              inputs.route.navigate([
                                                  toListSegment({
                                                      kind: LinearListKind.MyIssues,
                                                      id: '',
                                                  }),
                                              ]);
                                          },
                                      };
                                  }),
                              )}
                          </${ViraMenuTrigger}>
                      </span>
                  `
                : html`
                      <span class="header-title">
                          ${activeAccount?.organizationName || 'Linear'}
                      </span>
                  `;

        return html`
            <div class="header">
                ${headerTitle}
                ${renderIconButton({
                    icon: LucideRefreshCwIcon,
                    label: 'Reload from Linear',
                    async onClick() {
                        await clearLinearCache(inputs.linearState);
                        await refreshLinear({
                            state: inputs.linearState,
                        });
                    },
                })}
                ${renderIconButton({
                    icon: LucideSettingsIcon,
                    label: 'Linear settings',
                    onClick() {
                        inputs.context.openSettings(
                            createSettingsTarget({
                                section: linearSettingsSection,
                                details: undefined,
                            }),
                        );
                    },
                })}
            </div>
            <div class="list">
                ${inputs.linearState.loadError.value
                    ? html`
                          <span class="error">${inputs.linearState.loadError.value}</span>
                      `
                    : nothing}
                ${renderList()}
            </div>
        `;
    },
});
