import {type PluginCallResponse} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    LucideImportIcon,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraForm,
    type ViraFormField,
    ViraFormFieldType,
    ViraModal,
    viraThemeByKeys,
} from 'vira';
import {type metricsApi, type MetricsSource} from '../../metrics-api.js';
import {metricsClient} from '../../util/metrics-client.js';

enum ImportField {
    Name = 'name',
    Source = 'source',
    Json = 'json',
}

/** Adds a dashboard converted from a CloudWatch dashboard's pasted source. */
export const VirMetricsImportModal = defineAppElement<{
    /** The sources with AWS credentials. */
    sources: ReadonlyArray<Readonly<MetricsSource>>;
}>()({
    tagName: 'vir-metrics-import-modal',
    events: {
        close: defineElementEvent<void>(),
        imported:
            defineElementEvent<
                PluginCallResponse<typeof metricsApi, 'importCloudWatchDashboard'>
            >(),
    },
    state({inputs}) {
        return {
            dashboardName: '',
            sourceId: inputs.sources[0]?.id || '',
            json: '',
            isImporting: false,
            importError: undefined as string | undefined,
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(640px, calc(100dvw - 48px));
            max-width: 100%;
            box-sizing: border-box;

            & p {
                margin: 0;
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
        const isReady = !state.isImporting && !!state.sourceId && state.json.trim() !== '';

        function close() {
            dispatch(
                new events.close({
                    detail: undefined,
                }),
            );
        }

        async function importDashboard() {
            if (!isReady) {
                return;
            }
            updateState({
                isImporting: true,
                importError: undefined,
            });
            try {
                dispatch(
                    new events.imported({
                        detail: await metricsClient.call('importCloudWatchDashboard', {
                            sourceId: state.sourceId,
                            name: state.dashboardName.trim() || undefined,
                            json: state.json,
                        }),
                    }),
                );
            } catch (error) {
                updateState({
                    importError: extractErrorMessage(error),
                    isImporting: false,
                });
            }
        }

        const fields: Readonly<Record<ImportField, ViraFormField>> = {
            [ImportField.Name]: {
                type: ViraFormFieldType.Text,
                label: 'Name',
                value: state.dashboardName,
                placeholder: 'The CloudWatch dashboard’s name',
            },
            [ImportField.Source]: {
                type: ViraFormFieldType.Select,
                label: 'Source',
                value: state.sourceId,
                options: inputs.sources.map((source) => {
                    return {
                        value: source.id,
                        label: source.label,
                    };
                }),
                isHidden: inputs.sources.length < 2,
            },
            [ImportField.Json]: {
                type: ViraFormFieldType.TextArea,
                label: 'Dashboard source',
                value: state.json,
                placeholder: '{"widgets": [...]}',
                rows: 12,
                isRequired: true,
            },
        };
        const fieldHandlers: Readonly<Record<ImportField, (value: string) => void>> = {
            [ImportField.Name](value) {
                updateState({
                    dashboardName: value,
                });
            },
            [ImportField.Source](value) {
                updateState({
                    sourceId: value,
                });
            },
            [ImportField.Json](value) {
                updateState({
                    json: value,
                });
            },
        };

        return html`
            <${ViraModal.assign({
                open: true,
                modalTitle: 'Import from CloudWatch',
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div class="body">
                    ${inputs.sources.length
                        ? html`
                              <p class="muted">
                                  In the CloudWatch console, open the dashboard and choose Actions,
                                  then View/edit source. Copy the source and paste it here.
                              </p>
                              <${ViraForm.assign({
                                  fields,
                                  isDisabled: state.isImporting,
                              })}
                                  ${listen(ViraForm.events.valueChange, (event) => {
                                      if (
                                          check.isEnumValue(event.detail.key, ImportField) &&
                                          check.isString(event.detail.value)
                                      ) {
                                          fieldHandlers[event.detail.key](event.detail.value);
                                      }
                                  })}
                              ></${ViraForm}>
                          `
                        : html`
                              <p class="muted">Add an AWS CloudWatch source under Sources first.</p>
                          `}
                    ${state.importError
                        ? html`
                              <p class="error">${state.importError}</p>
                          `
                        : nothing}
                    <div class="footer">
                        <${ViraButton.assign({
                            text: 'Cancel',
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Neutral,
                        })}
                            ${listen('click', close)}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: state.isImporting ? 'Importing…' : 'Import',
                            icon: LucideImportIcon,
                            color: ViraColorVariant.Brand,
                            isDisabled: !isReady,
                        })}
                            ${listen('click', importDashboard)}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
