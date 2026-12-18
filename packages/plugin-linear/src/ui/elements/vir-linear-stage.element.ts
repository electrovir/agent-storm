import {type AppContext, defineAppElement} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {asyncProp, css, html, listen, nothing} from 'element-vir';
import {
    LucideArrowLeftIcon,
    LucidePanelLeftCloseIcon,
    LucidePanelLeftOpenIcon,
    LucidePlusIcon,
    LucideRefreshCwIcon,
    viraThemeByKeys,
} from 'vira';
import {LinearListKind, type LinearWorkspace} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {linearMemory} from '../../util/linear-memory.js';
import {
    findListName,
    inboxSegment,
    type LinearListSource,
    parseListSegment,
} from '../../util/linear-routes.js';
import {
    clearLinearCache,
    isLinearConnected,
    type LinearState,
    refreshWorkspace,
} from '../../util/linear-state.js';
import {linearMessageStyles, renderIconButton} from '../linear-ui-shared.js';
import {VirLinearConnectPrompt} from './vir-linear-connect-prompt.element.js';
import {VirLinearInbox} from './vir-linear-inbox.element.js';
import {VirLinearIssueRows} from './vir-linear-issue-rows.element.js';
import {VirLinearIssue} from './vir-linear-issue.element.js';
import {VirLinearNewIssue} from './vir-linear-new-issue.element.js';

/**
 * Where a new issue from `source` starts: in the list's own team, else the first team, and in the
 * list's project.
 */
function findNewIssueDefaults({
    source,
    workspace,
}: Readonly<{
    source: LinearListSource;
    workspace: Readonly<LinearWorkspace>;
}>) {
    const listDefaults: Record<
        LinearListKind,
        () => Readonly<{
            teamId: string | undefined;
            projectId: string;
        }>
    > = {
        [LinearListKind.Team]() {
            return {
                teamId: source.id,
                projectId: '',
            };
        },
        [LinearListKind.View]() {
            return {
                teamId: workspace.views.find((view) => view.id === source.id)?.teamId,
                projectId: '',
            };
        },
        [LinearListKind.Project]() {
            return {
                teamId: workspace.teams.find((team) => {
                    return team.projects.some((project) => project.id === source.id);
                })?.id,
                projectId: source.id,
            };
        },
        [LinearListKind.MyIssues]() {
            return {
                teamId: undefined,
                projectId: '',
            };
        },
    };
    const defaults = listDefaults[source.kind]();
    const teamId = defaults.teamId || workspace.teams[0]?.id;
    return teamId
        ? {
              teamId,
              projectId: defaults.projectId,
          }
        : undefined;
}

/** The button that hides or shows the sidebar of the Activity tab the stage is in, if any. */
function renderSidebarToggle(context: Readonly<Pick<AppContext, 'activityTabSidebar'>>) {
    const sidebar = context.activityTabSidebar;
    return sidebar
        ? renderIconButton({
              icon: sidebar.isHidden ? LucidePanelLeftOpenIcon : LucidePanelLeftCloseIcon,
              label: sidebar.isHidden ? 'Show the sidebar' : 'Hide the sidebar',
              onClick() {
                  sidebar.setHidden(!sidebar.isHidden);
              },
          })
        : nothing;
}

/**
 * A header holding only the sidebar toggle, so a page without its own header can bring the sidebar
 * back.
 */
function renderToggleOnlyHeader(context: Readonly<Pick<AppContext, 'activityTabSidebar'>>) {
    return context.activityTabSidebar?.isHidden
        ? html`
              <div class="header">${renderSidebarToggle(context)}</div>
          `
        : nothing;
}

/**
 * The Linear tab's content, by its route: the inbox or a list of issues, and optionally one issue
 * opened from either.
 */
export const VirLinearStage = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    /** The inbox's or a list's segment, then optionally an issue identifier. */
    subPaths: ReadonlyArray<string>;
    navigate(subPaths: ReadonlyArray<string>): void;
}>()({
    tagName: 'vir-linear-stage',
    state() {
        return {
            list: asyncProp({
                async updateCallback(source: LinearListSource) {
                    return await linearClient.call('readIssueList', source);
                },
            }),
            isCreatingIssue: false,
        };
    },
    styles: css`
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            min-width: 0;
            overflow-y: auto;
        }

        .header {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 8px;
            padding: 8px 12px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .title {
            flex-grow: 1;
            font-weight: 600;
        }

        .note {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .empty,
        .error {
            padding: 32px 16px;
            text-align: center;
        }
    `,
    render({inputs, state, updateState}) {
        const connection = inputs.linearState.connection.value;
        if (!connection) {
            return html`
                <span class="empty">Loading…</span>
            `;
        } else if (!isLinearConnected(connection)) {
            return html`
                ${renderToggleOnlyHeader(inputs.context)}
                <${VirLinearConnectPrompt.assign({
                    context: inputs.context,
                    errorMessage: connection.errorMessage,
                })}></${VirLinearConnectPrompt}>
            `;
        }
        const [
            segment = '',
            identifier,
        ] = inputs.subPaths;
        const source = parseListSegment(segment);
        if (!source && segment !== inboxSegment) {
            return html`
                ${renderToggleOnlyHeader(inputs.context)}
                <span class="empty">Pick a list.</span>
            `;
        }
        if (
            !inputs.context.isInActivityTab &&
            segment !== linearMemory.selectedPage.window.read()
        ) {
            inputs.context.uiLayout.rememberSelection({
                memory: linearMemory.selectedPage,
                value: segment,
            });
        }
        const workspace = inputs.linearState.workspace.value;
        const pageName = source
            ? findListName({
                  source,
                  workspace,
              }) || 'Issues'
            : 'Inbox';

        function openIssue(nextIdentifier: string) {
            inputs.navigate([
                segment,
                nextIdentifier,
            ]);
        }

        function refreshList() {
            if (source) {
                state.list.forceUpdate(source);
            }
        }

        if (identifier) {
            return html`
                <div class="header">
                    ${renderSidebarToggle(inputs.context)}
                    ${renderIconButton({
                        icon: LucideArrowLeftIcon,
                        label: `Back to ${pageName}`,
                        onClick() {
                            inputs.navigate([
                                segment,
                            ]);
                        },
                    })}
                    <span class="title">${pageName}</span>
                </div>
                <${VirLinearIssue.assign({
                    context: inputs.context,
                    linearState: inputs.linearState,
                    identifier,
                })}
                    ${listen(VirLinearIssue.events.issueSelected, (event) => {
                        openIssue(event.detail);
                    })}
                    ${listen(VirLinearIssue.events.issueChanged, refreshList)}
                ></${VirLinearIssue}>
            `;
        } else if (!source) {
            return html`
                <div class="header">
                    ${renderSidebarToggle(inputs.context)}
                    <span class="title">Inbox</span>
                </div>
                <${VirLinearInbox.assign({
                    context: inputs.context,
                    linearState: inputs.linearState,
                })}
                    ${listen(VirLinearInbox.events.issueSelected, (event) => {
                        openIssue(event.detail);
                    })}
                ></${VirLinearInbox}>
            `;
        }

        state.list.update(source);
        const list =
            state.list.isResolved() && !state.list.isError() ? state.list.value : undefined;
        const newIssueDefaults = workspace
            ? findNewIssueDefaults({
                  source,
                  workspace,
              })
            : undefined;

        function renderList() {
            if (state.list.isError()) {
                return html`
                    <span class="error">${extractErrorMessage(state.list.value)}</span>
                `;
            } else if (!list) {
                return html`
                    <span class="empty">Loading…</span>
                `;
            } else if (list.issues.length) {
                return html`
                    <${VirLinearIssueRows.assign({
                        context: inputs.context,
                        linearState: inputs.linearState,
                        issues: list.issues,
                        display: list.display,
                    })}
                        ${listen(VirLinearIssueRows.events.issueSelected, (event) => {
                            /**
                             * The rows keep their edits only while mounted, so reload the list
                             * before leaving it.
                             */
                            refreshList();
                            openIssue(event.detail);
                        })}
                    ></${VirLinearIssueRows}>
                `;
            } else {
                return html`
                    <span class="empty">No issues.</span>
                `;
            }
        }

        return html`
            <div class="header">
                ${renderSidebarToggle(inputs.context)}
                <span class="title">${pageName}</span>
                ${list
                    ? html`
                          <span class="note">
                              ${list.isTruncated
                                  ? `First ${list.issues.length} issues`
                                  : `${list.issues.length} issues`}
                          </span>
                      `
                    : nothing}
                ${renderIconButton({
                    icon: LucideRefreshCwIcon,
                    label: 'Reload',
                    async onClick() {
                        await clearLinearCache(inputs.linearState);
                        state.list.forceUpdate(source);
                        await refreshWorkspace(inputs.linearState);
                    },
                })}
                ${newIssueDefaults
                    ? renderIconButton({
                          icon: LucidePlusIcon,
                          label: 'New issue',
                          onClick() {
                              updateState({
                                  isCreatingIssue: true,
                              });
                          },
                      })
                    : nothing}
            </div>
            ${renderList()}
            ${state.isCreatingIssue && newIssueDefaults
                ? html`
                      <${VirLinearNewIssue.assign({
                          linearState: inputs.linearState,
                          teamId: newIssueDefaults.teamId,
                          projectId: newIssueDefaults.projectId,
                      })}
                          ${listen(VirLinearNewIssue.events.modalClose, () => {
                              updateState({
                                  isCreatingIssue: false,
                              });
                          })}
                          ${listen(VirLinearNewIssue.events.issueCreated, (event) => {
                              updateState({
                                  isCreatingIssue: false,
                              });
                              state.list.forceUpdate(source);
                              openIssue(event.detail);
                          })}
                      ></${VirLinearNewIssue}>
                  `
                : nothing}
        `;
    },
});
