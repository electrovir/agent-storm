import {
    defaultSettings,
    ForgeType,
    GitHubPollingDisableReason,
    type PublicUser,
    settingsShape,
    SidebarSorting,
    UserRole,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {checkValidShape} from 'object-shape-tester';
import {type UserStore} from './users-database.js';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-settings-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {splitLegacyConfig} = await import('./settings-migration.js');
const {
    adoptOwnerlessSettings,
    loadSettings,
    loadUserSettings,
    migrateTerminalClickableLinks,
    moveFolderSettings,
    parseSettings,
    patchUserSettings,
    saveUserSettings,
    stripSettingsDefaults,
    withSettingsDefaults,
} = await import('./settings.js');
const {settingsJsonPath} = await import('./file-paths.js');
const {withTestUserStore} = await import('./users-database.mock.js');

describe(splitLegacyConfig.name, () => {
    it('moves app state out and legacy keys under forges.github', () => {
        const {settings, appState} = splitLegacyConfig({
            legacyConfig: {
                useWebgl: false,
                postWorktreeCmd: null,
                disabledGitHubPolling: true,
                githubPollingAutoDisable: {
                    reason: GitHubPollingDisableReason.RateLimited,
                    disabledUntilMs: 1000,
                },
                trustedBotLogins: [
                    'my-bot',
                ],
                repos: [
                    {
                        path: resolve('/tmp/project-a'),
                        postWorktreeCmd: 'npm ci',
                        lastInteractedAtMs: 5,
                    },
                    {
                        path: resolve('/tmp/project-b'),
                        postWorktreeCmd: null,
                    },
                ],
            },
            legacyReviewConfig: {
                defaultInitCmd: 'npm i',
                repos: [],
            },
        });

        assert.deepEquals(
            {
                settings: selectFrom(settings, {
                    useWebgl: true,
                    postWorktreeCmd: true,
                    folderPostWorktreeCmds: true,
                    review: true,
                    forges: {
                        [ForgeType.Github]: true,
                    },
                }),
                appState,
            },
            {
                settings: {
                    useWebgl: false,
                    postWorktreeCmd: '',
                    folderPostWorktreeCmds: [
                        {
                            folder: resolve('/tmp/project-a'),
                            postWorktreeCmd: 'npm ci',
                        },
                    ],
                    review: {
                        initCmd: 'npm i',
                        repos: [],
                    },
                    forges: {
                        [ForgeType.Github]: {
                            disabledGitHubPolling: true,
                            trustedBotLogins: [
                                'my-bot',
                            ],
                        },
                    },
                },
                appState: {
                    repos: [
                        {
                            path: resolve('/tmp/project-a'),
                            lastInteractedAtMs: 5,
                        },
                        {
                            path: resolve('/tmp/project-b'),
                        },
                    ],
                    githubPollingAutoDisable: {
                        reason: GitHubPollingDisableReason.RateLimited,
                        disabledUntilMs: 1000,
                    },
                },
            },
        );
    });
});

describe(withSettingsDefaults.name, () => {
    it('fills in missing forges and missing settings inside a forge', () => {
        const settings = withSettingsDefaults({
            defaults: defaultSettings,
            saved: {
                forges: {
                    [ForgeType.Github]: {
                        trustedBotLogins: [
                            'my-bot',
                        ],
                    },
                },
            },
        });

        assert.isTrue(checkValidShape(settings, settingsShape));
        assert.deepEquals(settings.forges, {
            ...defaultSettings.forges,
            [ForgeType.Github]: {
                ...defaultSettings.forges[ForgeType.Github],
                trustedBotLogins: [
                    'my-bot',
                ],
            },
        });
    });
});

describe(stripSettingsDefaults.name, () => {
    it('keeps only what differs from the defaults', () => {
        const stripped = stripSettingsDefaults({
            defaults: defaultSettings,
            settings: {
                ...defaultSettings,
                useWebgl: false,
                forges: {
                    ...defaultSettings.forges,
                    [ForgeType.Github]: {
                        ...defaultSettings.forges[ForgeType.Github],
                        trustedBotLogins: [
                            'my-bot',
                        ],
                    },
                },
            },
        });

        assert.deepEquals(stripped, {
            useWebgl: false,
            forges: {
                [ForgeType.Github]: {
                    trustedBotLogins: [
                        'my-bot',
                    ],
                },
            },
        });
    });
});

describe(migrateTerminalClickableLinks.name, () => {
    it('moves the old top-level setting under the terminal plugin', () => {
        assert.deepEquals(
            migrateTerminalClickableLinks({
                useWebgl: false,
                terminalClickableLinks: false,
                pluginSettings: {
                    other: {
                        a: 1,
                    },
                },
            }),
            {
                useWebgl: false,
                pluginSettings: {
                    other: {
                        a: 1,
                    },
                    terminal: {
                        clickableLinks: false,
                    },
                },
            },
        );
    });

    it('keeps a value already stored under the plugin', () => {
        assert.deepEquals(
            migrateTerminalClickableLinks({
                terminalClickableLinks: false,
                pluginSettings: {
                    terminal: {
                        clickableLinks: true,
                    },
                },
            }),
            {
                pluginSettings: {
                    terminal: {
                        clickableLinks: true,
                    },
                },
            },
        );
    });

    it('leaves settings without the old key alone', () => {
        assert.isUndefined(
            migrateTerminalClickableLinks({
                useWebgl: false,
            }),
        );
    });
});

describe(parseSettings.name, () => {
    it('reads a settings file that still has the old terminal links key', () => {
        assert.deepEquals(
            parseSettings({
                rawSettings: {
                    terminalClickableLinks: false,
                },
                source: 'a test',
            }).pluginSettings,
            {
                terminal: {
                    clickableLinks: false,
                },
            },
        );
    });
});

describe('account settings', () => {
    async function withAdmin(
        callback: (params: {adminId: PublicUser['id']; store: UserStore}) => Promise<void>,
    ) {
        await rm(settingsJsonPath, {
            force: true,
        });
        await withTestUserStore(async (store) => {
            const admin = await store.createFirstAdmin({
                username: 'alice',
                password: 'correct horse',
            });
            await callback({
                adminId: admin.id,
                store,
            });
        });
    }

    it('adopts the account settings a settings file still holds, keeping what the account already has', async () => {
        await withAdmin(async ({adminId}) => {
            await patchUserSettings({
                userId: adminId,
                patch: {
                    sidebarSorting: SidebarSorting.Activity,
                },
            });
            await writeFile(
                settingsJsonPath,
                JSON.stringify({
                    diffSoftWrap: false,
                    sidebarSorting: SidebarSorting.Date,
                    postWorktreeCmd: 'npm ci',
                    pluginSettings: {
                        'build:model-defaults': {
                            model: 'a-model',
                        },
                        'build:auth-defaults': {
                            auth: 'an-auth',
                        },
                        'another-plugin': {
                            keep: true,
                        },
                    },
                }),
            );
            await adoptOwnerlessSettings(adminId);
            /** Running again, as each start does, changes nothing. */
            await adoptOwnerlessSettings(adminId);

            const account = await loadUserSettings(adminId);
            const file = await loadSettings();
            assert.deepEquals(
                {
                    account: selectFrom(account, {
                        diffSoftWrap: true,
                        sidebarSorting: true,
                        accountPluginSettings: true,
                    }),
                    file: selectFrom(file, {
                        diffSoftWrap: true,
                        sidebarSorting: true,
                        postWorktreeCmd: true,
                        pluginSettings: true,
                    }),
                },
                {
                    account: {
                        diffSoftWrap: false,
                        sidebarSorting: SidebarSorting.Activity,
                        accountPluginSettings: {
                            'build:model-defaults': {
                                model: 'a-model',
                            },
                            'build:auth-defaults': {
                                auth: 'an-auth',
                            },
                        },
                    },
                    file: {
                        diffSoftWrap: defaultSettings.diffSoftWrap,
                        sidebarSorting: defaultSettings.sidebarSorting,
                        postWorktreeCmd: 'npm ci',
                        pluginSettings: {
                            'another-plugin': {
                                keep: true,
                            },
                        },
                    },
                },
            );
        });
    });

    it('saves account settings to the account and the rest to the settings file', async () => {
        await withAdmin(async ({adminId}) => {
            await saveUserSettings({
                userId: adminId,
                settings: {
                    ...defaultSettings,
                    diffSoftWrap: false,
                    postWorktreeCmd: 'npm ci',
                },
            });
            assert.deepEquals(
                {
                    account: selectFrom(await loadUserSettings(adminId), {
                        diffSoftWrap: true,
                        postWorktreeCmd: true,
                    }),
                    fileHoldsAccountSetting: Object.hasOwn(
                        JSON.parse(await readFile(settingsJsonPath, 'utf8')),
                        'diffSoftWrap',
                    ),
                },
                {
                    account: {
                        diffSoftWrap: false,
                        postWorktreeCmd: 'npm ci',
                    },
                    fileHoldsAccountSetting: false,
                },
            );
        });
    });

    it("moves a folder's settings in the file and in the account", async () => {
        await withAdmin(async ({adminId}) => {
            await saveUserSettings({
                userId: adminId,
                settings: {
                    ...defaultSettings,
                    folderPostWorktreeCmds: [
                        {
                            folder: '/old',
                            postWorktreeCmd: 'make setup',
                        },
                        {
                            folder: '/other',
                            postWorktreeCmd: 'make deps',
                        },
                    ],
                    sidebarFolderOrder: [
                        '/other',
                        '/old',
                    ],
                    accountPluginSettings: {
                        'build:model-defaults': {
                            folders: {
                                '/old': {
                                    model: 'a-model',
                                },
                            },
                        },
                    },
                },
            });
            await moveFolderSettings({
                from: '/old',
                to: '/new',
            });
            assert.deepEquals(
                selectFrom(await loadUserSettings(adminId), {
                    folderPostWorktreeCmds: true,
                    sidebarFolderOrder: true,
                    accountPluginSettings: true,
                }),
                {
                    folderPostWorktreeCmds: [
                        {
                            folder: '/new',
                            postWorktreeCmd: 'make setup',
                        },
                        {
                            folder: '/other',
                            postWorktreeCmd: 'make deps',
                        },
                    ],
                    sidebarFolderOrder: [
                        '/other',
                        '/new',
                    ],
                    accountPluginSettings: {
                        'build:model-defaults': {
                            folders: {
                                '/new': {
                                    model: 'a-model',
                                },
                            },
                        },
                    },
                },
            );
        });
    });

    it("patches one account's settings without touching another's or the file", async () => {
        await withAdmin(async ({adminId, store}) => {
            const member = await store.createUser({
                username: 'bob',
                password: 'correct horse',
                role: UserRole.Restricted,
                settingsSourceUserId: adminId,
            });
            const patched = await patchUserSettings({
                userId: adminId,
                patch: {
                    diffSoftWrap: false,
                },
            });
            assert.deepEquals(
                {
                    patched: patched.diffSoftWrap,
                    member: (await loadUserSettings(member.id)).diffSoftWrap,
                    file: (await loadSettings()).diffSoftWrap,
                },
                {
                    patched: false,
                    member: defaultSettings.diffSoftWrap,
                    file: defaultSettings.diffSoftWrap,
                },
            );
        });
    });
});
