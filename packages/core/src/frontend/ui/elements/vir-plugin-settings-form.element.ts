import {check} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {css, defineElementEvent, html, listen} from 'element-vir';
import {ViraForm, ViraFormFieldType, type ViraFormField} from 'vira';
import {
    PluginSettingKind,
    type PluginSettingField,
    type PluginSettingsDefinition,
} from '../../util/plugin-settings.js';
import {defineAppElement} from '../define-app-element.js';
import {settingsCardCss, VirSettingsRow} from './vir-settings-row.element.js';

/**
 * How each kind of setting is shown as a form field, given its current value. The labels are empty
 * because each field's `VirSettingsRow` shows the title and description.
 */
const formFieldBuilders: {
    [Kind in PluginSettingKind]: (
        params: Readonly<{
            field: Extract<PluginSettingField, {kind: Kind}>;
            value: unknown;
        }>,
    ) => ViraFormField;
} = {
    [PluginSettingKind.Boolean]({field, value}) {
        return {
            type: ViraFormFieldType.Checkbox,
            label: '',
            value: check.isBoolean(value) ? value : field.default,
        };
    },
    [PluginSettingKind.String]({field, value}) {
        return {
            type: ViraFormFieldType.Text,
            label: '',
            value: check.isString(value) ? value : field.default,
        };
    },
    [PluginSettingKind.Number]({field, value}) {
        return {
            type: ViraFormFieldType.Number,
            label: '',
            value: check.isNumber(value) ? value : field.default,
            min: field.min,
            max: field.max,
        };
    },
    [PluginSettingKind.Select]({field, value}) {
        return {
            type: ViraFormFieldType.Select,
            label: '',
            value: check.isString(value) ? value : field.default,
            options: field.options,
        };
    },
    [PluginSettingKind.StringList]({field, value}) {
        return {
            type: ViraFormFieldType.TextArea,
            label: '',
            value: (check.isArray(value) ? value : field.default).join('\n'),
            placeholder: 'One entry per line',
        };
    },
};

/**
 * How a form field's edited value becomes the setting's value. Undefined, like a cleared number,
 * resets the setting to its default.
 */
const settingValueReaders: {
    [Kind in PluginSettingKind]: (
        params: Readonly<{
            field: Extract<PluginSettingField, {kind: Kind}>;
            value: unknown;
        }>,
    ) => unknown;
} = {
    [PluginSettingKind.Boolean]({value}) {
        return value;
    },
    [PluginSettingKind.String]({value}) {
        return value;
    },
    /** Clamped, so a value typed past a bound is stored as the bound instead of being lost. */
    [PluginSettingKind.Number]({field, value}) {
        return check.isNumber(value)
            ? Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, value))
            : undefined;
    },
    [PluginSettingKind.Select]({value}) {
        return value;
    },
    [PluginSettingKind.StringList]({value}) {
        return check.isString(value)
            ? value
                  .split('\n')
                  .map((line) => line.trim())
                  .filter(check.isTruthy)
            : undefined;
    },
};

/**
 * The form for a plugin's {@link PluginSettingsDefinition}. It doesn't store anything: each edit is
 * dispatched as `valueChange` with the setting's key and its new value.
 */
export const VirPluginSettingsForm = defineAppElement<{
    definition: PluginSettingsDefinition;
    /** The current value of each setting, by key. */
    values: Readonly<Record<string, unknown>>;
}>()({
    tagName: 'vir-plugin-settings-form',
    events: {
        valueChange: defineElementEvent<
            Readonly<{
                key: string;
                value: unknown;
            }>
        >(),
    },
    styles: css`
        ${settingsCardCss}
        :host {
            display: block;
        }
    `,
    render({inputs, dispatch, events}) {
        return html`
            <div class="card">
                ${getObjectTypedEntries(inputs.definition.fields).map(
                    ([
                        key,
                        field,
                    ]) => {
                        const value = inputs.values[key];
                        const control = (
                            formFieldBuilders[field.kind] satisfies (
                                params: Readonly<{field: any; value: unknown}>,
                            ) => ViraFormField as (
                                params: Readonly<{field: PluginSettingField; value: unknown}>,
                            ) => ViraFormField
                        )({
                            field,
                            value,
                        });
                        function changeValue(next: unknown) {
                            dispatch(
                                new events.valueChange({
                                    detail: {
                                        key,
                                        value: next,
                                    },
                                }),
                            );
                        }
                        return html`
                            <${VirSettingsRow.assign({
                                rowTitle: field.label,
                                description: field.description,
                                isModified: !check.deepEquals(value, field.default),
                            })}
                                ${listen(VirSettingsRow.events.reset, () => changeValue(undefined))}
                            >
                                <${ViraForm.assign({
                                    fields: {
                                        [key]: control,
                                    },
                                })}
                                    aria-label=${field.label}
                                    ${listen(ViraForm.events.valueChange, (event) => {
                                        changeValue(
                                            (
                                                settingValueReaders[field.kind] satisfies (
                                                    params: Readonly<{field: any; value: unknown}>,
                                                ) => unknown as (
                                                    params: Readonly<{
                                                        field: PluginSettingField;
                                                        value: unknown;
                                                    }>,
                                                ) => unknown
                                            )({
                                                field,
                                                value: event.detail.value,
                                            }),
                                        );
                                    })}
                                ></${ViraForm}>
                            </${VirSettingsRow}>
                        `;
                    },
                )}
            </div>
        `;
    },
});
