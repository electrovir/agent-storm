import {settingsEndpoint, type Settings} from '@agent-storm/common';
import {fetchApi, type AppContext} from '@agent-storm/core/frontend';
import {
    getOrSetFromMap,
    omitObjectKeys,
    pickObjectKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {usesCustomProvider, type AiProvider} from '../build-api.js';
import {readAuthDefaults, writeAuthDefaults, type AuthDefaults} from './auth-default-settings.js';
import {
    readModelDefaults,
    writeModelDefaults,
    type ModelDefault,
    type ModelDefaults,
} from './model-default-settings.js';

/** The folder whose default applies to `path`: its repo, for a worktree. */
export function findModelDefaultsFolder({
    context,
    path,
}: Readonly<{
    context: SelectFrom<AppContext, {folderData: true}>;
    path: string;
}>) {
    return context.folderData.value.folderInfo.get(path)?.parentRepoPath || path;
}

const modelDefaultsBySettings = new WeakMap<Readonly<Settings>, ModelDefaults>();

/** The folder's default, else the global one. */
export function resolveModelDefault({
    context,
    folder,
}: Readonly<{
    context: SelectFrom<AppContext, {folderData: true}>;
    folder: string;
}>) {
    const settings = (context.folderData.value.live || context.folderData.value.snapshot)?.settings;
    if (!settings) {
        return undefined;
    }
    const defaults = getOrSetFromMap(modelDefaultsBySettings, settings, () => {
        return readModelDefaults(settings);
    });
    return defaults.folders[folder] || defaults.global || undefined;
}

function isSameModelDefault({
    first,
    second,
}: Readonly<{
    first: Readonly<ModelDefault> | null | undefined;
    second: Readonly<ModelDefault> | null | undefined;
}>) {
    if (!first || !second) {
        return !first && !second;
    }
    return (
        first.provider === second.provider &&
        (first.customProviderId || undefined) === (second.customProviderId || undefined) &&
        first.model === second.model &&
        (first.effort || undefined) === (second.effort || undefined)
    );
}

/**
 * Saves the defaults `update` returns, or nothing when it returns `undefined`. Checks the defaults
 * the app already has first, so an unchanged default costs no request.
 */
async function patchSettingsDefaults<Defaults>({
    context,
    read,
    write,
    update,
}: Readonly<{
    context: SelectFrom<AppContext, {folderData: true}>;
    read: (
        settings: Readonly<SelectFrom<Settings, {accountPluginSettings: true}>> | undefined,
    ) => Defaults;
    write: (
        params: Readonly<{
            settings: Readonly<Settings>;
            defaults: Readonly<Defaults>;
        }>,
    ) => Settings;
    update: (defaults: Readonly<Defaults>) => Defaults | undefined;
}>) {
    if (
        !update(
            read((context.folderData.value.live || context.folderData.value.snapshot)?.settings),
        )
    ) {
        return;
    }
    const settings = await fetchApi(settingsEndpoint, HttpMethod.Get);
    const updated = update(read(settings));
    if (!updated) {
        return;
    }
    await fetchApi(settingsEndpoint, HttpMethod.Patch, {
        requestData: pickObjectKeys(
            write({
                settings,
                defaults: updated,
            }),
            [
                'accountPluginSettings',
            ],
        ),
    });
}

/**
 * Makes `modelDefault` the folder's default, or clears the folder's default when `modelDefault`
 * matches the global one. Sets the global default too when it isn't set yet.
 */
export async function saveFolderModelDefault({
    context,
    folder,
    modelDefault,
}: Readonly<{
    context: SelectFrom<AppContext, {folderData: true}>;
    folder: string;
    modelDefault: Readonly<ModelDefault>;
}>) {
    await patchSettingsDefaults({
        context,
        read: readModelDefaults,
        write: writeModelDefaults,
        update(defaults) {
            const global = defaults.global || modelDefault;
            const updated: ModelDefaults = {
                ...defaults,
                global,
                folders: isSameModelDefault({
                    first: global,
                    second: modelDefault,
                })
                    ? omitObjectKeys(defaults.folders, [
                          folder,
                      ])
                    : {
                          ...defaults.folders,
                          [folder]: modelDefault,
                      },
            };
            return isSameModelDefault({
                first: updated.global,
                second: defaults.global,
            }) &&
                isSameModelDefault({
                    first: updated.folders[folder],
                    second: defaults.folders[folder],
                })
                ? undefined
                : updated;
        },
    });
}

/**
 * Makes `modelDefault` the global default and the folder's, wherever one isn't set yet. A default
 * saved without an effort counts as not set once `modelDefault` has one.
 */
export async function fillMissingModelDefaults({
    context,
    folder,
    modelDefault,
}: Readonly<{
    context: SelectFrom<AppContext, {folderData: true}>;
    folder: string;
    modelDefault: Readonly<ModelDefault>;
}>) {
    function pickDefault(existing: Readonly<ModelDefault> | null | undefined) {
        return existing && (existing.effort || !modelDefault.effort) ? existing : modelDefault;
    }

    await patchSettingsDefaults({
        context,
        read: readModelDefaults,
        write: writeModelDefaults,
        update(defaults) {
            const global = pickDefault(defaults.global);
            const folderDefault = pickDefault(defaults.folders[folder]);
            return global === defaults.global && folderDefault === defaults.folders[folder]
                ? undefined
                : {
                      ...defaults,
                      global,
                      folders: {
                          ...defaults.folders,
                          [folder]: folderDefault,
                      },
                  };
        },
    });
}

/**
 * Makes `authMethodId` the folder's default for `provider`, or clears the folder's default when it
 * matches the global one. Sets the global default too when it isn't set yet. Does nothing for a
 * custom provider, which has no auth defaults.
 */
export async function saveFolderAuthDefault({
    context,
    folder,
    provider,
    authMethodId,
}: Readonly<{
    context: SelectFrom<AppContext, {folderData: true}>;
    folder: string;
    provider: AiProvider;
    authMethodId: string;
}>) {
    if (usesCustomProvider[provider]) {
        return;
    }

    await patchSettingsDefaults({
        context,
        read: readAuthDefaults,
        write: writeAuthDefaults,
        update(defaults) {
            const global = defaults.global[provider]
                ? defaults.global
                : {
                      ...defaults.global,
                      [provider]: authMethodId,
                  };
            const folderDefaults = defaults.folders[folder] || {};
            const updated: AuthDefaults = {
                ...defaults,
                global,
                folders: {
                    ...defaults.folders,
                    [folder]:
                        global[provider] === authMethodId
                            ? omitObjectKeys(folderDefaults, [
                                  provider,
                              ])
                            : {
                                  ...folderDefaults,
                                  [provider]: authMethodId,
                              },
                },
            };
            return updated.global[provider] === defaults.global[provider] &&
                updated.folders[folder]?.[provider] === defaults.folders[folder]?.[provider]
                ? undefined
                : updated;
        },
    });
}
