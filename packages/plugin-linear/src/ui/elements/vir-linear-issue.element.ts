import {
    AgentStormMarkIcon,
    type AppContext,
    defineAppElement,
    formatLocalTime,
} from '@agent-storm/core/frontend';
import {
    chatMarkdownStyles,
    renderChatMarkdown,
} from '@agent-storm/plugin-build/src/ui/elements/markdown-styles.js';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, wait} from '@augment-vir/common';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideCopyCheckIcon,
    LucideCopyIcon,
    LucideExternalLinkIcon,
    LucideRefreshCwIcon,
    ViraIcon,
    ViraLink,
    viraThemeByKeys,
} from 'vira';
import {type LinearIssue, type LinearIssueRow, type LinearRelatedIssue} from '../../linear-api.js';
import {flatIssueDisplay} from '../../util/issue-groups.js';
import {linearClient} from '../../util/linear-client.js';
import {clearLinearCache, type LinearState} from '../../util/linear-state.js';
import {linearMessageStyles, renderIconButton} from '../linear-ui-shared.js';
import {VirLinearCommands} from './vir-linear-commands.element.js';
import {
    applyPick,
    type IssueFieldPick,
    LinearField,
    toIssueFieldValues,
    VirLinearFieldPicker,
} from './vir-linear-field-picker.element.js';
import {VirLinearIssueRows} from './vir-linear-issue-rows.element.js';

/**
 * How each of Linear's relation types reads from either end. Linear may add types, which show by
 * their raw name.
 */
const relationLabels: Readonly<
    Record<
        string,
        Readonly<{
            outward: string;
            inward: string;
        }>
    >
> = {
    blocks: {
        outward: 'Blocks',
        inward: 'Blocked by',
    },
    duplicate: {
        outward: 'Duplicate of',
        inward: 'Duplicated by',
    },
    related: {
        outward: 'Related',
        inward: 'Related',
    },
    similar: {
        outward: 'Similar',
        inward: 'Similar',
    },
};

function findRelationLabel(relation: Readonly<LinearRelatedIssue>) {
    const labels = relationLabels[relation.relationType];
    if (!labels) {
        return relation.relationType;
    }
    return relation.isInverse ? labels.inward : labels.outward;
}

const agentStormIcon = createSizedIcon(AgentStormMarkIcon, 14);

/**
 * One Linear issue as its page shows it: editable fields, description, Agent Storm's threads and
 * folders for it, related issues, and comments.
 */
export const VirLinearIssue = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    /** Such as `ENG-123`. */
    identifier: string;
}>()({
    tagName: 'vir-linear-issue',
    events: {
        /** The identifier of a related issue the user opened. */
        issueSelected: defineElementEvent<string>(),
        /** The issue's fields changed, or a related issue's did, and Linear saved it. */
        issueChanged: defineElementEvent<void>(),
    },
    state() {
        return {
            issue: asyncProp({
                async updateCallback(identifier: string) {
                    return (
                        await linearClient.call('readIssue', {
                            identifier,
                        })
                    ).issue;
                },
            }),
            /** The issue's fields as edited here, until the issue next loads. */
            editedRow: undefined as LinearIssueRow | undefined,
            editError: '',
            isUrlCopied: false,
        };
    },
    styles: css`
        ${chatMarkdownStyles}
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
            padding: 16px;
            min-width: 0;
        }

        .header {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .header-actions {
            display: flex;
            flex-grow: 1;
            justify-content: flex-end;
            align-items: center;
            gap: 4px;
        }

        h2 {
            margin: 0;
            font-size: 20px;
            font-weight: 500;
        }

        .fields {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 12px;
            font-size: 13px;
        }

        .section-title {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 0 12px 4px;
            font-size: 12px;
            font-weight: 600;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .section {
            display: flex;
            flex-direction: column;
            margin: 0 -12px;
        }

        .inset-row {
            padding: 0 6px;
        }

        .comment {
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding: 8px 12px;
            border: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            border-radius: 8px;
        }

        .comment-meta {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        state.issue.update(inputs.identifier);

        if (state.issue.isError()) {
            return html`
                <span class="error">${extractErrorMessage(state.issue.value)}</span>
            `;
        } else if (!state.issue.isResolved()) {
            return html`
                <span class="empty">Loading ${inputs.identifier}…</span>
            `;
        }
        const loadedIssue = state.issue.value;
        if (!loadedIssue) {
            return html`
                <span class="empty">No Linear ticket is ${inputs.identifier}.</span>
            `;
        }
        const issue: LinearIssue =
            state.editedRow &&
            state.editedRow.id === loadedIssue.id &&
            state.editedRow.updatedAtMs >= loadedIssue.updatedAtMs
                ? {
                      ...loadedIssue,
                      ...state.editedRow,
                  }
                : loadedIssue;

        function dispatchIssueChanged() {
            dispatch(
                new events.issueChanged({
                    detail: undefined,
                }),
            );
        }

        async function editIssue(pick: IssueFieldPick) {
            const previousRow = state.editedRow;
            updateState({
                editedRow: {
                    ...applyPick({
                        issue,
                        pick,
                    }),
                    updatedAtMs: Date.now(),
                },
            });
            try {
                const saved = await linearClient.call('updateIssue', {
                    issueId: issue.id,
                    ...pick.changes,
                });
                updateState({
                    editedRow: saved.issue,
                    editError: '',
                });
                dispatchIssueChanged();
            } catch (error) {
                updateState({
                    editedRow: previousRow,
                    editError: `Couldn't change ${issue.identifier}: ${extractErrorMessage(error)}`,
                });
            }
        }

        function renderPicker(field: LinearField) {
            return html`
                <${VirLinearFieldPicker.assign({
                    linearState: inputs.linearState,
                    field,
                    teamId: issue.team.id,
                    values: toIssueFieldValues(issue),
                    showsText: true,
                })}
                    ${listen(VirLinearFieldPicker.events.pick, async (event) => {
                        await editIssue(event.detail);
                    })}
                ></${VirLinearFieldPicker}>
            `;
        }

        function renderIssues(title: string, issues: ReadonlyArray<Readonly<LinearIssueRow>>) {
            return issues.length
                ? html`
                      <div class="section">
                          <span class="section-title">${title}</span>
                          <${VirLinearIssueRows.assign({
                              context: inputs.context,
                              linearState: inputs.linearState,
                              issues,
                              display: flatIssueDisplay,
                          })}
                              ${listen(VirLinearIssueRows.events.issueSelected, (event) => {
                                  dispatch(
                                      new events.issueSelected({
                                          detail: event.detail,
                                      }),
                                  );
                              })}
                              ${listen(
                                  VirLinearIssueRows.events.issueChanged,
                                  dispatchIssueChanged,
                              )}
                          ></${VirLinearIssueRows}>
                      </div>
                  `
                : nothing;
        }

        const relationGroups = Map.groupBy(issue.relations, findRelationLabel);

        return html`
            <div class="header">
                <span>${issue.identifier}</span>
                <span>
                    ${[
                        issue.team.name,
                        issue.project?.name,
                        issue.cycle ? issue.cycle.name || `Cycle ${issue.cycle.number}` : '',
                    ]
                        .filter(check.isTruthy)
                        .join(' · ')}
                </span>
                <span class="header-actions">
                    ${renderIconButton({
                        icon: LucideRefreshCwIcon,
                        label: 'Reload',
                        async onClick() {
                            await clearLinearCache(inputs.linearState);
                            state.issue.forceUpdate(inputs.identifier);
                        },
                    })}
                    ${renderIconButton({
                        icon: state.isUrlCopied ? LucideCopyCheckIcon : LucideCopyIcon,
                        label: 'Copy the ticket URL.',
                        async onClick() {
                            await navigator.clipboard.writeText(issue.url);
                            updateState({
                                isUrlCopied: true,
                            });
                            await wait({
                                seconds: 2,
                            });
                            updateState({
                                isUrlCopied: false,
                            });
                        },
                    })}
                    <${ViraLink.assign({
                        link: {
                            url: issue.url,
                            newTab: true,
                        },
                    })}>
                        ${renderIconButton({
                            icon: LucideExternalLinkIcon,
                            label: 'Open in Linear',
                        })}
                    </${ViraLink}>
                </span>
            </div>
            <h2>${issue.title}</h2>
            <div class="fields">
                ${renderPicker(LinearField.Status)} ${renderPicker(LinearField.Priority)}
                ${renderPicker(LinearField.Assignee)} ${renderPicker(LinearField.Labels)}
            </div>
            ${state.editError
                ? html`
                      <span class="error">${state.editError}</span>
                  `
                : nothing}
            <div class="section">
                <span class="section-title">
                    <${ViraIcon.assign({
                        icon: agentStormIcon,
                    })}></${ViraIcon}>
                    Agent Storm
                </span>
                <${VirLinearCommands.assign({
                    context: inputs.context,
                    linearState: inputs.linearState,
                    issue,
                })}
                    class="inset-row"
                ></${VirLinearCommands}>
            </div>
            ${issue.pullRequests.length
                ? html`
                      <div class="section">
                          <span class="section-title">Pull requests</span>
                          ${issue.pullRequests.map((pullRequest) => {
                              return html`
                                  <${ViraLink.assign({
                                      link: {
                                          url: pullRequest.url,
                                          newTab: true,
                                      },
                                  })}
                                      class="inset-row"
                                  >
                                      #${pullRequest.number} ${pullRequest.title}
                                  </${ViraLink}>
                              `;
                          })}
                      </div>
                  `
                : nothing}
            ${issue.description
                ? renderChatMarkdown({
                      text: issue.description,
                  })
                : html`
                      <span class="empty">No description.</span>
                  `}
            ${renderIssues(
                'Parent',
                issue.parentRow
                    ? [
                          issue.parentRow,
                      ]
                    : [],
            )}
            ${renderIssues('Sub-issues', issue.children)}
            ${[
                ...relationGroups,
            ].map(
                ([
                    label,
                    relations,
                ]) => {
                    return renderIssues(
                        label,
                        relations.map((relation) => relation.issue),
                    );
                },
            )}
            ${issue.comments.length
                ? html`
                      <span class="section-title">Comments</span>
                      ${issue.comments.map((comment) => {
                          return html`
                              <div class="comment">
                                  <span class="comment-meta">
                                      ${comment.authorName} ·
                                      ${formatLocalTime(comment.createdAtMs, {
                                          hourCycle: inputs.context.hourCycle,
                                          dateStyle: 'medium',
                                          timeStyle: 'short',
                                      })}
                                  </span>
                                  ${renderChatMarkdown({
                                      text: comment.body,
                                  })}
                              </div>
                          `;
                      })}
                  `
                : nothing}
        `;
    },
});
