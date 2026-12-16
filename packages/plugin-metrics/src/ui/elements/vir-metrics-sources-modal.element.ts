import {type PluginCallRequest} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, getEnumValues, getObjectTypedEntries} from '@augment-vir/common';
import {createFullDateInUserTimezone} from 'date-vir';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    LucidePencilIcon,
    LucidePlusIcon,
    LucideRefreshCwIcon,
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraForm,
    type ViraFormField,
    ViraFormFieldType,
    ViraModal,
    ViraRelativeTime,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    type metricsApi,
    type MetricsSource,
    MetricsSourceKind,
    metricsSourceKinds,
} from '../../metrics-api.js';
import {awsRegions} from '../../util/aws-regions.js';
import {metricsClient} from '../../util/metrics-client.js';

enum SourceField {
    Kind = 'kind',
    Label = 'label',
    Secret = 'secret',
    AwsProfile = 'aws-profile',
    Region = 'region',
}

type SourceDraft = PluginCallRequest<typeof metricsApi, 'saveSource'>;

function renderSourceStatus(source: Readonly<MetricsSource>) {
    if (source.problem) {
        return html`
            <span class="error">${source.problem}</span>
        `;
    } else if (source.syncedAt) {
        return html`
            <span class="muted">
                Synced
                <${ViraRelativeTime.assign({
                    time: createFullDateInUserTimezone(source.syncedAt),
                })}></${ViraRelativeTime}>
            </span>
        `;
    } else {
        return nothing;
    }
}

/** Lists, adds, edits, syncs, and removes the services metrics come from. */
export const VirMetricsSourcesModal = defineAppElement<{
    sources: ReadonlyArray<Readonly<MetricsSource>>;
}>()({
    tagName: 'vir-metrics-sources-modal',
    events: {
        close: defineElementEvent<void>(),
    },
    state() {
        return {
            /** The source being added or edited. */
            draft: undefined as SourceDraft | undefined,
            isSaving: false,
            saveError: undefined as string | undefined,
            syncingIds: [] as ReadonlyArray<string>,
            listError: undefined as string | undefined,
            awsProfiles: asyncProp({
                defaultParams: undefined,
                async updateCallback() {
                    return (await metricsClient.call('readAwsProfiles', {})).awsProfiles;
                },
            }),
        };
    },
    init({state}) {
        state.awsProfiles.forceUpdate();
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(560px, calc(100dvw - 48px));
            max-width: 100%;
            box-sizing: border-box;

            & p {
                margin: 0;
            }
        }

        .source {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 8px 12px;
            border-radius: 8px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

            & .source-text {
                display: flex;
                flex-direction: column;
                flex-grow: 1;
                gap: 2px;
                min-width: 0;
            }
        }

        .footer {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }

        .muted {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .error {
            font-size: 12px;
            color: ${viraThemeByKeys.red.foreground.header.foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        function renderList() {
            return html`
                ${inputs.sources.length
                    ? nothing
                    : html`
                          <p class="muted">
                              Add a Claude or OpenAI admin key to chart each API key's usage, or an
                              AWS profile to chart CloudWatch metrics.
                          </p>
                      `}
                ${inputs.sources.map((source) => {
                    const isSyncing = state.syncingIds.includes(source.id);
                    return html`
                        <div class="source">
                            <div class="source-text">
                                <span>${source.label}</span>
                                <span class="muted">
                                    ${metricsSourceKinds[source.kind].label} ·
                                    ${source.awsProfile || `…${source.secretHint}`}
                                </span>
                                ${renderSourceStatus(source)}
                            </div>
                            ${metricsSourceKinds[source.kind].isSynced
                                ? html`
                                      <${ViraButton.assign({
                                          icon: LucideRefreshCwIcon,
                                          buttonSize: ViraSize.Small,
                                          buttonEmphasis: ViraEmphasis.Subtle,
                                          color: ViraColorVariant.Neutral,
                                          isDisabled: isSyncing,
                                      })}
                                          ${tooltip(isSyncing ? 'Syncing…' : 'Sync now')}
                                          ${listen('click', async () => {
                                              if (state.syncingIds.includes(source.id)) {
                                                  return;
                                              }
                                              updateState({
                                                  syncingIds: [
                                                      ...state.syncingIds,
                                                      source.id,
                                                  ],
                                                  listError: undefined,
                                              });
                                              try {
                                                  await metricsClient.call('syncSource', {
                                                      sourceId: source.id,
                                                  });
                                              } catch (error) {
                                                  updateState({
                                                      listError: extractErrorMessage(error),
                                                  });
                                              } finally {
                                                  updateState({
                                                      syncingIds: state.syncingIds.filter(
                                                          (id) => id !== source.id,
                                                      ),
                                                  });
                                              }
                                          })}
                                      ></${ViraButton}>
                                  `
                                : nothing}
                            <${ViraButton.assign({
                                icon: LucidePencilIcon,
                                buttonSize: ViraSize.Small,
                                buttonEmphasis: ViraEmphasis.Subtle,
                                color: ViraColorVariant.Neutral,
                            })}
                                ${tooltip('Edit source')}
                                ${listen('click', () => {
                                    updateState({
                                        draft: {
                                            id: source.id,
                                            kind: source.kind,
                                            label: source.label,
                                            secret: '',
                                            awsProfile: source.awsProfile || '',
                                            region: source.region || '',
                                        },
                                        saveError: undefined,
                                    });
                                })}
                            ></${ViraButton}>
                            <${ViraButton.assign({
                                icon: LucideTrashIcon,
                                buttonSize: ViraSize.Small,
                                buttonEmphasis: ViraEmphasis.Subtle,
                                color: ViraColorVariant.Neutral,
                            })}
                                ${tooltip('Remove source')}
                                ${listen('click', async () => {
                                    if (
                                        !globalThis.confirm(
                                            [
                                                `Remove the source "${source.label}"?`,
                                                metricsSourceKinds[source.kind].isSynced
                                                    ? 'This also deletes the usage synced from it.'
                                                    : undefined,
                                            ]
                                                .filter(check.isTruthy)
                                                .join(' '),
                                        )
                                    ) {
                                        return;
                                    }
                                    try {
                                        await metricsClient.call('removeSource', {
                                            sourceId: source.id,
                                        });
                                    } catch (error) {
                                        updateState({
                                            listError: extractErrorMessage(error),
                                        });
                                    }
                                })}
                            ></${ViraButton}>
                        </div>
                    `;
                })}
                ${state.listError
                    ? html`
                          <p class="error">${state.listError}</p>
                      `
                    : nothing}
                <div class="footer">
                    <${ViraButton.assign({
                        text: 'Add source',
                        icon: LucidePlusIcon,
                        buttonEmphasis: ViraEmphasis.Subtle,
                    })}
                        ${listen('click', () => {
                            updateState({
                                draft: {
                                    kind: MetricsSourceKind.AnthropicAdmin,
                                    label: metricsSourceKinds[MetricsSourceKind.AnthropicAdmin]
                                        .label,
                                    secret: '',
                                    awsProfile: '',
                                    region: '',
                                },
                                saveError: undefined,
                            });
                        })}
                    ></${ViraButton}>
                    <${ViraButton.assign({
                        text: 'Done',
                        color: ViraColorVariant.Brand,
                    })}
                        ${listen('click', close)}
                    ></${ViraButton}>
                </div>
            `;
        }

        function renderEditor(draft: Readonly<SourceDraft>) {
            const kindConfig = metricsSourceKinds[draft.kind];
            const isReady =
                draft.label.trim() !== '' &&
                (kindConfig.secretLabel
                    ? !!draft.id || !!draft.secret?.trim()
                    : !!draft.awsProfile && !!draft.region?.trim());

            function updateDraft(changes: Readonly<Partial<SourceDraft>>) {
                updateState({
                    draft: {
                        ...draft,
                        ...changes,
                    },
                });
            }

            async function save() {
                if (state.isSaving || !isReady) {
                    return;
                }
                updateState({
                    isSaving: true,
                    saveError: undefined,
                });
                try {
                    await metricsClient.call('saveSource', {
                        id: draft.id || undefined,
                        kind: draft.kind,
                        label: draft.label.trim(),
                        secret: draft.secret?.trim() || undefined,
                        awsProfile: kindConfig.secretLabel
                            ? undefined
                            : draft.awsProfile || undefined,
                        region: kindConfig.secretLabel
                            ? undefined
                            : draft.region?.trim() || undefined,
                    });
                    updateState({
                        draft: undefined,
                        isSaving: false,
                    });
                } catch (error) {
                    updateState({
                        saveError: extractErrorMessage(error),
                        isSaving: false,
                    });
                }
            }

            const fields: Readonly<Record<SourceField, ViraFormField>> = {
                [SourceField.Kind]: {
                    type: ViraFormFieldType.Select,
                    label: 'Service',
                    value: draft.kind,
                    options: getEnumValues(MetricsSourceKind).map((kind) => {
                        return {
                            value: kind,
                            label: metricsSourceKinds[kind].label,
                        };
                    }),
                    isDisabled: !!draft.id,
                },
                [SourceField.Label]: {
                    type: ViraFormFieldType.Text,
                    label: 'Name',
                    value: draft.label,
                    isRequired: true,
                },
                [SourceField.Secret]: {
                    type: ViraFormFieldType.PlainPassword,
                    label: kindConfig.secretLabel,
                    value: draft.secret || '',
                    placeholder: draft.id ? 'Leave empty to keep the saved one' : undefined,
                    isRequired: !draft.id,
                    isHidden: !kindConfig.secretLabel,
                },
                [SourceField.AwsProfile]: {
                    type: ViraFormFieldType.Select,
                    label: 'AWS profile',
                    value: draft.awsProfile || undefined,
                    options: (state.awsProfiles.lastResolvedValue || []).map((awsProfile) => {
                        return {
                            value: awsProfile,
                            label: awsProfile,
                        };
                    }),
                    placeholder:
                        state.awsProfiles.value instanceof Error
                            ? extractErrorMessage(state.awsProfiles.value)
                            : state.awsProfiles.lastResolvedValue?.length === 0
                              ? 'No profiles in your AWS config'
                              : undefined,
                    isSearchable: true,
                    isRequired: true,
                    isHidden: !!kindConfig.secretLabel,
                },
                [SourceField.Region]: {
                    type: ViraFormFieldType.Select,
                    label: 'Region',
                    value: draft.region || undefined,
                    options: [
                        ...(draft.region && !(draft.region in awsRegions)
                            ? [
                                  {
                                      value: draft.region,
                                      label: draft.region,
                                  },
                              ]
                            : []),
                        ...getObjectTypedEntries(awsRegions).map(
                            ([
                                region,
                                name,
                            ]) => {
                                return {
                                    value: region,
                                    label: `${region} · ${name}`,
                                };
                            },
                        ),
                    ],
                    isSearchable: true,
                    isRequired: true,
                    isHidden: !!kindConfig.secretLabel,
                },
            };
            const fieldHandlers: Readonly<
                Record<SourceField, (value: Readonly<ViraFormField['value']>) => void>
            > = {
                [SourceField.Kind](value) {
                    if (check.isEnumValue(value, MetricsSourceKind)) {
                        updateDraft({
                            kind: value,
                            /** A name the user hasn't changed follows the service. */
                            label:
                                draft.label === kindConfig.label
                                    ? metricsSourceKinds[value].label
                                    : draft.label,
                        });
                    }
                },
                [SourceField.Label](value) {
                    if (check.isString(value)) {
                        updateDraft({
                            label: value,
                        });
                    }
                },
                [SourceField.Secret](value) {
                    if (check.isString(value)) {
                        updateDraft({
                            secret: value,
                        });
                    }
                },
                [SourceField.AwsProfile](value) {
                    if (check.isString(value)) {
                        updateDraft({
                            awsProfile: value,
                        });
                    }
                },
                [SourceField.Region](value) {
                    if (check.isString(value)) {
                        updateDraft({
                            region: value,
                        });
                    }
                },
            };

            return html`
                <${ViraForm.assign({
                    fields,
                    isDisabled: state.isSaving,
                })}
                    ${listen(ViraForm.events.valueChange, (event) => {
                        if (check.isEnumValue(event.detail.key, SourceField)) {
                            fieldHandlers[event.detail.key](event.detail.value);
                        }
                    })}
                ></${ViraForm}>
                <p class="muted">
                    ${kindConfig.help} Saved on this machine in a file only your user can read.
                </p>
                ${state.saveError
                    ? html`
                          <p class="error">${state.saveError}</p>
                      `
                    : nothing}
                <div class="footer">
                    <${ViraButton.assign({
                        text: 'Cancel',
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                    })}
                        ${listen('click', () => {
                            updateState({
                                draft: undefined,
                                saveError: undefined,
                            });
                        })}
                    ></${ViraButton}>
                    <${ViraButton.assign({
                        text: state.isSaving ? 'Checking…' : 'Save',
                        color: ViraColorVariant.Brand,
                        isDisabled: state.isSaving || !isReady,
                    })}
                        ${listen('click', save)}
                    ></${ViraButton}>
                </div>
            `;
        }

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: state.draft
                    ? state.draft.id
                        ? 'Edit source'
                        : 'Add source'
                    : 'Sources',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">${state.draft ? renderEditor(state.draft) : renderList()}</div>
            </${ViraModal}>
        `;
    },
});
