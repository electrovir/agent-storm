import {type Settings} from '@agent-storm/common';
import {type SelectFrom} from '@augment-vir/common';
import {checkValidShape, defineShape} from 'object-shape-tester';
import {buildPluginId} from '../build-api.js';

/** In `accountPluginSettings`, since each account picks its own. */
const favoriteModelsKey = `${buildPluginId}:favorite-models`;

const favoriteModelsShape = defineShape({
    /** The model picker's row keys: the provider or custom provider id, `/`, then the model id. */
    rowKeys: [
        '',
    ],
});

const noFavoriteModels: ReadonlyArray<string> = [];

/** The model picker rows the user starred, which stay listed above "Show older models". */
export function readFavoriteModels(
    settings: Readonly<SelectFrom<Settings, {accountPluginSettings: true}>> | undefined,
): ReadonlyArray<string> {
    const stored: unknown = settings?.accountPluginSettings?.[favoriteModelsKey];
    return checkValidShape(stored, favoriteModelsShape) ? stored.rowKeys : noFavoriteModels;
}

export function writeFavoriteModel({
    settings,
    rowKey,
    isFavorite,
}: Readonly<{
    settings: Readonly<Settings>;
    rowKey: string;
    isFavorite: boolean;
}>): Settings {
    const rowKeys = readFavoriteModels(settings).filter((key) => key !== rowKey);
    return {
        ...settings,
        accountPluginSettings: {
            ...settings.accountPluginSettings,
            [favoriteModelsKey]: {
                rowKeys: isFavorite
                    ? [
                          ...rowKeys,
                          rowKey,
                      ]
                    : rowKeys,
            },
        },
    };
}
