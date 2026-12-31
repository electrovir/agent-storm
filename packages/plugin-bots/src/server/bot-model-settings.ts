import {type BotList} from '@agent-storm/bot/src/protocol.js';
import {omitObjectKeys, pickObjectKeys, type SelectFrom} from '@augment-vir/common';
import {type BotSettings} from '../bots-api.js';

/** The one model of a bot whose CLI is too old to list its models. */
const oldCliModelName = 'default';

/** The bot's models, in order. */
export function readEntryModels(
    entry: Readonly<SelectFrom<BotList['bots'][number], {ai: true; models: true}>>,
) {
    return (
        entry.models ||
        (entry.ai
            ? [
                  {
                      name: oldCliModelName,
                      label: undefined,
                      ai: entry.ai,
                  },
              ]
            : [])
    );
}

const legacyKeys = [
    'ai',
    'speedTier',
    'isUltracodeEnabled',
    'authMethodId',
] as const satisfies ReadonlyArray<keyof BotSettings>;

/**
 * Moves the settings saved before bots had several models into the bot's first model, and so does
 * the `default` model's once the bot's newer CLI names its models. Returns `settings` itself when
 * there's nothing to move.
 */
export function migrateModelSettings({
    settings,
    modelNames,
}: Readonly<{
    settings: Readonly<BotSettings>;
    modelNames: ReadonlyArray<string>;
}>) {
    const firstModelName = modelNames[0];
    const legacy = legacyKeys.some((key) => settings[key])
        ? pickObjectKeys(settings, legacyKeys)
        : undefined;
    const isOldCliModelGone = !modelNames.includes(oldCliModelName);
    const moved = legacy || (isOldCliModelGone ? settings.models?.[oldCliModelName] : undefined);
    if (!firstModelName || !moved) {
        return settings;
    }
    const models = settings.models || {};
    return {
        ...omitObjectKeys(settings, legacyKeys),
        models: {
            ...(isOldCliModelGone
                ? omitObjectKeys(models, [
                      oldCliModelName,
                  ])
                : models),
            [firstModelName]: models[firstModelName] || moved,
        },
    };
}
