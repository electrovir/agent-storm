// cspell:word unstarted
import {defineAppElement} from '@agent-storm/core/frontend';
import {getEnumValues, getOrSetFromMap, type SelectFrom} from '@augment-vir/common';
import {
    css,
    defineElementEvent,
    guard,
    html,
    type HtmlInterpolation,
    listen,
    nothing,
} from 'element-vir';
import {
    createSizedIcon,
    LucideBoxIcon,
    LucideTagIcon,
    menuGroupLabelStyles,
    renderMenuItemEntries,
    tooltip,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    type ViraIconSvg,
    type ViraMenuItemEntry,
    ViraMenuTrigger,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
} from 'vira';
import {
    type IssueFieldChanges,
    type LinearIssueRow,
    type LinearLabel,
    LinearPriority,
    type LinearProject,
    LinearStateType,
    type LinearTeamOptions,
    type LinearUser,
    type LinearWorkflowState,
} from '../../linear-api.js';
import {toLinearCssColor} from '../../util/linear-color.js';
import {
    linearIconStyles,
    renderAvatar,
    renderColorDot,
    renderPriorityIcon,
    renderStateIcon,
} from '../../util/linear-icons.js';
import {priorityDetails} from '../../util/linear-priority.js';
import {ensureTeamOptions, type LinearState, toTeamOptionsKey} from '../../util/linear-state.js';

/** The issue fields a picker edits. */
export enum LinearField {
    Status = 'status',
    Priority = 'priority',
    Assignee = 'assignee',
    Labels = 'labels',
    Project = 'project',
}

/** An issue's current values of the fields pickers edit. */
export type IssueFieldValues = Readonly<{
    /** Undefined only before a new issue's team options load. */
    state: LinearWorkflowState | undefined;
    priority: LinearPriority;
    assignee: LinearUser | undefined;
    labels: ReadonlyArray<LinearLabel>;
    project: LinearProject | undefined;
}>;

/** A picked value, both as the API takes it and as the picker shows it. */
export type IssueFieldPick = Readonly<{
    changes: IssueFieldChanges;
    values: IssueFieldValues;
}>;

/** Applies a pick to a row right away, before Linear answers with the saved row. */
export function applyPick({
    issue,
    pick,
}: Readonly<{
    issue: Readonly<LinearIssueRow>;
    pick: IssueFieldPick;
}>): LinearIssueRow {
    return {
        ...issue,
        state: pick.values.state || issue.state,
        priority: pick.values.priority,
        assignee: pick.values.assignee,
        labels: [
            ...pick.values.labels,
        ],
        project: pick.values.project,
    };
}

const fieldValuesByIssue = new WeakMap<
    Parameters<typeof toIssueFieldValues>[0],
    IssueFieldValues
>();

export function toIssueFieldValues(
    issue: Readonly<
        SelectFrom<
            LinearIssueRow,
            {state: true; priority: true; assignee: true; labels: true; project: true}
        >
    >,
) {
    const cached = fieldValuesByIssue.get(issue);
    if (cached) {
        return cached;
    }
    const values: IssueFieldValues = {
        state: issue.state,
        priority: issue.priority,
        assignee: issue.assignee || undefined,
        labels: issue.labels,
        project: issue.project || undefined,
    };
    fieldValuesByIssue.set(issue, values);
    return values;
}

/** Where each state category goes in the status menu, as Linear orders it. */
const stateMenuRanks: Readonly<Record<LinearStateType, number>> = {
    [LinearStateType.Triage]: 0,
    [LinearStateType.Backlog]: 1,
    [LinearStateType.Unstarted]: 2,
    [LinearStateType.Started]: 3,
    [LinearStateType.Completed]: 4,
    [LinearStateType.Canceled]: 5,
    [LinearStateType.Duplicate]: 6,
};

const labelIcon = createSizedIcon(LucideTagIcon, 14);
const projectIcon = createSizedIcon(LucideBoxIcon, 14);
const labelGroupsByList = new WeakMap<
    ReadonlyArray<Readonly<LinearLabel>>,
    ReadonlyArray<
        readonly [
            groupName: string,
            labels: ReadonlyArray<Readonly<LinearLabel>>,
        ]
    >
>();

function renderFaintIcon(icon: ViraIconSvg) {
    return html`
        <${ViraIcon.assign({
            icon,
        })}
            class="faint"
        ></${ViraIcon}>
    `;
}

function renderOption(icon: HtmlInterpolation, text: string) {
    return html`
        <span class="option">
            ${icon}
            <span>${text}</span>
        </span>
    `;
}

function renderLabelTags(labels: ReadonlyArray<Readonly<LinearLabel>>) {
    return labels.map((label) => {
        return html`
            <${ViraTag.assign({
                text: label.name,
                size: ViraSize.Small,
                emphasis: ViraEmphasis.Subtle,
                color: ViraColorVariant.Neutral,
            })}
                style=${css`
                    ${ViraTag.cssVars['vira-tag-border-color'].name}: ${toLinearCssColor(
                        label.color,
                    )};
                `}
            ></${ViraTag}>
        `;
    });
}

/**
 * The labels after toggling `label`. Picking a label in a group drops the group's other label,
 * since Linear allows one label per group.
 */
function toggleLabel({
    labels,
    label,
}: Readonly<{
    labels: ReadonlyArray<LinearLabel>;
    label: LinearLabel;
}>) {
    if (labels.some((existing) => existing.id === label.id)) {
        return labels.filter((existing) => existing.id !== label.id);
    }
    return [
        ...labels.filter((existing) => {
            return !label.group || existing.group?.id !== label.group.id;
        }),
        label,
    ];
}

type PickerParams = Readonly<{
    values: IssueFieldValues;
    /** Shows the value's name beside its icon, as the issue page does. */
    showsText: boolean;
}>;

type PickerMenuParams = PickerParams &
    Readonly<{
        pick(pick: IssueFieldPick): void;
    }>;

const fieldPickers: Readonly<
    Record<
        LinearField,
        Readonly<{
            tooltip: string;
            keepsMenuOpen: boolean;
            renderTrigger(params: PickerParams): HtmlInterpolation;
        }> &
            Readonly<
                | {renderMenu(params: PickerMenuParams): HtmlInterpolation}
                | {
                      renderTeamMenu(
                          params: PickerMenuParams & Readonly<{options: LinearTeamOptions}>,
                      ): HtmlInterpolation;
                  }
            >
    >
> = {
    [LinearField.Status]: {
        tooltip: 'Change status',
        keepsMenuOpen: false,
        renderTrigger({values, showsText}) {
            if (!values.state) {
                return showsText
                    ? html`
                          <span class="option faint">Status</span>
                      `
                    : nothing;
            }
            return showsText
                ? renderOption(renderStateIcon(values.state), values.state.name)
                : renderStateIcon(values.state);
        },
        renderTeamMenu({values, options, pick}) {
            return renderMenuItemEntries(
                options.states
                    .toSorted((first, second) => {
                        return (
                            stateMenuRanks[first.type] - stateMenuRanks[second.type] ||
                            first.position - second.position
                        );
                    })
                    .map((state): ViraMenuItemEntry => {
                        return {
                            content: renderOption(renderStateIcon(state), state.name),
                            selected: state.id === values.state?.id,
                            onClick() {
                                pick({
                                    changes: {
                                        stateId: state.id,
                                    },
                                    values: {
                                        ...values,
                                        state,
                                    },
                                });
                            },
                        };
                    }),
            );
        },
    },
    [LinearField.Priority]: {
        tooltip: 'Change priority',
        keepsMenuOpen: false,
        renderTrigger({values, showsText}) {
            return showsText
                ? renderOption(
                      renderPriorityIcon(values.priority),
                      priorityDetails[values.priority].label,
                  )
                : renderPriorityIcon(values.priority);
        },
        renderMenu({values, pick}) {
            return renderMenuItemEntries(
                getEnumValues(LinearPriority).map((priority): ViraMenuItemEntry => {
                    return {
                        content: renderOption(
                            renderPriorityIcon(priority),
                            priorityDetails[priority].label,
                        ),
                        selected: priority === values.priority,
                        onClick() {
                            pick({
                                changes: {
                                    priority,
                                },
                                values: {
                                    ...values,
                                    priority,
                                },
                            });
                        },
                    };
                }),
            );
        },
    },
    [LinearField.Assignee]: {
        tooltip: 'Change assignee',
        keepsMenuOpen: false,
        renderTrigger({values, showsText}) {
            return showsText
                ? renderOption(renderAvatar(values.assignee), values.assignee?.name || 'Unassigned')
                : renderAvatar(values.assignee);
        },
        renderTeamMenu({values, options, pick}) {
            return renderMenuItemEntries([
                {
                    content: renderOption(renderAvatar(undefined), 'No assignee'),
                    selected: !values.assignee,
                    onClick() {
                        pick({
                            changes: {
                                assigneeId: '',
                            },
                            values: {
                                ...values,
                                assignee: undefined,
                            },
                        });
                    },
                },
                ...options.members.map((member): ViraMenuItemEntry => {
                    return {
                        content: renderOption(renderAvatar(member), member.name),
                        selected: member.id === values.assignee?.id,
                        onClick() {
                            pick({
                                changes: {
                                    assigneeId: member.id,
                                },
                                values: {
                                    ...values,
                                    assignee: member,
                                },
                            });
                        },
                    };
                }),
            ]);
        },
    },
    [LinearField.Labels]: {
        tooltip: 'Change labels',
        keepsMenuOpen: true,
        renderTrigger({values, showsText}) {
            if (values.labels.length) {
                return guard([values.labels], () => {
                    return html`
                        <span class="tags">${renderLabelTags(values.labels)}</span>
                    `;
                });
            }
            const icon = renderFaintIcon(labelIcon);
            return showsText ? renderOption(icon, 'Add labels') : icon;
        },
        renderTeamMenu({values, options, pick}) {
            const selectedLabelIds = new Set(values.labels.map(({id}) => id));
            const labelGroups = getOrSetFromMap(labelGroupsByList, options.labels, () => {
                const groups = Map.groupBy(options.labels, (label) => label.group?.name || '');
                return [
                    ...groups,
                ].toSorted(([firstName], [secondName]) => {
                    return firstName.localeCompare(secondName);
                });
            });
            return labelGroups.map(
                ([
                    groupName,
                    labels,
                ]) => {
                    return html`
                        ${groupName
                            ? html`
                                  <span class="group-label">${groupName}</span>
                              `
                            : nothing}
                        ${renderMenuItemEntries(
                            labels.map((label): ViraMenuItemEntry => {
                                return {
                                    content: renderOption(
                                        html`
                                            <span
                                                class="label-dot"
                                                style=${css`
                                                    background-color: ${toLinearCssColor(
                                                        label.color,
                                                    )};
                                                `}
                                            ></span>
                                        `,
                                        label.name,
                                    ),
                                    selected: selectedLabelIds.has(label.id),
                                    keepOpenAfterInteraction: true,
                                    onClick() {
                                        const labels = toggleLabel({
                                            labels: values.labels,
                                            label,
                                        });
                                        pick({
                                            changes: {
                                                labelIds: labels.map((picked) => picked.id),
                                            },
                                            values: {
                                                ...values,
                                                labels,
                                            },
                                        });
                                    },
                                };
                            }),
                        )}
                    `;
                },
            );
        },
    },
    [LinearField.Project]: {
        tooltip: 'Change project',
        keepsMenuOpen: false,
        renderTrigger({values, showsText}) {
            if (values.project) {
                return showsText
                    ? renderOption(renderColorDot(values.project.color), values.project.name)
                    : renderColorDot(values.project.color);
            }
            const icon = renderFaintIcon(projectIcon);
            return showsText ? renderOption(icon, 'Add to project') : icon;
        },
        renderTeamMenu({values, options, pick}) {
            return renderMenuItemEntries([
                {
                    content: renderOption(renderFaintIcon(projectIcon), 'No project'),
                    selected: !values.project,
                    onClick() {
                        pick({
                            changes: {
                                projectId: '',
                            },
                            values: {
                                ...values,
                                project: undefined,
                            },
                        });
                    },
                },
                ...options.projects.map((project): ViraMenuItemEntry => {
                    return {
                        content: renderOption(renderColorDot(project.color), project.name),
                        selected: project.id === values.project?.id,
                        onClick() {
                            pick({
                                changes: {
                                    projectId: project.id,
                                },
                                values: {
                                    ...values,
                                    project,
                                },
                            });
                        },
                    };
                }),
            ]);
        },
    },
};

/**
 * One of an issue's fields as a button that opens a menu of its team's choices, as Linear's rows
 * and issue pages show them. Clicks inside it don't reach the row around it.
 */
export const VirLinearFieldPicker = defineAppElement<{
    linearState: LinearState;
    accountId: string;
    field: LinearField;
    teamId: string;
    values: IssueFieldValues;
    /** Shows the value's name beside its icon. */
    showsText?: boolean | undefined;
}>()({
    tagName: 'vir-linear-field-picker',
    events: {
        pick: defineElementEvent<IssueFieldPick>(),
    },
    state() {
        return {
            /** The menu renders only while open, since a long list has hundreds of pickers. */
            isOpen: false,
        };
    },
    styles: css`
        ${linearIconStyles}

        :host {
            display: inline-flex;
            min-width: 0;
        }

        .trigger {
            display: inline-flex;
            align-items: center;
            min-width: 0;
            padding: 2px;
            border-radius: 4px;
            cursor: pointer;

            &:hover {
                background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                    .value};
            }
        }

        .option {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            white-space: nowrap;
        }

        .tags {
            display: inline-flex;
            flex-wrap: wrap;
            gap: 4px;
        }

        .faint {
            opacity: 0.4;
        }

        .label-dot {
            flex-shrink: 0;
            width: 8px;
            height: 8px;
            border-radius: 50%;
        }

        .group-label {
            ${menuGroupLabelStyles}
        }

        .loading {
            padding: 8px 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    render({host, inputs, state, updateState, dispatch, events}) {
        const picker = fieldPickers[inputs.field];
        const params: PickerParams = {
            values: inputs.values,
            showsText: !!inputs.showsText,
        };

        function readTeamOptions() {
            return inputs.linearState.teamOptions.value[toTeamOptionsKey(inputs)];
        }

        function renderMenu() {
            if (!state.isOpen) {
                return nothing;
            }

            function pick(selection: IssueFieldPick) {
                dispatch(
                    new events.pick({
                        detail: selection,
                    }),
                );
            }

            if ('renderMenu' in picker) {
                return picker.renderMenu({
                    ...params,
                    pick,
                });
            }
            const teamOptions = readTeamOptions();
            if (teamOptions) {
                return picker.renderTeamMenu({
                    ...params,
                    options: teamOptions,
                    pick,
                });
            } else {
                return html`
                    <span class="loading">Loading…</span>
                `;
            }
        }

        return html`
            <${ViraMenuTrigger.assign({
                keepOpenAfterInteraction: picker.keepsMenuOpen,
            })}
                ${listen('click', (event) => {
                    event.stopPropagation();
                })}
                ${listen(ViraMenuTrigger.events.openChange, async (event) => {
                    updateState({
                        isOpen: event.detail,
                    });
                    if (event.detail && 'renderTeamMenu' in picker && !readTeamOptions()) {
                        await ensureTeamOptions({
                            state: inputs.linearState,
                            accountId: inputs.accountId,
                            teamId: inputs.teamId,
                        });
                        if (state.isOpen && readTeamOptions()) {
                            host.requestUpdate();
                        }
                    }
                })}
            >
                <span
                    class="trigger"
                    slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                    ${tooltip(picker.tooltip)}
                >
                    ${picker.renderTrigger(params)}
                </span>
                ${renderMenu()}
            </${ViraMenuTrigger}>
        `;
    },
});
