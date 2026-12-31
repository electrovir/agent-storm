import {type AppContext, defineAppElement, formatLocalTime} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {
    classMap,
    css,
    type CSSResult,
    defineElementEvent,
    guard,
    html,
    type HtmlInterpolation,
    listen,
    nothing,
} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronDownIcon,
    LucideChevronRightIcon,
    LucideGitMergeIcon,
    LucideGitPullRequestClosedIcon,
    LucideGitPullRequestDraftIcon,
    LucideGitPullRequestIcon,
    tooltip,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    type ViraIconSvg,
    ViraLink,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
} from 'vira';
import {
    type LinearDisplay,
    type LinearIssueRow,
    LinearPullRequestStatus,
} from '../../linear-api.js';
import {
    groupIssues,
    type IssueEntry,
    IssueEntryKind,
    type IssueGroupHeader,
} from '../../util/issue-groups.js';
import {linearClient} from '../../util/linear-client.js';
import {toLinearCssColor} from '../../util/linear-color.js';
import {
    linearIconStyles,
    renderAvatar,
    renderColorDot,
    renderPriorityIcon,
    renderStateIcon,
} from '../../util/linear-icons.js';
import {type LinearState} from '../../util/linear-state.js';
import {linearMessageStyles} from '../linear-ui-shared.js';
import {
    applyPick,
    type IssueFieldPick,
    LinearField,
    toIssueFieldValues,
    VirLinearFieldPicker,
} from './vir-linear-field-picker.element.js';

const pullRequestIcons: Readonly<
    Record<
        LinearPullRequestStatus,
        Readonly<{
            icon: ViraIconSvg;
            color: CSSResult;
        }>
    >
> = {
    [LinearPullRequestStatus.Open]: {
        icon: createSizedIcon(LucideGitPullRequestIcon, 14),
        color: viraThemeByKeys.green.foreground.body.foreground.value,
    },
    [LinearPullRequestStatus.Draft]: {
        icon: createSizedIcon(LucideGitPullRequestDraftIcon, 14),
        color: viraThemeByKeys.grey.foreground['non-body'].foreground.value,
    },
    [LinearPullRequestStatus.Merged]: {
        icon: createSizedIcon(LucideGitMergeIcon, 14),
        color: viraThemeByKeys.purple.foreground.body.foreground.value,
    },
    [LinearPullRequestStatus.Closed]: {
        icon: createSizedIcon(LucideGitPullRequestClosedIcon, 14),
        color: viraThemeByKeys.red.foreground.body.foreground.value,
    },
};

const chevronIcons = {
    collapsed: createSizedIcon(LucideChevronRightIcon, 14),
    expanded: createSizedIcon(LucideChevronDownIcon, 14),
};

/**
 * Issues as Linear lists them: grouped, sorted, and nested as the list's display asks, with each
 * row's fields editable in place. Clicking a row selects its issue.
 */
export const VirLinearIssueRows = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    accountId: string;
    issues: ReadonlyArray<Readonly<LinearIssueRow>>;
    display: Readonly<LinearDisplay>;
}>()({
    tagName: 'vir-linear-issue-rows',
    events: {
        /** The selected issue's identifier. */
        issueSelected: defineElementEvent<string>(),
        /** An issue whose fields changed, as Linear saved it. */
        issueChanged: defineElementEvent<LinearIssueRow>(),
    },
    state() {
        return {
            /**
             * Rows edited here, by issue id. Each is shown until the list's own copy of the issue
             * is at least as new.
             */
            editedIssues: {} as Readonly<Partial<Record<string, LinearIssueRow>>>,
            collapsedGroupKeys: [] as ReadonlyArray<string>,
            editError: '',
        };
    },
    styles: css`
        ${linearIconStyles}
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            min-width: 0;
            font-size: 13px;
        }

        .group-header {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 12px;
            border: none;
            background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
            color: inherit;
            font: inherit;
            font-weight: 500;
            text-align: start;
            cursor: pointer;

            &.sub-group {
                padding-left: 32px;
                background: none;
                border-bottom: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }
        }

        .count {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            font-weight: 400;
        }

        .row {
            display: flex;
            align-items: center;
            gap: 8px;
            min-height: 36px;
            padding: 0 12px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            &.parent-context {
                color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            }
        }

        .identifier {
            flex-shrink: 0;
            min-width: 60px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .title {
            flex-shrink: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .spacer {
            flex-grow: 1;
        }

        .meta {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 8px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            white-space: nowrap;
        }

        .sub-issues,
        .estimate,
        .date {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .pull-request {
            display: inline-flex;
            align-items: center;
            gap: 2px;
            font-size: 12px;
        }

        .error {
            padding: 8px 12px;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const issues = inputs.issues.map((issue) => {
            const edited = state.editedIssues[issue.id];
            return edited && edited.updatedAtMs >= issue.updatedAtMs ? edited : issue;
        });
        const groups = groupIssues({
            issues,
            display: inputs.display,
        });

        function selectIssue(identifier: string) {
            dispatch(
                new events.issueSelected({
                    detail: identifier,
                }),
            );
        }

        function setEditedIssue(issueId: string, issue: LinearIssueRow | undefined) {
            updateState({
                editedIssues: {
                    ...state.editedIssues,
                    [issueId]: issue,
                },
            });
        }

        async function editIssue(issue: Readonly<LinearIssueRow>, pick: IssueFieldPick) {
            const previousRow = state.editedIssues[issue.id];
            setEditedIssue(issue.id, {
                ...applyPick({
                    issue,
                    pick,
                }),
                updatedAtMs: Date.now(),
            });
            try {
                const saved = await linearClient.call('updateIssue', {
                    accountId: inputs.accountId,
                    issueId: issue.id,
                    ...pick.changes,
                });
                setEditedIssue(issue.id, saved.issue);
                updateState({
                    editError: '',
                });
                dispatch(
                    new events.issueChanged({
                        detail: saved.issue,
                    }),
                );
            } catch (error) {
                setEditedIssue(issue.id, previousRow);
                updateState({
                    editError: `Couldn't change ${issue.identifier}: ${extractErrorMessage(error)}`,
                });
            }
        }

        function renderPicker(issue: Readonly<LinearIssueRow>, field: LinearField) {
            return html`
                <${VirLinearFieldPicker.assign({
                    linearState: inputs.linearState,
                    accountId: inputs.accountId,
                    field,
                    teamId: issue.team.id,
                    values: toIssueFieldValues(issue),
                })}
                    ${listen(VirLinearFieldPicker.events.pick, async (event) => {
                        await editIssue(issue, event.detail);
                    })}
                ></${VirLinearFieldPicker}>
            `;
        }

        function renderDate(label: string, epochMilliseconds: number) {
            function renderLabel() {
                return html`
                    <span class="date" ${tooltip(label)}>
                        ${formatLocalTime(epochMilliseconds, {
                            hourCycle: inputs.context.hourCycle,
                            month: 'short',
                            day: 'numeric',
                        })}
                    </span>
                `;
            }

            /** Lit runs guards outside the element's render error handler. */
            if (!Number.isFinite(epochMilliseconds)) {
                return renderLabel();
            }
            return guard(
                [
                    label,
                    epochMilliseconds,
                    inputs.context.hourCycle,
                ],
                renderLabel,
            );
        }

        function renderIssue(issue: Readonly<LinearIssueRow>, depth: number) {
            return html`
                <div
                    class="row"
                    style=${css`
                        padding-left: ${12 + depth * 24}px;
                    `}
                    ${listen('click', () => {
                        selectIssue(issue.identifier);
                    })}
                >
                    ${inputs.display.fields.priority
                        ? renderPicker(issue, LinearField.Priority)
                        : nothing}
                    ${inputs.display.fields.id
                        ? html`
                              <span class="identifier">${issue.identifier}</span>
                          `
                        : nothing}
                    ${inputs.display.fields.status
                        ? renderPicker(issue, LinearField.Status)
                        : nothing}
                    <span class="title">${issue.title}</span>
                    ${issue.subIssueCount
                        ? html`
                              <span class="sub-issues" ${tooltip('Sub-issues done')}>
                                  ${issue.closedSubIssueCount}/${issue.subIssueCount}
                              </span>
                          `
                        : nothing}
                    <span class="spacer"></span>
                    <span class="meta">
                        ${inputs.display.fields.labels
                            ? renderPicker(issue, LinearField.Labels)
                            : nothing}
                        ${inputs.display.fields.project && issue.project
                            ? html`
                                  <${ViraTag.assign({
                                      text: issue.project.name,
                                      size: ViraSize.Small,
                                      emphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      style=${css`
                                          ${ViraTag.cssVars['vira-tag-border-color']
                                              .name}: ${toLinearCssColor(issue.project.color)};
                                      `}
                                  ></${ViraTag}>
                              `
                            : nothing}
                        ${inputs.display.fields.pullRequests
                            ? issue.pullRequests.map((pullRequest) => {
                                  const display = pullRequestIcons[pullRequest.status];
                                  return html`
                                      <${ViraLink.assign({
                                          link: {
                                              url: pullRequest.url,
                                              newTab: true,
                                          },
                                      })}
                                          ${tooltip(pullRequest.title)}
                                          ${listen('click', (event) => {
                                              event.stopPropagation();
                                          })}
                                      >
                                          <span class="pull-request">
                                              <${ViraIcon.assign({
                                                  icon: display.icon,
                                              })}
                                                  style=${css`
                                                      color: ${display.color};
                                                  `}
                                              ></${ViraIcon}>
                                              #${pullRequest.number}
                                          </span>
                                      </${ViraLink}>
                                  `;
                              })
                            : nothing}
                        ${inputs.display.fields.estimate && issue.estimate != undefined
                            ? html`
                                  <span class="estimate" ${tooltip('Estimate')}>
                                      ${issue.estimate}
                                  </span>
                              `
                            : nothing}
                        ${inputs.display.fields.cycle && issue.cycle
                            ? html`
                                  <span class="date">
                                      ${issue.cycle.name || `Cycle ${issue.cycle.number}`}
                                  </span>
                              `
                            : nothing}
                        ${inputs.display.fields.dueDate && issue.dueDate
                            ? renderDate('Due date', Date.parse(`${issue.dueDate}T00:00`))
                            : nothing}
                        ${inputs.display.fields.dateCreated
                            ? renderDate('Created', issue.createdAtMs)
                            : nothing}
                        ${inputs.display.fields.dateUpdated
                            ? renderDate('Updated', issue.updatedAtMs)
                            : nothing}
                        ${inputs.display.fields.assignee
                            ? renderPicker(issue, LinearField.Assignee)
                            : nothing}
                    </span>
                </div>
            `;
        }

        function renderEntry(entry: IssueEntry) {
            if (entry.kind === IssueEntryKind.Issue) {
                return renderIssue(entry.issue, entry.depth);
            }
            return html`
                <div
                    class="row parent-context"
                    ${tooltip('Parent issue, not in this list')}
                    ${listen('click', () => {
                        selectIssue(entry.parent.identifier);
                    })}
                >
                    ${renderStateIcon(entry.parent.state)}
                    <span class="identifier">${entry.parent.identifier}</span>
                    <span class="title">${entry.parent.title}</span>
                </div>
            `;
        }

        function renderHeaderIcon(header: IssueGroupHeader) {
            if (header.state) {
                return renderStateIcon(header.state);
            } else if (header.priority != undefined) {
                return renderPriorityIcon(header.priority);
            } else if (header.user) {
                return renderAvatar(header.user);
            } else if (header.color) {
                return renderColorDot(header.color);
            } else {
                return nothing;
            }
        }

        function renderGroup({
            header,
            count,
            collapseKey,
            isSubGroup,
            content,
        }: Readonly<{
            header: IssueGroupHeader;
            count: number;
            collapseKey: string;
            isSubGroup: boolean;
            content: () => HtmlInterpolation;
        }>) {
            if (header.isHidden) {
                return content();
            }
            const isCollapsed = state.collapsedGroupKeys.includes(collapseKey);
            return html`
                <button
                    class=${classMap({
                        'group-header': true,
                        'sub-group': isSubGroup,
                    })}
                    ${listen('click', () => {
                        updateState({
                            collapsedGroupKeys: isCollapsed
                                ? state.collapsedGroupKeys.filter((key) => key !== collapseKey)
                                : [
                                      ...state.collapsedGroupKeys,
                                      collapseKey,
                                  ],
                        });
                    })}
                >
                    <${ViraIcon.assign({
                        icon: isCollapsed ? chevronIcons.collapsed : chevronIcons.expanded,
                    })}></${ViraIcon}>
                    ${renderHeaderIcon(header)}
                    <span>${header.title}</span>
                    <span class="count">${count}</span>
                </button>
                ${isCollapsed ? nothing : content()}
            `;
        }

        return html`
            ${state.editError
                ? html`
                      <span class="error">${state.editError}</span>
                  `
                : nothing}
            ${groups.map((group) => {
                return renderGroup({
                    header: group.header,
                    count: group.count,
                    collapseKey: group.header.key,
                    isSubGroup: false,
                    content() {
                        return group.subGroups.map((subGroup) => {
                            return renderGroup({
                                header: subGroup.header,
                                count: subGroup.count,
                                collapseKey: `${group.header.key}/${subGroup.header.key}`,
                                isSubGroup: true,
                                content() {
                                    return subGroup.entries.map(renderEntry);
                                },
                            });
                        });
                    },
                });
            })}
        `;
    },
});
