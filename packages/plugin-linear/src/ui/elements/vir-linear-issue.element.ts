import {type PluginCallRequest} from '@agent-storm/common';
import {AgentStormMarkIcon, defineAppElement, type AppContext} from '@agent-storm/core/frontend';
import {
    chatMarkdownStyles,
    renderChatMarkdown,
} from '@agent-storm/plugin-build/src/ui/elements/markdown-styles.js';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, wait, type SelectFrom} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {
    asyncProp,
    css,
    defineElementEvent,
    html,
    keyed,
    listen,
    live,
    nothing,
    onDomCreated,
} from 'element-vir';
import {
    createSizedIcon,
    LucideBellIcon,
    LucideBellOffIcon,
    LucideCopyCheckIcon,
    LucideCopyIcon,
    LucideExternalLinkIcon,
    LucidePencilIcon,
    LucideRefreshCwIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraLink,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    type IssueFieldChanges,
    type linearApi,
    type LinearIssue,
    type LinearIssueRow,
    type LinearRelatedIssue,
} from '../../linear-api.js';
import {flatIssueDisplay} from '../../util/issue-groups.js';
import {linearClient} from '../../util/linear-client.js';
import {linearIconStyles, renderAvatar} from '../../util/linear-icons.js';
import {clearLinearCache, type LinearState} from '../../util/linear-state.js';
import {linearMessageStyles, renderIconButton} from '../linear-ui-shared.js';
import {VirLinearCommands} from './vir-linear-commands.element.js';
import {VirLinearComments} from './vir-linear-comments.element.js';
import {
    applyPick,
    LinearField,
    toIssueFieldValues,
    VirLinearFieldPicker,
} from './vir-linear-field-picker.element.js';
import {VirLinearIssueRows} from './vir-linear-issue-rows.element.js';
import {VirLinearMarkdownEditor} from './vir-linear-markdown-editor.element.js';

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
 * One Linear issue as its page shows it, with everything editable that Linear's page edits: title,
 * fields, description, comments, and the user's subscription. Also Agent Storm's threads and
 * folders for it, and related issues.
 */
export const VirLinearIssue = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    /** When omitted (such as in a folder's Linear pane), the server finds the owning workspace. */
    accountId?: string | undefined;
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
                async updateCallback(
                    params: Readonly<{
                        accountId?: string | undefined;
                        identifier: string;
                    }>,
                ) {
                    return await linearClient.call('readIssue', params);
                },
            }),
            /** The issue's fields as edited here, until the issue next loads. */
            editedRow: undefined as LinearIssueRow | undefined,
            editError: '',
            isUrlCopied: false,
            /** The title as typed while editing it. Undefined while not editing. */
            titleDraft: undefined as string | undefined,
            /**
             * The id of the issue whose description is open for editing, so the editor closes when
             * the page moves to another issue.
             */
            descriptionEditIssueId: '',
        };
    },
    styles: css`
        ${chatMarkdownStyles}
        ${linearMessageStyles}
        ${linearIconStyles}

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

        h2,
        .title-input {
            margin: 0;
            padding: 2px 4px;
            margin-inline: -4px;
            border: 1px solid transparent;
            border-radius: 4px;
            font-family: inherit;
            font-size: 20px;
            font-weight: 500;
        }

        h2 {
            cursor: text;

            &:hover {
                border-color: ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }
        }

        .title-input {
            border-color: ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            background: none;
            color: inherit;
        }

        .description {
            display: flex;
            align-items: flex-start;
            gap: 8px;

            & > :first-child {
                flex-grow: 1;
                min-width: 0;
            }
        }

        .due-date {
            padding: 2px;
            border: none;
            border-radius: 4px;
            background: none;
            color: inherit;
            font: inherit;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }

            &.unset {
                opacity: 0.4;
            }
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

        .comments {
            padding: 0 12px;
        }

        .subscribers {
            display: flex;
            flex-wrap: wrap;
            gap: 8px 12px;
            padding: 0 12px;
            font-size: 13px;

            & > span {
                display: flex;
                align-items: center;
                gap: 6px;
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const readParams = {
            accountId: inputs.accountId,
            identifier: inputs.identifier,
        };
        state.issue.update(readParams);

        /** Reads the issue again without showing the loading message. */
        async function reloadIssue() {
            state.issue.setValue(await linearClient.call('readIssue', readParams));
        }

        if (state.issue.isError()) {
            return html`
                <span class="error">${extractErrorMessage(state.issue.value)}</span>
            `;
        } else if (!state.issue.isResolved()) {
            return html`
                <span class="empty">Loading ${inputs.identifier}…</span>
            `;
        }
        const loaded = state.issue.value;
        const loadedIssue = loaded.issue;
        if (!loadedIssue) {
            return html`
                <span class="empty">No Linear ticket is ${inputs.identifier}.</span>
            `;
        }
        const resolvedAccountId = loaded.accountId || inputs.accountId || '';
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

        /** Shows `row` right away, then saves `changes` and shows the row Linear saved. */
        async function saveRow({
            changes,
            row,
        }: Readonly<{
            changes: IssueFieldChanges &
                Readonly<
                    SelectFrom<PluginCallRequest<typeof linearApi, 'updateIssue'>, {title: true}>
                >;
            row: LinearIssueRow;
        }>) {
            const previousRow = state.editedRow;
            updateState({
                editedRow: {
                    ...row,
                    updatedAtMs: Date.now(),
                },
            });
            try {
                const saved = await linearClient.call('updateIssue', {
                    accountId: resolvedAccountId,
                    issueId: issue.id,
                    ...changes,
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
                    accountId: resolvedAccountId,
                    field,
                    teamId: issue.team.id,
                    values: toIssueFieldValues(issue),
                    showsText: true,
                })}
                    ${listen(VirLinearFieldPicker.events.pick, async (event) => {
                        await saveRow({
                            changes: event.detail.changes,
                            row: applyPick({
                                issue,
                                pick: event.detail,
                            }),
                        });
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
                              accountId: resolvedAccountId,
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

        async function saveTitle() {
            const title = state.titleDraft?.trim();
            updateState({
                titleDraft: undefined,
            });
            if (title && title !== issue.title) {
                await saveRow({
                    changes: {
                        title,
                    },
                    row: {
                        ...issue,
                        title,
                    },
                });
            }
        }

        async function toggleSubscription() {
            try {
                await linearClient.call('writeIssueSubscription', {
                    accountId: resolvedAccountId,
                    issueId: issue.id,
                    isSubscribed: !issue.isViewerSubscribed,
                });
                await reloadIssue();
                updateState({
                    editError: '',
                });
            } catch (error) {
                updateState({
                    editError: `Couldn't ${issue.isViewerSubscribed ? 'unsubscribe from' : 'subscribe to'} ${
                        issue.identifier
                    }: ${extractErrorMessage(error)}`,
                });
            }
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
                            state.issue.forceUpdate(readParams);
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
            ${state.titleDraft == undefined
                ? html`
                      <h2
                          ${listen('click', () => {
                              updateState({
                                  titleDraft: issue.title,
                              });
                          })}
                      >
                          ${issue.title}
                      </h2>
                  `
                : html`
                      <input
                          class="title-input"
                          aria-label="Issue title"
                          .value=${state.titleDraft}
                          ${onDomCreated((element) => {
                              if (element instanceof HTMLInputElement) {
                                  element.focus();
                              }
                          })}
                          ${listen('input', (event) => {
                              updateState({
                                  titleDraft: extractEventTarget(event, HTMLInputElement).value,
                              });
                          })}
                          ${listen('keydown', async (event) => {
                              if (event.key === 'Enter') {
                                  await saveTitle();
                              } else if (event.key === 'Escape') {
                                  updateState({
                                      titleDraft: undefined,
                                  });
                              }
                          })}
                          ${listen('blur', saveTitle)}
                      />
                  `}
            <div class="fields">
                ${renderPicker(LinearField.Status)} ${renderPicker(LinearField.Priority)}
                ${renderPicker(LinearField.Assignee)} ${renderPicker(LinearField.Labels)}
                ${renderPicker(LinearField.Project)}
                <input
                    type="date"
                    class="due-date ${issue.dueDate ? '' : 'unset'}"
                    aria-label="Due date"
                    .value=${live(issue.dueDate || '')}
                    ${tooltip('Change due date')}
                    ${listen('change', async (event) => {
                        const dueDate = extractEventTarget(event, HTMLInputElement).value;
                        await saveRow({
                            changes: {
                                dueDate,
                            },
                            row: {
                                ...issue,
                                dueDate: dueDate || undefined,
                            },
                        });
                    })}
                />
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
                    accountId: resolvedAccountId,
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
            ${state.descriptionEditIssueId === issue.id
                ? html`
                      <${VirLinearMarkdownEditor.assign({
                          initialText: issue.description,
                          placeholder: 'Add description…',
                          saveLabel: 'Save',
                          isCancelable: true,
                          allowsEmpty: true,
                          async save(description) {
                              await linearClient.call('updateIssue', {
                                  accountId: resolvedAccountId,
                                  issueId: issue.id,
                                  description,
                              });
                              await reloadIssue();
                              updateState({
                                  descriptionEditIssueId: '',
                              });
                              dispatchIssueChanged();
                          },
                      })}
                          ${listen(VirLinearMarkdownEditor.events.cancel, () => {
                              updateState({
                                  descriptionEditIssueId: '',
                              });
                          })}
                      ></${VirLinearMarkdownEditor}>
                  `
                : html`
                      <div class="description">
                          ${issue.description
                              ? html`
                                    <div>
                                        ${renderChatMarkdown({
                                            text: issue.description,
                                        })}
                                    </div>
                                `
                              : html`
                                    <span class="empty">No description.</span>
                                `}
                          ${renderIconButton({
                              icon: LucidePencilIcon,
                              label: 'Edit description',
                              onClick() {
                                  updateState({
                                      descriptionEditIssueId: issue.id,
                                  });
                              },
                          })}
                      </div>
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
            <div class="section">
                <span class="section-title">Comments</span>
                ${keyed(
                    issue.id,
                    html`
                        <${VirLinearComments.assign({
                            context: inputs.context,
                            linearState: inputs.linearState,
                            accountId: resolvedAccountId,
                            issueId: issue.id,
                            comments: issue.comments,
                            reloadIssue,
                        })}
                            class="comments"
                        ></${VirLinearComments}>
                    `,
                )}
            </div>
            <div class="section">
                <span class="section-title">
                    Subscribers
                    <${ViraButton.assign({
                        text: issue.isViewerSubscribed ? 'Unsubscribe' : 'Subscribe',
                        icon: issue.isViewerSubscribed ? LucideBellOffIcon : LucideBellIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        ${listen('click', toggleSubscription)}
                    ></${ViraButton}>
                </span>
                ${issue.subscribers.length
                    ? html`
                          <div class="subscribers">
                              ${issue.subscribers.map((subscriber) => {
                                  return html`
                                      <span>${renderAvatar(subscriber)} ${subscriber.name}</span>
                                  `;
                              })}
                          </div>
                      `
                    : html`
                          <span class="subscribers empty">No subscribers.</span>
                      `}
            </div>
        `;
    },
});
