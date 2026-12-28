import {type BotArg} from '@agent-storm/bot/src/protocol.js';
import {RuntimeMode} from '@agent-storm/plugin-build/src/build-api.js';
import {check} from '@augment-vir/assert';
import {arrayToObject, getEnumValues} from '@augment-vir/common';
import {ArgValueType} from 'cli-vir';
import {convertDuration} from 'date-vir';
import {ViraFormFieldType, type ViraFormField} from 'vira';
import {type BotInfo, type BotSettings} from '../../bots-api.js';
import {runtimeModeLabels} from './bots-display.js';

/** Each field of a bot's settings form. */
export enum BotSettingsField {
    IntervalMinutes = 'intervalMinutes',
    RuntimeMode = 'runtimeMode',
    MaxSpendPerDayUsd = 'maxSpendPerDayUsd',
    MaxAiRunMinutes = 'maxAiRunMinutes',
}

export type BotSettingsFields = Readonly<Record<BotSettingsField, ViraFormField>>;

function toMinutes(duration: NonNullable<BotInfo['defaultInterval']>) {
    return convertDuration(duration, {
        minutes: true,
    }).minutes;
}

/** The form for a bot's settings, filled in from what's saved. */
export function createBotSettingsFields(bot: Readonly<BotInfo>): BotSettingsFields {
    return {
        [BotSettingsField.IntervalMinutes]: {
            type: ViraFormFieldType.Number,
            label: 'Every how many minutes',
            value: bot.settings.interval ? toMinutes(bot.settings.interval) : undefined,
            placeholder: bot.defaultInterval
                ? `${toMinutes(bot.defaultInterval)} (the bot's default)`
                : 'Only when started',
            min: 1,
        },
        [BotSettingsField.RuntimeMode]: {
            type: ViraFormFieldType.Select,
            label: 'What AI runs may do without asking',
            value: bot.settings.runtimeMode,
            options: getEnumValues(RuntimeMode).map((mode) => {
                return {
                    value: mode,
                    label: runtimeModeLabels[mode],
                };
            }),
        },
        [BotSettingsField.MaxSpendPerDayUsd]: {
            type: ViraFormFieldType.Number,
            label: 'Most AI spend in any 24 hours, in USD',
            value: bot.settings.limits?.maxSpendPerDayUsd ?? undefined,
            placeholder:
                bot.defaultLimits?.maxSpendPerDayUsd == undefined
                    ? 'No limit'
                    : `${bot.defaultLimits.maxSpendPerDayUsd} (the bot's default)`,
            min: 0,
        },
        [BotSettingsField.MaxAiRunMinutes]: {
            type: ViraFormFieldType.Number,
            label: 'Most minutes one AI run may take',
            value: bot.settings.limits?.maxAiRunDuration
                ? toMinutes(bot.settings.limits.maxAiRunDuration)
                : undefined,
            placeholder: bot.defaultLimits?.maxAiRunDuration
                ? `${toMinutes(bot.defaultLimits.maxAiRunDuration)} (the bot's default)`
                : 'No limit',
            min: 1,
        },
    };
}

/** The settings the form holds. Whether the bot is enabled, its model, and its auth stay as saved. */
export function readBotSettingsFields({
    fields,
    bot,
}: Readonly<{
    fields: BotSettingsFields;
    bot: Readonly<BotInfo>;
}>) {
    const minutes = fields[BotSettingsField.IntervalMinutes].value;
    const runtimeMode = fields[BotSettingsField.RuntimeMode].value;
    const maxSpendPerDayUsd = fields[BotSettingsField.MaxSpendPerDayUsd].value;
    const maxAiRunMinutes = fields[BotSettingsField.MaxAiRunMinutes].value;
    return {
        ...bot.settings,
        interval:
            check.isNumber(minutes) && minutes > 0
                ? {
                      minutes,
                  }
                : undefined,
        runtimeMode: check.isEnumValue(runtimeMode, RuntimeMode) ? runtimeMode : RuntimeMode.Auto,
        limits:
            check.isNumber(maxSpendPerDayUsd) || check.isNumber(maxAiRunMinutes)
                ? {
                      maxSpendPerDayUsd: check.isNumber(maxSpendPerDayUsd)
                          ? maxSpendPerDayUsd
                          : undefined,
                      maxAiRunDuration:
                          check.isNumber(maxAiRunMinutes) && maxAiRunMinutes > 0
                              ? {
                                    minutes: maxAiRunMinutes,
                                }
                              : undefined,
                  }
                : undefined,
    } satisfies BotSettings;
}

const argFieldCreators: Readonly<
    Record<
        ArgValueType,
        (
            params: Readonly<{
                arg: Readonly<BotArg>;
                value: NonNullable<BotSettings['argValues']>[string] | undefined;
                label: string;
            }>,
        ) => ViraFormField
    >
> = {
    [ArgValueType.String]({arg, value, label}) {
        return arg.choices
            ? {
                  type: ViraFormFieldType.Select,
                  label,
                  value: check.isString(value) ? value : undefined,
                  options: arg.choices.map((choice) => {
                      return {
                          value: choice,
                          label: choice,
                      };
                  }),
                  isRequired: arg.isRequired,
              }
            : {
                  type: ViraFormFieldType.Text,
                  label,
                  value: check.isString(value) ? value : undefined,
                  isRequired: arg.isRequired,
              };
    },
    [ArgValueType.Number]({arg, value, label}) {
        return {
            type: ViraFormFieldType.Number,
            label,
            value: check.isNumber(value) ? value : undefined,
            isRequired: arg.isRequired,
        };
    },
    [ArgValueType.Boolean]({arg, value, label}) {
        return {
            type: ViraFormFieldType.Checkbox,
            label,
            value: value === true,
            isRequired: arg.isRequired,
        };
    },
};

/** A form field for each of the bot's args, keyed by arg name, filled in from `argValues`. */
export function createBotArgFields({
    bot,
    argValues,
}: Readonly<{
    bot: Readonly<BotInfo>;
    argValues: BotSettings['argValues'];
}>) {
    return arrayToObject(bot.args, (arg) => {
        return {
            key: arg.name,
            value: argFieldCreators[arg.type]({
                arg,
                value: argValues?.[arg.name],
                label: arg.description ? `${arg.name}: ${arg.description}` : arg.name,
            }),
        };
    });
}
