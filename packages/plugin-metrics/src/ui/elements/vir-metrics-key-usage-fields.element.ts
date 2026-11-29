import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {getEnumValues, pickObjectKeys} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraForm, type ViraFormField, ViraFormFieldType, viraThemeByKeys} from 'vira';
import {
    type ApiKey,
    type KeyRef,
    KeyUsageMeasure,
    keyUsageMeasures,
    type KeyUsagePanel,
    type MetricsSource,
} from '../../metrics-api.js';

enum KeyUsageField {
    Keys = 'keys',
    Measure = 'measure',
}

/** A dropdown option value that tells keys of different sources apart. */
function toKeyOptionValue(keyRef: Readonly<KeyRef>) {
    return JSON.stringify([
        keyRef.sourceId,
        keyRef.apiKeyId,
    ]);
}

/** The keys and measure of a key-usage panel being edited. */
export const VirMetricsKeyUsageFields = defineAppElement<{
    draft: Readonly<KeyUsagePanel>;
    /** The sources with keys to chart. */
    sources: ReadonlyArray<Readonly<MetricsSource>>;
    apiKeys: ReadonlyArray<Readonly<ApiKey>>;
}>()({
    tagName: 'vir-metrics-key-usage-fields',
    events: {
        draftChange: defineElementEvent<KeyUsagePanel>(),
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .muted {
            margin: 0;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    render({inputs, dispatch, events}) {
        function change(changes: Readonly<Partial<KeyUsagePanel>>) {
            dispatch(
                new events.draftChange({
                    detail: {
                        ...inputs.draft,
                        ...changes,
                    },
                }),
            );
        }

        const fields: Readonly<Record<KeyUsageField, ViraFormField>> = {
            [KeyUsageField.Keys]: {
                type: ViraFormFieldType.MultiSelect,
                label: 'API keys',
                value: inputs.draft.keys.map((keyRef) => toKeyOptionValue(keyRef)),
                options: inputs.apiKeys.map((apiKey) => {
                    return {
                        value: toKeyOptionValue(apiKey),
                        label: [
                            apiKey.name,
                            inputs.sources.find((source) => source.id === apiKey.sourceId)?.label,
                            apiKey.isActive ? undefined : 'inactive',
                        ]
                            .filter(check.isTruthy)
                            .join(' · '),
                    };
                }),
                placeholder: 'Pick keys',
                isSearchable: true,
                isRequired: true,
            },
            [KeyUsageField.Measure]: {
                type: ViraFormFieldType.Select,
                label: 'Measure',
                value: inputs.draft.measure,
                options: getEnumValues(KeyUsageMeasure).map((measure) => {
                    return {
                        value: measure,
                        label: keyUsageMeasures[measure].label,
                    };
                }),
            },
        };

        const fieldHandlers: Readonly<
            Record<KeyUsageField, (value: Readonly<ViraFormField['value']>) => void>
        > = {
            [KeyUsageField.Keys](value) {
                if (check.isArray(value)) {
                    change({
                        keys: value
                            .map((optionValue) => {
                                return inputs.apiKeys.find(
                                    (apiKey) => toKeyOptionValue(apiKey) === optionValue,
                                );
                            })
                            .filter(check.isDefined)
                            .map((apiKey) => {
                                return pickObjectKeys(apiKey, [
                                    'sourceId',
                                    'apiKeyId',
                                ]);
                            }),
                    });
                }
            },
            [KeyUsageField.Measure](value) {
                if (check.isEnumValue(value, KeyUsageMeasure)) {
                    change({
                        measure: value,
                    });
                }
            },
        };

        return html`
            <${ViraForm.assign({
                fields,
            })}
                ${listen(ViraForm.events.valueChange, (event) => {
                    if (check.isEnumValue(event.detail.key, KeyUsageField)) {
                        fieldHandlers[event.detail.key](event.detail.value);
                    }
                })}
            ></${ViraForm}>
            ${inputs.apiKeys.length
                ? nothing
                : html`
                      <p class="muted">
                          Add a Claude or OpenAI source under Sources to chart its keys.
                      </p>
                  `}
        `;
    },
});
