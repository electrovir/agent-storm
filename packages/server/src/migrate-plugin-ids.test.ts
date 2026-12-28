import {UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-plugin-ids-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {migratePluginIds, replaceLegacyKeys} = await import('./migrate-plugin-ids.js');
const {loadAppState, updateAppState} = await import('./app-state.js');
const {pluginDataDir, pluginsDir} = await import('./file-paths.js');
const {readPlugins} = await import('./plugins.js');
const {changeAppLayout, readAppLayout} = await import('./ui-layout.js');
const {withTestUserStore} = await import('./users-database.mock.js');

const buildRename = {
    legacyId: 'build-v2',
    currentId: 'build',
};

describe(replaceLegacyKeys.name, () => {
    it('renames keys that use the legacy id, alone or as a prefix', () => {
        assert.deepEquals(
            replaceLegacyKeys(buildRename, {
                'build-v2': 1,
                'build-v2:thread': 2,
                'agent-storm:build-v2:sidebar': 3,
                terminal: 4,
            }),
            {
                build: 1,
                'build:thread': 2,
                'agent-storm:build:sidebar': 3,
                terminal: 4,
            },
        );
    });
    it("drops an earlier plugin's keys when legacy keys replace them", () => {
        assert.deepEquals(
            replaceLegacyKeys(buildRename, {
                build: 'first',
                'build:thread': 'first',
                'build-v2': 'second',
            }),
            {
                build: 'second',
            },
        );
    });
    it('leaves ids that only start with the legacy id alone', () => {
        assert.isUndefined(
            replaceLegacyKeys(buildRename, {
                'build-v2foo': 1,
                build: 2,
            }),
        );
    });
    it('changes nothing on a second run', () => {
        const migrated = replaceLegacyKeys(buildRename, {
            'build-v2': 1,
        });
        assert.isUndefined(replaceLegacyKeys(buildRename, migrated));
    });
});

describe(migratePluginIds.name, () => {
    it("moves a renamed plugin's data, tabs, and member access to its current id", async () => {
        await withTestUserStore(async (store) => {
            const admin = await store.createFirstAdmin({
                username: 'Alice',
                password: 'correct horse',
            });
            await store.createUser({
                username: 'Bob',
                password: 'battery staple',
                role: UserRole.Restricted,
                access: {
                    folders: [],
                    activities: [
                        'metrics',
                        'terminal',
                    ],
                },
                settingsSourceUserId: admin.id,
            });
            await mkdir(join(pluginDataDir, 'metrics'), {
                recursive: true,
            });
            await changeAppLayout(admin.id, () => {
                return {
                    mainTabOrder: [
                        'terminal',
                        'metrics',
                    ],
                    enabledActivities: {
                        metrics: true,
                    },
                };
            });

            await updateAppState((state) => {
                return {
                    ...state,
                    notifications: [
                        {
                            id: 'sign-in',
                            typeId: 'metrics:awsSignIn',
                            title: "Sign in to AWS profile 'test' again",
                            body: '',
                            paths: [
                                'metrics',
                            ],
                            isPersistent: true,
                        },
                    ],
                };
            });

            await migratePluginIds();
            /** Every start runs it again. */
            await migratePluginIds();

            const {mainTabOrder, enabledActivities} = await readAppLayout(admin.id);
            assert.deepEquals(
                {
                    dataFolders: await readdir(pluginDataDir),
                    mainTabOrder,
                    enabledActivities,
                    notifications: (await loadAppState()).notifications?.map(({typeId, paths}) => {
                        return {
                            typeId,
                            paths,
                        };
                    }),
                    memberActivities: (await store.listActiveUsers()).map((user) => {
                        return user.access?.activities;
                    }),
                },
                {
                    dataFolders: [
                        'graphs',
                    ],
                    mainTabOrder: [
                        'terminal',
                        'graphs',
                    ],
                    enabledActivities: {
                        graphs: true,
                    },
                    notifications: [
                        {
                            typeId: 'graphs:awsSignIn',
                            paths: [
                                'graphs',
                            ],
                        },
                    ],
                    memberActivities: [
                        undefined,
                        [
                            'graphs',
                            'terminal',
                        ],
                    ],
                },
            );
        });
    });
    it('keeps other plugins from using a legacy id', async () => {
        const folder = join(pluginsDir, 'third-party');
        await mkdir(folder, {
            recursive: true,
        });
        await writeFile(join(folder, 'browser.js'), '');
        await writeFile(
            join(folder, 'agent-storm-plugin.json'),
            JSON.stringify({
                id: 'metrics',
                name: 'Metrics',
                description: '',
                coreVersionRange: '*',
                browserEntry: 'browser.js',
                activities: [],
                panes: [],
            }),
        );

        const {plugins} = await readPlugins();
        assert.strictEquals(
            plugins.find(({folderName}) => folderName === 'third-party')?.problem,
            "Its agent-storm-plugin.json id 'metrics' is reserved: a built-in plugin used it before.",
        );
    });
});
