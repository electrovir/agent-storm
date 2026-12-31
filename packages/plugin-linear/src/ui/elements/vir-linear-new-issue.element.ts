import {defineAppElement} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraDropdown, ViraInput, ViraModal, ViraTextArea} from 'vira';
import {type IssueFieldChanges, LinearPriority} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {type LinearState} from '../../util/linear-state.js';
import {linearMessageStyles} from '../linear-ui-shared.js';
import {
    type IssueFieldValues,
    LinearField,
    VirLinearFieldPicker,
} from './vir-linear-field-picker.element.js';

const emptyFieldValues: IssueFieldValues = {
    state: undefined,
    priority: LinearPriority.None,
    assignee: undefined,
    labels: [],
    project: undefined,
};

/** A form for a new Linear issue, in a modal. */
export const VirLinearNewIssue = defineAppElement<{
    linearState: LinearState;
    accountId: string;
    /** The team the form starts on. */
    teamId: string;
    /** The project the form starts on. Empty for none. */
    projectId: string;
}>()({
    tagName: 'vir-linear-new-issue',
    events: {
        /** The new issue's identifier. */
        issueCreated: defineElementEvent<string>(),
        modalClose: defineElementEvent<void>(),
    },
    state() {
        return {
            /** Empty until the user picks a team other than `teamId`. */
            pickedTeamId: '',
            issueTitle: '',
            description: '',
            /** Undefined until the user picks a field or another team. */
            fieldValues: undefined as IssueFieldValues | undefined,
            fieldChanges: undefined as IssueFieldChanges | undefined,
            isSaving: false,
            errorMessage: '',
        };
    },
    styles: css`
        ${linearMessageStyles}

        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            min-width: min(560px, 80vw);
        }

        .fields {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 12px;
        }

        .actions {
            display: flex;
            justify-content: flex-end;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const teamId = state.pickedTeamId || inputs.teamId;
        const teams = inputs.linearState.workspaces.value[inputs.accountId]?.teams || [];
        const startingProject = state.pickedTeamId
            ? undefined
            : teams
                  .find((team) => team.id === inputs.teamId)
                  ?.projects.find((project) => project.id === inputs.projectId);
        const fieldValues = state.fieldValues || {
            ...emptyFieldValues,
            project: startingProject,
        };
        const fieldChanges = state.fieldChanges || {
            projectId: startingProject?.id,
        };

        async function create() {
            if (state.isSaving || !state.issueTitle.trim()) {
                return;
            }
            updateState({
                isSaving: true,
                errorMessage: '',
            });
            try {
                const created = await linearClient.call('createIssue', {
                    ...fieldChanges,
                    accountId: inputs.accountId,
                    teamId,
                    title: state.issueTitle.trim(),
                    description: state.description,
                });
                dispatch(
                    new events.issueCreated({
                        detail: created.identifier,
                    }),
                );
            } catch (error) {
                updateState({
                    errorMessage: extractErrorMessage(error),
                });
            } finally {
                updateState({
                    isSaving: false,
                });
            }
        }

        function renderPicker(field: LinearField) {
            return html`
                <${VirLinearFieldPicker.assign({
                    linearState: inputs.linearState,
                    accountId: inputs.accountId,
                    field,
                    teamId,
                    values: fieldValues,
                    showsText: true,
                })}
                    ${listen(VirLinearFieldPicker.events.pick, (event) => {
                        updateState({
                            fieldValues: event.detail.values,
                            fieldChanges: {
                                ...fieldChanges,
                                ...event.detail.changes,
                            },
                        });
                    })}
                ></${VirLinearFieldPicker}>
            `;
        }

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: 'New issue',
                blockLightDismissal: true,
            })}
                ${listen(ViraModal.events.modalClose, () => {
                    dispatch(
                        new events.modalClose({
                            detail: undefined,
                        }),
                    );
                })}
            >
                <div class="body">
                    <${ViraDropdown.assign({
                        options: teams.map((team) => {
                            return {
                                value: team.id,
                                label: team.name,
                            };
                        }),
                        selected: [
                            teamId,
                        ],
                    })}
                        ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                            const nextTeamId = event.detail[0];
                            if (nextTeamId && nextTeamId !== teamId) {
                                /** A team's statuses and labels don't apply to another team's issues. */
                                updateState({
                                    pickedTeamId: nextTeamId,
                                    fieldValues: emptyFieldValues,
                                    fieldChanges: {},
                                });
                            }
                        })}
                    ></${ViraDropdown}>
                    <${ViraInput.assign({
                        value: state.issueTitle,
                        placeholder: 'Issue title',
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            updateState({
                                issueTitle: event.detail,
                            });
                        })}
                        ${listen('keydown', async (event) => {
                            if (event.key === 'Enter') {
                                await create();
                            }
                        })}
                    ></${ViraInput}>
                    <${ViraTextArea.assign({
                        value: state.description,
                        placeholder: 'Add description…',
                        rows: 6,
                    })}
                        ${listen(ViraTextArea.events.valueChange, (event) => {
                            updateState({
                                description: event.detail,
                            });
                        })}
                    ></${ViraTextArea}>
                    <div class="fields">
                        ${renderPicker(LinearField.Status)} ${renderPicker(LinearField.Priority)}
                        ${renderPicker(LinearField.Assignee)} ${renderPicker(LinearField.Labels)}
                        ${renderPicker(LinearField.Project)}
                    </div>
                    ${state.errorMessage
                        ? html`
                              <span class="error">${state.errorMessage}</span>
                          `
                        : nothing}
                    <div class="actions">
                        <${ViraButton.assign({
                            text: state.isSaving ? 'Creating…' : 'Create issue',
                            isDisabled: state.isSaving || !state.issueTitle.trim(),
                        })}
                            ${listen('click', async () => {
                                await create();
                            })}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
