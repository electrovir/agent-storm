import {
    accountSettingKeys,
    accountSettingsShape,
    defaultSettings,
    settingsShape,
    terminalPluginId,
    type PublicUser,
    type Settings,
    type settingsEndpoint,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    extractExtension,
    filterMap,
    getObjectTypedEntries,
    getObjectTypedKeys,
    log,
    mapObjectValues,
    omitObjectKeys,
    pickObjectKeys,
    typedObjectFromEntries,
    type MaybePromise,
    type UnknownObject,
} from '@augment-vir/common';
import {type EndpointRequestType, type HttpMethod} from '@rest-vir/api';
import {
    createSingleFlight,
    normalizePath,
    userDataDir,
    writeFileAtomically,
} from 'agent-storm-util';
import {findConfigFile} from 'config-vir';
import {type BigIntStats} from 'node:fs';
import {mkdir, rename, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {assertValidShape, checkValidShape} from 'object-shape-tester';
import {configBackupDir, settingsJsonPath} from './file-paths.js';
import {createQueuedFile} from './queued-file.js';
import {findRequestUser} from './request-user.js';
import {readSettingsFile} from './settings-file.js';
import {unknownObjectShape} from './unknown-object-shape.js';
import {getUserStore} from './users-database.js';

/**
 * Moves the top-level `terminalClickableLinks` to the terminal plugin's `clickableLinks` setting. A
 * value the file already has under the plugin wins. Returns `undefined` when the settings have no
 * `terminalClickableLinks`.
 */
export function migrateTerminalClickableLinks(
    parsed: Readonly<UnknownObject>,
): UnknownObject | undefined {
    if (!check.hasKey(parsed, 'terminalClickableLinks')) {
        return undefined;
    }
    const pluginSettings = checkValidShape(parsed.pluginSettings, unknownObjectShape)
        ? parsed.pluginSettings
        : {};
    const terminalSettings = checkValidShape(pluginSettings[terminalPluginId], unknownObjectShape)
        ? pluginSettings[terminalPluginId]
        : {};
    return {
        ...omitObjectKeys(parsed, ['terminalClickableLinks']),
        pluginSettings: {
            ...pluginSettings,
            [terminalPluginId]: {
                clickableLinks: parsed.terminalClickableLinks,
                ...terminalSettings,
            },
        },
    };
}

const settingsPathCache: {
    current:
        | Readonly<{
              directoryStats: Readonly<BigIntStats>;
              path: MaybePromise<string | undefined>;
          }>
        | undefined;
} = {
    current: undefined,
};

const settingsPathRead = createSingleFlight(() => {
    return stat(userDataDir, {
        bigint: true,
    }).then(findSettingsPathForDirectory, () => findSettingsPathForDirectory(undefined));
});

/**
 * The user's settings file, whichever format it's in. Undefined when there's none, and throws when
 * there's more than one. The path is reused until the data folder's entries change, so a settings
 * file's contents are never cached here.
 */
export function findSettingsPath() {
    return settingsPathRead.run();
}

function findSettingsPathForDirectory(directory: Readonly<BigIntStats> | undefined) {
    const directoryStats = directory?.isDirectory() ? directory : undefined;
    const cached = settingsPathCache.current;
    if (
        directoryStats &&
        cached &&
        cached.directoryStats.dev === directoryStats.dev &&
        cached.directoryStats.ino === directoryStats.ino &&
        cached.directoryStats.mtimeNs === directoryStats.mtimeNs &&
        cached.directoryStats.ctimeNs === directoryStats.ctimeNs
    ) {
        return cached.path;
    }
    const pathRead = findConfigFile({
        directory: userDataDir,
        baseName: 'settings',
    });
    if (!directoryStats) {
        return pathRead;
    }
    const pending = {
        directoryStats,
        path: pathRead.then(
            (path) => {
                if (settingsPathCache.current === pending) {
                    settingsPathCache.current = {
                        directoryStats,
                        path,
                    };
                }
                return path;
            },
            (error: unknown) => {
                if (settingsPathCache.current === pending) {
                    settingsPathCache.current = undefined;
                }
                throw error;
            },
        ),
    };
    settingsPathCache.current = pending;
    return pending.path;
}

/**
 * Fills in every default `saved` leaves out, recursing into nested objects so a file that sets one
 * forge setting still gets the rest. Arrays are taken whole. Annotated because it's recursive.
 */
export function withSettingsDefaults({
    defaults,
    saved,
}: Readonly<{defaults: Readonly<UnknownObject>; saved: Readonly<UnknownObject>}>): UnknownObject {
    return mapObjectValues(
        {
            ...defaults,
            ...saved,
        },
        (key, value) => {
            const defaultValue = defaults[key];
            return checkValidShape(defaultValue, unknownObjectShape) &&
                checkValidShape(value, unknownObjectShape)
                ? withSettingsDefaults({
                      defaults: defaultValue,
                      saved: value,
                  })
                : value;
        },
    );
}

/**
 * Drops every value equal to its default, and every object left empty, so the saved file holds only
 * what the user chose and a later default change still reaches them. Annotated because it's
 * recursive.
 */
export function stripSettingsDefaults({
    defaults,
    settings,
}: Readonly<{
    defaults: Readonly<UnknownObject>;
    settings: Readonly<UnknownObject>;
}>): UnknownObject {
    return typedObjectFromEntries(
        filterMap(
            getObjectTypedEntries(settings),
            ([
                key,
                value,
            ]) => {
                const defaultValue = defaults[key];
                if (check.deepEquals(value, defaultValue)) {
                    return undefined;
                } else if (
                    !checkValidShape(defaultValue, unknownObjectShape) ||
                    !checkValidShape(value, unknownObjectShape)
                ) {
                    return [
                        key,
                        value,
                    ] as const;
                }
                const stripped = stripSettingsDefaults({
                    defaults: defaultValue,
                    settings: value,
                });
                return getObjectTypedKeys(stripped).length
                    ? ([
                          key,
                          stripped,
                      ] as const)
                    : undefined;
            },
            check.isDefined,
        ),
    );
}

function normalizeSettings(settings: Readonly<Settings>): Settings {
    return {
        ...settings,
        folderPostWorktreeCmds: filterMap(
            settings.folderPostWorktreeCmds,
            (entry) => {
                if (!entry.postWorktreeCmd.trim()) {
                    return undefined;
                }
                return {
                    ...entry,
                    folder: normalizePath(entry.folder),
                };
            },
            check.isDefined,
        ),
        folderReviewSkills: filterMap(
            settings.folderReviewSkills,
            (entry) => {
                if (!entry.reviewSkill.trim()) {
                    return undefined;
                }
                return {
                    ...entry,
                    folder: normalizePath(entry.folder),
                };
            },
            check.isDefined,
        ),
    };
}

const settingsRevisionRead = createSingleFlight(() => {
    return findSettingsPath().then(
        (settingsPath) => {
            return settingsPath
                ? stat(settingsPath).then(
                      ({mtimeMs}) => mtimeMs || 0,
                      () => 0,
                  )
                : 0;
        },
        () => 0,
    );
});

/** Changes whenever the settings file does. 0 while there's no settings file. */
export function readSettingsRevision() {
    return settingsRevisionRead.run();
}

/**
 * Validates raw settings, as read from a file, and fills in their defaults. Throws when they don't
 * match {@link settingsShape}.
 */
export function parseSettings({
    rawSettings,
    source,
}: Readonly<{
    rawSettings: Readonly<UnknownObject>;
    source: string;
}>): Settings {
    const merged = withSettingsDefaults({
        defaults: defaultSettings,
        /**
         * Files written while self-improvement was built in may still have its setting, and files
         * written before `sidebarGrouping` was an account setting may hold a value it no longer
         * has.
         */
        saved: omitObjectKeys(migrateTerminalClickableLinks(rawSettings) || rawSettings, [
            'disableSelfImprovement',
            'sidebarGrouping',
        ]),
    });
    assertValidShape(merged, settingsShape, {}, `Settings from ${source} are invalid.`);
    return normalizeSettings(merged);
}

/**
 * A missing file is the defaults. Any other failure (a read error, unparsable contents, contents
 * that don't match {@link settingsShape}, two settings files) throws, and load-modify-save callers
 * catch it and skip their save so the existing file is preserved.
 */
export async function loadSettings(): Promise<Settings> {
    const settingsPath = await findSettingsPath();
    if (!settingsPath) {
        return defaultSettings;
    }
    const rawSettings = await readSettingsFile(settingsPath);
    assertValidShape(
        rawSettings,
        unknownObjectShape,
        {},
        `Settings from ${settingsPath} are invalid.`,
    );
    return parseSettings({
        rawSettings,
        source: settingsPath,
    });
}

const settingsSnapshotRead = createSingleFlight<Readonly<Settings>>(loadSettings);

/** Like {@link loadSettings}, with one shared file read for overlapping callers. */
export const loadSettingsSnapshot = settingsSnapshotRead.run.bind(settingsSnapshotRead);

/**
 * Always writes `settings.json`, atomically: a non-atomic write leaves a brief empty-file window,
 * and a concurrent {@link loadSettings} that reads it would throw instead of seeing the previous
 * settings. A settings file in another format is moved into the backups once the JSON one exists.
 */
async function writeSettings(settings: Readonly<Settings>): Promise<void> {
    const normalized = normalizeSettings(settings);
    settingsPathRead.discard();
    settingsSnapshotRead.discard();
    try {
        const existingPath = await findSettingsPath().catch(() => undefined);
        await writeFileAtomically({
            path: settingsJsonPath,
            contents: JSON.stringify(
                stripSettingsDefaults({
                    defaults: defaultSettings,
                    settings: normalized,
                }),
                undefined,
                4,
            ),
        });
        if (existingPath && existingPath !== settingsJsonPath) {
            await mkdir(configBackupDir, {
                recursive: true,
            });
            const backupPath = join(
                configBackupDir,
                `settings-replaced-${Date.now()}${extractExtension(existingPath).extension}`,
            );
            await rename(existingPath, backupPath);
            log.info(
                `Converted ${existingPath} to ${settingsJsonPath}. The original is now at ${backupPath}.`,
            );
        }
    } catch (error) {
        log.warning(`Failed to save settings: ${String(error)}`);
        throw error;
    } finally {
        /** Reads that started while the write ran may hold the pre-write contents. */
        settingsPathRead.discard();
        settingsRevisionRead.discard();
        settingsSnapshotRead.discard();
    }
}

const settingsFile = createQueuedFile({
    description: 'settings',
    load: loadSettings,
    write: writeSettings,
});

/** Replaces the user's settings. Runs after any queued {@link updateSettings} calls finish. */
export const saveSettings = settingsFile.save;

/**
 * Load, modify, and save the settings as one queued step so concurrent updates can't overwrite each
 * other. Skips the write when `update` returns `undefined` or when the current settings can't be
 * read, so a transient read failure never resets the user's settings to defaults.
 */
export const updateSettings = settingsFile.update;

const accountSettingsDefaults = pickObjectKeys(defaultSettings, accountSettingKeys);

/** Plugin settings the settings file held before each account had its own. */
const legacyAccountPluginSettingKeys = [
    'build:model-defaults',
    'build:auth-defaults',
];

function parseAccountSettings({
    userId,
    savedSettings,
}: Readonly<{
    userId: PublicUser['id'];
    savedSettings: Readonly<UnknownObject>;
}>) {
    const settings = withSettingsDefaults({
        defaults: accountSettingsDefaults,
        saved: savedSettings,
    });
    assertValidShape(settings, accountSettingsShape, {}, `Account ${userId} has invalid settings.`);
    return settings;
}

async function loadAccountSettings(userId: PublicUser['id']) {
    return parseAccountSettings({
        userId,
        savedSettings: await (await getUserStore()).readAccountSettings(userId),
    });
}

const accountSettingsWrites: {
    /** Settles once every queued account settings write has. */
    last: Promise<unknown>;
} = {
    last: Promise.resolve(),
};

/**
 * Load, modify, and save the account's settings as one queued step, so concurrent changes can't
 * overwrite each other.
 */
function updateAccountSettings({
    userId,
    update,
}: Readonly<{
    userId: PublicUser['id'];
    update: (savedSettings: Readonly<UnknownObject>) => UnknownObject;
}>) {
    const write = accountSettingsWrites.last
        .catch(() => undefined)
        .then(async () => {
            const userStore = await getUserStore();
            await userStore.writeAccountSettings({
                userId,
                savedSettings: stripSettingsDefaults({
                    defaults: accountSettingsDefaults,
                    settings: update(await userStore.readAccountSettings(userId)),
                }),
            });
        });
    accountSettingsWrites.last = write;
    return write;
}

/**
 * {@link loadSettings}, with the account's own value for each of `accountSettingKeys`, which the
 * settings file never holds. Without an account, just {@link loadSettings}.
 */
export async function loadUserSettings(userId: PublicUser['id'] | undefined): Promise<Settings> {
    const [
        settings,
        accountSettings,
    ] = await Promise.all([
        loadSettingsSnapshot(),
        userId ? loadAccountSettings(userId) : undefined,
    ]);
    return {
        ...settings,
        ...accountSettings,
    };
}

/**
 * {@link loadUserSettings} for the request's user, or, for the app's own work, for the admin who
 * inherits ownerless records.
 */
export function loadRequestUserSettings() {
    const userId = findRequestUser()?.id;
    return userId
        ? loadUserSettings(userId)
        : getUserStore()
              .then((userStore) => userStore.findOldestActiveAdmin())
              .then((admin) => loadUserSettings(admin?.id));
}

/**
 * {@link saveSettings}, except each of `accountSettingKeys` is saved to the account and left out of
 * the settings file.
 */
export async function saveUserSettings({
    userId,
    settings,
}: Readonly<{
    userId: PublicUser['id'];
    settings: Readonly<Settings>;
}>) {
    await updateAccountSettings({
        userId,
        update(savedSettings) {
            return {
                ...savedSettings,
                ...pickObjectKeys(settings, accountSettingKeys),
            };
        },
    });
    await saveSettings({
        ...settings,
        ...accountSettingsDefaults,
    });
}

/** Changes only the account's own settings. */
export async function patchUserSettings({
    userId,
    patch,
}: Readonly<{
    userId: PublicUser['id'];
    patch: Readonly<EndpointRequestType<typeof settingsEndpoint, typeof HttpMethod.Patch>>;
}>) {
    await updateAccountSettings({
        userId,
        update(savedSettings) {
            return {
                ...savedSettings,
                ...pickObjectKeys(patch, accountSettingKeys),
            };
        },
    });
    return await loadUserSettings(userId);
}

/**
 * Moves what the settings file and every account keep for folder `from` to folder `to`: its folder
 * entries, its place in the sidebar's folder order and groups, and its key in each plugin setting's
 * `folders` record.
 */
export async function moveFolderSettings({from, to}: Readonly<{from: string; to: string}>) {
    function moveFolder(folder: string) {
        return folder === from ? to : folder;
    }
    function moveEntries<Entry extends Readonly<{folder: string}>>(entries: ReadonlyArray<Entry>) {
        return entries.map((entry) => {
            return {
                ...entry,
                folder: moveFolder(entry.folder),
            };
        });
    }
    function movePluginSettings(
        pluginSettings: Readonly<Record<string, UnknownObject>> | undefined,
    ) {
        return (
            pluginSettings &&
            mapObjectValues(pluginSettings, (pluginSettingKey, value) => {
                if (
                    !checkValidShape(value.folders, unknownObjectShape) ||
                    !(from in value.folders)
                ) {
                    return value;
                }
                return {
                    ...value,
                    folders: {
                        ...omitObjectKeys(value.folders, [
                            from,
                        ]),
                        [to]: value.folders[from],
                    },
                };
            })
        );
    }
    await updateSettings((settings) => {
        return {
            ...settings,
            folderPostWorktreeCmds: moveEntries(settings.folderPostWorktreeCmds),
            folderReviewSkills: moveEntries(settings.folderReviewSkills),
            folderNotifications:
                settings.folderNotifications && moveEntries(settings.folderNotifications),
            pluginSettings: movePluginSettings(settings.pluginSettings),
        };
    });
    const users = await (await getUserStore()).listActiveUsers();
    await Promise.all(
        users.map(async (user) => {
            await updateAccountSettings({
                userId: user.id,
                update(savedSettings) {
                    const settings = parseAccountSettings({
                        userId: user.id,
                        savedSettings,
                    });
                    return {
                        ...settings,
                        sidebarFolderOrder: settings.sidebarFolderOrder?.map(moveFolder),
                        sidebarFolderGroups: settings.sidebarFolderGroups?.map((group) => {
                            return {
                                ...group,
                                folders: group.folders.map(moveFolder),
                            };
                        }),
                        accountPluginSettings: movePluginSettings(settings.accountPluginSettings),
                    };
                },
            });
        }),
    );
}

/**
 * Moves the account settings the settings file still holds, such as from before accounts existed,
 * to `adminUserId`'s account. A value the account already has wins.
 */
export async function adoptOwnerlessSettings(adminUserId: PublicUser['id']) {
    const settings = await loadSettings().catch(() => undefined);
    if (!settings) {
        return;
    }
    const ownerless = stripSettingsDefaults({
        defaults: accountSettingsDefaults,
        settings: {
            ...pickObjectKeys(settings, accountSettingKeys),
            accountPluginSettings: {
                ...settings.accountPluginSettings,
                ...pickObjectKeys(settings.pluginSettings || {}, legacyAccountPluginSettingKeys),
            },
        },
    });
    if (!getObjectTypedKeys(ownerless).length) {
        return;
    }
    await updateAccountSettings({
        userId: adminUserId,
        update(savedSettings) {
            return withSettingsDefaults({
                defaults: ownerless,
                saved: savedSettings,
            });
        },
    });
    await updateSettings((current) => {
        return {
            ...current,
            ...accountSettingsDefaults,
            pluginSettings: omitObjectKeys(
                current.pluginSettings || {},
                legacyAccountPluginSettingKeys,
            ),
        };
    });
}
