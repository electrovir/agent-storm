import {
    defaultSettings,
    settingsPatchKeys,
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
import {normalizePath, userDataDir, writeFileAtomically} from 'agent-storm-util';
import {findConfigFile, parseConfigContents} from 'config-vir';
import {mkdir, rename, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {
    assertValidShape,
    checkValidShape,
    defineShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {configBackupDir, settingsJsonPath} from './file-paths.js';
import {createQueuedFile} from './queued-file.js';
import {getUserStore} from './users-database.js';

/** Any plain JSON-style object, whatever it holds. */
export const unknownObjectShape = defineShape(
    recordShape({
        keys: '',
        values: unknownShape(),
    }),
);

/**
 * Moves the links setting from where older files kept it (the top-level `terminalClickableLinks`,
 * then the terminal plugin's `clickableLinks`) to the top-level `clickableLinks`. The newest place
 * that has a value wins. Returns `undefined` when neither old place is in the settings.
 */
export function migrateClickableLinks(parsed: Readonly<UnknownObject>): UnknownObject | undefined {
    const pluginSettings = checkValidShape(parsed.pluginSettings, unknownObjectShape)
        ? parsed.pluginSettings
        : {};
    const terminalSettings = checkValidShape(pluginSettings[terminalPluginId], unknownObjectShape)
        ? pluginSettings[terminalPluginId]
        : {};
    const hasPluginValue = check.hasKey(terminalSettings, 'clickableLinks');
    if (!hasPluginValue && !check.hasKey(parsed, 'terminalClickableLinks')) {
        return undefined;
    }
    const remainingTerminalSettings = omitObjectKeys(terminalSettings, ['clickableLinks']);
    return {
        ...omitObjectKeys(parsed, ['terminalClickableLinks']),
        clickableLinks: check.hasKey(parsed, 'clickableLinks')
            ? parsed.clickableLinks
            : hasPluginValue
              ? terminalSettings.clickableLinks
              : parsed.terminalClickableLinks,
        pluginSettings: Object.keys(remainingTerminalSettings).length
            ? {
                  ...pluginSettings,
                  [terminalPluginId]: remainingTerminalSettings,
              }
            : omitObjectKeys(pluginSettings, [terminalPluginId]),
    };
}

const settingsPathCache: {
    current:
        | Readonly<{directoryRevision: string; path: MaybePromise<string | undefined>}>
        | undefined;
} = {
    current: undefined,
};

/**
 * The user's settings file, whichever format it's in. Undefined when there's none, and throws when
 * there's more than one. The path is reused until the data folder's entries change, so a settings
 * file's contents are never cached here.
 */
export async function findSettingsPath() {
    const directory = await stat(userDataDir, {
        bigint: true,
    }).catch(() => undefined);
    const directoryRevision = directory?.isDirectory()
        ? `${directory.dev}:${directory.ino}:${directory.mtimeNs}:${directory.ctimeNs}`
        : undefined;
    const cached = settingsPathCache.current;
    if (directoryRevision != undefined && cached?.directoryRevision === directoryRevision) {
        return cached.path;
    }
    const pathRead = findConfigFile({
        directory: userDataDir,
        baseName: 'settings',
    });
    if (directoryRevision == undefined) {
        return await pathRead;
    }
    const pending = {
        directoryRevision,
        path: pathRead,
    };
    settingsPathCache.current = pending;
    try {
        const path = await pathRead;
        if (settingsPathCache.current === pending) {
            settingsPathCache.current = {
                directoryRevision,
                path,
            };
        }
        return path;
    } catch (error) {
        if (settingsPathCache.current === pending) {
            settingsPathCache.current = undefined;
        }
        throw error;
    }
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
        getObjectTypedEntries(settings).flatMap(
            ([
                key,
                value,
            ]) => {
                const defaultValue = defaults[key];
                if (check.deepEquals(value, defaultValue)) {
                    return [];
                } else if (
                    !checkValidShape(defaultValue, unknownObjectShape) ||
                    !checkValidShape(value, unknownObjectShape)
                ) {
                    return [
                        [
                            key,
                            value,
                        ],
                    ];
                }
                const stripped = stripSettingsDefaults({
                    defaults: defaultValue,
                    settings: value,
                });
                return getObjectTypedKeys(stripped).length
                    ? [
                          [
                              key,
                              stripped,
                          ],
                      ]
                    : [];
            },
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

/** Changes whenever the settings file does. 0 while there's no settings file. */
export async function readSettingsRevision() {
    const settingsPath = await findSettingsPath().catch(() => undefined);
    return (settingsPath && (await stat(settingsPath).catch(() => undefined))?.mtimeMs) || 0;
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
        /** Files written while self-improvement was built in may still have its setting. */
        saved: omitObjectKeys(migrateClickableLinks(rawSettings) || rawSettings, [
            'disableSelfImprovement',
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
    return parseSettings({
        rawSettings: await parseConfigContents({
            configPath: settingsPath,
        }),
        source: settingsPath,
    });
}

/**
 * Always writes `settings.json`, atomically: a non-atomic write leaves a brief empty-file window,
 * and a concurrent {@link loadSettings} that reads it would throw instead of seeing the previous
 * settings. A settings file in another format is moved into the backups once the JSON one exists.
 */
async function writeSettings(settings: Readonly<Settings>): Promise<void> {
    const normalized = normalizeSettings(settings);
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

/**
 * {@link loadSettings}, with the account's own `onlyShowRecent`, which the settings file never
 * holds.
 */
export async function loadUserSettings(userId: PublicUser['id']): Promise<Settings> {
    const [
        settings,
        account,
    ] = await Promise.all([
        loadSettings(),
        getUserStore().then((userStore) => userStore.readOnlyShowRecent(userId)),
    ]);
    return {
        ...settings,
        onlyShowRecent: account.onlyShowRecent,
    };
}

/**
 * {@link saveSettings}, except `onlyShowRecent` is saved to the account and left out of the settings
 * file. Settings without `onlyShowRecent` leave the account's value as it is.
 */
export async function saveUserSettings({
    userId,
    settings,
}: Readonly<{
    userId: PublicUser['id'];
    settings: Readonly<Settings>;
}>) {
    if (settings.onlyShowRecent != undefined) {
        await (
            await getUserStore()
        ).setOnlyShowRecent({
            userId,
            onlyShowRecent: settings.onlyShowRecent,
        });
    }
    await saveSettings({
        ...settings,
        onlyShowRecent: defaultSettings.onlyShowRecent,
    });
}

/** Either revision can change while the other stays the same, even when the other is newer. */
export async function readSettingsRevisions(userId: PublicUser['id'] | undefined) {
    const [
        settingsRevision,
        account,
    ] = await Promise.all([
        readSettingsRevision(),
        userId
            ? getUserStore().then((userStore) => userStore.readOnlyShowRecent(userId))
            : undefined,
    ]);
    return {
        settingsRevision,
        accountSettingsRevision: account?.updatedAtMs ?? 0,
    };
}

export async function patchUserSettings({
    userId,
    patch,
}: Readonly<{
    userId: PublicUser['id'];
    patch: Readonly<EndpointRequestType<typeof settingsEndpoint, typeof HttpMethod.Patch>>;
}>) {
    const {onlyShowRecent, ...settingsChanges} = pickObjectKeys(patch, settingsPatchKeys);
    const settings = getObjectTypedKeys(settingsChanges).length
        ? await updateSettings((current) => {
              return {
                  ...current,
                  ...settingsChanges,
              };
          })
        : await loadSettings();
    if (!settings) {
        throw new Error('Could not read settings to apply the changes.');
    }
    const userStore = await getUserStore();
    if (onlyShowRecent != undefined) {
        await userStore.setOnlyShowRecent({
            userId,
            onlyShowRecent,
        });
    }
    return {
        ...settings,
        onlyShowRecent: (await userStore.readOnlyShowRecent(userId)).onlyShowRecent,
    };
}
