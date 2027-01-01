import {buildPluginId, type PublicUser} from '@agent-storm/common';
import {
    awaitedForEach,
    extractErrorMessage,
    getObjectTypedEntries,
    log,
    typedObjectFromEntries,
} from '@augment-vir/common';
import {hasErrorCode} from 'agent-storm-util';
import {rename} from 'node:fs/promises';
import {join} from 'node:path';
import {updateAppState} from './app-state.js';
import {pluginDataDir} from './file-paths.js';
import {renameSessionScopes} from './sessions.js';
import {updateSettings} from './settings.js';
import {
    changeAppLayout,
    listUiLayoutOwners,
    readAppLayout,
    renameFolderStates,
} from './ui-layout.js';
import {getUserStore} from './users-database.js';

type PluginIdRename = Readonly<{
    legacyId: string;
    currentId: string;
}>;

/**
 * Every plugin id that changed after a release shipped with it. No other plugin can use a legacy
 * id.
 */
export const pluginIdRenames: ReadonlyArray<PluginIdRename> = [
    {
        /** From before this Build plugin replaced the first one, which had the current id. */
        legacyId: 'build-v2',
        currentId: buildPluginId,
    },
    {
        legacyId: 'metrics',
        currentId: 'graphs',
    },
];

/**
 * Matches the plugin's id where an id, key, or scope names the plugin: alone, or before a `:` and
 * the rest of the id. Local storage style keys carry an `agent-storm:` prefix first.
 */
function createPluginIdPattern(pluginId: string) {
    return new RegExp(`^(agent-storm:)?${pluginId}(?=:|$)`);
}

function renamePluginId(id: string, {legacyId, currentId}: PluginIdRename) {
    return id.replace(createPluginIdPattern(legacyId), `$1${currentId}`);
}

/**
 * The entries with the legacy plugin id renamed to the current one. When there are any, entries
 * that already have the current id belong to an earlier plugin that had it, so they're dropped.
 * Undefined when there's nothing to rename.
 */
function replaceLegacyEntries<Entry>({
    idRename,
    entries,
    readId,
    setId,
}: Readonly<{
    idRename: PluginIdRename;
    entries: ReadonlyArray<Entry>;
    readId(entry: Entry): string;
    setId(entry: Entry, id: string): Entry;
}>) {
    const legacyIdPattern = createPluginIdPattern(idRename.legacyId);
    const currentIdPattern = createPluginIdPattern(idRename.currentId);
    if (!entries.some((entry) => legacyIdPattern.test(readId(entry)))) {
        return undefined;
    }
    return entries
        .filter((entry) => !currentIdPattern.test(readId(entry)))
        .map((entry) => setId(entry, renamePluginId(readId(entry), idRename)));
}

export function replaceLegacyKeys<Value>(
    idRename: PluginIdRename,
    record: Readonly<Record<string, Value>> = {},
) {
    const entries = replaceLegacyEntries<
        [
            string,
            Value,
        ]
    >({
        idRename,
        entries: getObjectTypedEntries(record),
        readId([key]) {
            return key;
        },
        setId(
            [
                ,
                value,
            ],
            key,
        ) {
            return [
                key,
                value,
            ];
        },
    });
    return entries && typedObjectFromEntries(entries);
}

function replaceLegacyTypeIds<Entry extends Readonly<{typeId: string}>>(
    idRename: PluginIdRename,
    entries: ReadonlyArray<Entry> = [],
) {
    return replaceLegacyEntries({
        idRename,
        entries,
        readId(entry) {
            return entry.typeId;
        },
        setId(entry, typeId) {
            return {
                ...entry,
                typeId,
            };
        },
    });
}

async function migrateAppLayout(idRename: PluginIdRename, userId: PublicUser['id'] | undefined) {
    const appLayout = await readAppLayout(userId);
    const mainTabOrder = replaceLegacyEntries({
        idRename,
        entries: appLayout.mainTabOrder,
        readId(id) {
            return id;
        },
        setId(id, newId) {
            return newId;
        },
    });
    const enabledActivities = replaceLegacyKeys(idRename, appLayout.enabledActivities);
    const rememberedSelections = replaceLegacyKeys(idRename, appLayout.rememberedSelections);
    if (mainTabOrder || enabledActivities || rememberedSelections) {
        await changeAppLayout(userId, (existing) => {
            return {
                mainTabOrder: mainTabOrder || existing.mainTabOrder,
                enabledActivities: enabledActivities || existing.enabledActivities,
                rememberedSelections: rememberedSelections || existing.rememberedSelections,
            };
        });
    }
}

async function migratePluginId(idRename: PluginIdRename) {
    const dataDir = join(pluginDataDir, idRename.currentId);
    await rename(join(pluginDataDir, idRename.legacyId), dataDir).catch((error: unknown) => {
        if (!hasErrorCode(error, 'ENOENT')) {
            log.warning(
                `Moving the '${idRename.currentId}' plugin's data to ${dataDir} failed, so it starts without it: ${extractErrorMessage(error)}`,
            );
        }
    });
    await updateSettings((settings) => {
        const pluginSettings = replaceLegacyKeys(idRename, settings.pluginSettings);
        const keyboardShortcuts = replaceLegacyKeys(idRename, settings.keyboardShortcuts);
        const notifications = replaceLegacyTypeIds(idRename, settings.notifications);
        const folderNotifications = replaceLegacyTypeIds(idRename, settings.folderNotifications);
        return pluginSettings || keyboardShortcuts || notifications || folderNotifications
            ? {
                  ...settings,
                  pluginSettings: pluginSettings || settings.pluginSettings,
                  keyboardShortcuts: keyboardShortcuts || settings.keyboardShortcuts,
                  notifications: notifications || settings.notifications,
                  folderNotifications: folderNotifications || settings.folderNotifications,
              }
            : undefined;
    });
    await updateAppState((state) => {
        const pluginDecisions = replaceLegacyEntries({
            idRename,
            entries: state.pluginDecisions || [],
            readId(decision) {
                return decision.pluginId;
            },
            setId(decision, pluginId) {
                return {
                    ...decision,
                    pluginId,
                };
            },
        });
        const notifications = replaceLegacyTypeIds(idRename, state.notifications)?.map(
            (notification) => {
                return {
                    ...notification,
                    paths: notification.paths.map((path, index) => {
                        return index ? path : renamePluginId(path, idRename);
                    }),
                };
            },
        );
        return pluginDecisions || notifications
            ? {
                  ...state,
                  pluginDecisions: pluginDecisions || state.pluginDecisions,
                  notifications: notifications || state.notifications,
              }
            : undefined;
    });
    await awaitedForEach(await listUiLayoutOwners(), async (userId) => {
        try {
            await migrateAppLayout(idRename, userId);
        } catch (error) {
            log.warning(
                `Renaming the '${idRename.legacyId}' plugin in the layout of account '${userId || 'none'}' failed: ${extractErrorMessage(error)}`,
            );
        }
    });
    function renameScope(scope: string) {
        return renamePluginId(scope, idRename);
    }
    await renameFolderStates(({folder, scope}) => {
        return {
            folder,
            scope: scope && renameScope(scope),
        };
    });
    await renameSessionScopes(renameScope);
    await (
        await getUserStore()
    ).renameAccess((access) => {
        return {
            ...access,
            activities: access.activities?.map(renameScope),
        };
    });
}

/**
 * Moves everything the app keeps under a plugin's legacy id to its current id. Does nothing once
 * nothing has a legacy id, so it's safe to run on every start. Must finish before plugins start,
 * since it moves their data folders.
 */
export async function migratePluginIds() {
    await awaitedForEach(pluginIdRenames, migratePluginId);
}
