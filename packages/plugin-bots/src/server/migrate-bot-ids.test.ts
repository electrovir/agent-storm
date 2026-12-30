import {RuntimeMode} from '@agent-storm/plugin-build/src/build-api.js';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, readdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BotRunStatus, BotRunTrigger} from '../bots-api.js';

/** The data folder is read when the modules load, so it's set before they're imported. */
const testDir = await realpath(mkdtempSync(join(tmpdir(), 'agent-storm-migrate-bot-ids-')));
process.env.AGENT_STORM_DATA_DIR = join(testDir, 'data');
process.once('exit', () => {
    rmSync(testDir, {
        recursive: true,
        force: true,
    });
});
const {isFolderTrusted, runCommand, saveFolderTrust} = await import('agent-storm-util');
const {createBotId, createRepoId} = await import('./bot-discovery.js');
const {createBotsStorage} = await import('./bots-storage.js');
const {migrateBotIds} = await import('./migrate-bot-ids.js');

async function createRepo({folder, origin}: Readonly<{folder: string; origin: string}>) {
    await mkdir(folder, {
        recursive: true,
    });
    await runCommand('git', ['init'], {
        cwd: folder,
        timeout: {
            seconds: 10,
        },
    });
    await runCommand(
        'git',
        [
            'remote',
            'add',
            'origin',
            origin,
        ],
        {
            cwd: folder,
            timeout: {
                seconds: 10,
            },
        },
    );
}

/** Every file under `folder`, by path, so two snapshots show whether anything changed. */
async function readTree(folder: string) {
    const paths = await readdir(folder, {
        recursive: true,
        withFileTypes: true,
    });
    return new Map(
        await Promise.all(
            paths
                .filter((entry) => entry.isFile())
                .map(async (entry) => {
                    const path = join(entry.parentPath, entry.name);
                    return [
                        path,
                        await readFile(path, 'utf8'),
                    ] as const;
                }),
        ),
    );
}

describe(migrateBotIds.name, () => {
    it('moves a repo keyed by folder, and its bots, to its remote', async () => {
        const dataDir = join(testDir, 'plugin-data');
        const storage = createBotsStorage(dataDir);
        const appPath = '/repos/app';
        const copyPath = join(testDir, 'app-copy');
        const gonePath = '/repos/gone';
        const remoteKey = 'github.com/owner/app';
        function toLegacyBotId(repoPath: string) {
            return createBotId({
                repoKey: repoPath,
                name: 'watch',
            });
        }
        const newBotId = createBotId({
            repoKey: remoteKey,
            name: 'watch',
        });
        /** The installed folder is gone, so only its checkout knows its remote. */
        await createRepo({
            folder: storage.toCheckoutPath(createRepoId(appPath)),
            origin: 'git@github.com:Owner/App.git',
        });
        await createRepo({
            folder: copyPath,
            origin: 'https://github.com/owner/app.git',
        });
        await saveFolderTrust({
            folder: storage.toCheckoutPath(createRepoId(appPath)),
            isTrusted: true,
        });
        await mkdir(storage.toMemoryPath(toLegacyBotId(appPath)), {
            recursive: true,
        });
        await writeFile(join(storage.toMemoryPath(toLegacyBotId(appPath)), 'notes.md'), 'remember');
        const installation = {
            installed: [
                'watch',
            ],
            dismissed: [],
            isAutoUpdateEnabled: true,
        };
        const settings = {
            isEnabled: true,
            runtimeMode: RuntimeMode.Auto,
        };
        await writeFile(
            storage.paths.bots,
            JSON.stringify({
                installations: [
                    {
                        ...installation,
                        repoPath: copyPath,
                        lastAttemptAt: 1,
                    },
                    {
                        ...installation,
                        repoPath: appPath,
                        lastAttemptAt: 2,
                    },
                    {
                        ...installation,
                        repoPath: gonePath,
                        lastAttemptAt: 3,
                    },
                ],
                bots: [
                    {
                        botId: toLegacyBotId(appPath),
                        settings,
                    },
                ],
                knownBots: [
                    appPath,
                    copyPath,
                    gonePath,
                ].map((repoPath) => {
                    return {
                        botId: toLegacyBotId(repoPath),
                        repoPath,
                    };
                }),
            }),
        );
        await storage.writeRuns({
            botId: toLegacyBotId(appPath),
            runs: [
                {
                    id: 'run',
                    botId: toLegacyBotId(appPath),
                    trigger: BotRunTrigger.Manual,
                    status: BotRunStatus.Succeeded,
                    startedAt: 1,
                    reports: [],
                    aiThreadIds: [],
                    startedThreadIds: [],
                },
            ],
        });
        await storage.writeBotEnvs({
            bots: [
                {
                    botId: toLegacyBotId(appPath),
                    env: {
                        TOKEN: 'value',
                    },
                },
            ],
        });
        await storage.writeAiThreads({
            threads: [
                {
                    botId: toLegacyBotId(appPath),
                    threadId: 'thread',
                    startedAt: 1,
                },
            ],
        });

        await migrateBotIds(dataDir);
        const migrated = await readTree(dataDir);
        await migrateBotIds(dataDir);

        assert.deepEquals(
            {
                bots: await storage.readBots(),
                runs: [
                    ...(await storage.readAllRuns()),
                ].map(
                    ([
                        botId,
                        runs,
                    ]) => {
                        return [
                            botId,
                            runs.map((run) => run.botId),
                        ];
                    },
                ),
                envs: await storage.readBotEnvs(),
                aiThreads: (await storage.readAiThreads()).threads.map((thread) => thread.botId),
                memory: await readFile(join(storage.toMemoryPath(newBotId), 'notes.md'), 'utf8'),
                checkouts: await readdir(join(dataDir, 'checkouts'), {
                    withFileTypes: true,
                }).then((entries) => {
                    return entries
                        .map((entry) => {
                            return [
                                entry.name,
                                entry.isSymbolicLink(),
                            ];
                        })
                        .toSorted();
                }),
                legacyCheckout: await realpath(storage.toCheckoutPath(createRepoId(appPath))),
                isCheckoutTrusted: await isFolderTrusted(
                    storage.toCheckoutPath(createRepoId(remoteKey)),
                ),
                isUnchangedOnRerun: [
                    ...(await readTree(dataDir)),
                ].every(
                    ([
                        path,
                        contents,
                    ]) => migrated.get(path) === contents,
                ),
            },
            {
                bots: {
                    installations: [
                        {
                            ...installation,
                            remoteKey,
                            repoPath: appPath,
                            lastAttemptAt: 2,
                        },
                    ],
                    bots: [
                        {
                            botId: newBotId,
                            settings,
                        },
                    ],
                    knownBots: [
                        appPath,
                        copyPath,
                    ].map((repoPath) => {
                        return {
                            botId: repoPath === appPath ? newBotId : toLegacyBotId(repoPath),
                            remoteKey,
                        };
                    }),
                    threadOwnerRenames: [
                        {
                            from: toLegacyBotId(appPath),
                            to: newBotId,
                        },
                    ],
                },
                runs: [
                    [
                        newBotId,
                        [
                            newBotId,
                        ],
                    ],
                ],
                envs: {
                    bots: [
                        {
                            botId: newBotId,
                            env: {
                                TOKEN: 'value',
                            },
                        },
                    ],
                },
                aiThreads: [
                    newBotId,
                ],
                memory: 'remember',
                checkouts: [
                    [
                        createRepoId(appPath),
                        true,
                    ],
                    [
                        createRepoId(remoteKey),
                        false,
                    ],
                ].toSorted(),
                legacyCheckout: storage.toCheckoutPath(createRepoId(remoteKey)),
                isCheckoutTrusted: true,
                isUnchangedOnRerun: true,
            },
        );
    });
    it('keeps the bots of every copy, preferring a working copy', async () => {
        const dataDir = join(testDir, 'merged-data');
        const storage = createBotsStorage(dataDir);
        const workingPath = join(testDir, 'merged-working');
        const failedPath = join(testDir, 'merged-failed');
        const remoteKey = 'github.com/owner/merged';
        await Promise.all(
            [
                workingPath,
                failedPath,
            ].map(async (folder) => {
                await createRepo({
                    folder,
                    origin: 'https://github.com/owner/merged.git',
                });
            }),
        );
        await mkdir(dataDir, {
            recursive: true,
        });
        await writeFile(
            storage.paths.bots,
            JSON.stringify({
                installations: [
                    {
                        repoPath: workingPath,
                        installed: [
                            'watch',
                            'extra',
                        ],
                        dismissed: [],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 1,
                    },
                    {
                        repoPath: failedPath,
                        installed: [],
                        dismissed: [
                            'watch',
                            'other',
                        ],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 2,
                        setupError: 'Failed.',
                    },
                ],
                bots: [],
            }),
        );

        await migrateBotIds(dataDir);

        const {installations, threadOwnerRenames} = await storage.readBots();
        assert.deepEquals(
            {
                installations,
                threadOwnerRenames,
            },
            {
                installations: [
                    {
                        remoteKey,
                        repoPath: workingPath,
                        installed: [
                            'watch',
                            'extra',
                        ],
                        dismissed: [
                            'other',
                        ],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 1,
                    },
                ],
                threadOwnerRenames: [
                    {
                        name: 'watch',
                        repoPath: workingPath,
                    },
                    {
                        name: 'extra',
                        repoPath: workingPath,
                    },
                    {
                        name: 'other',
                        repoPath: failedPath,
                    },
                ].map(({name, repoPath}) => {
                    return {
                        from: createBotId({
                            repoKey: repoPath,
                            name,
                        }),
                        to: createBotId({
                            repoKey: remoteKey,
                            name,
                        }),
                    };
                }),
            },
        );
    });
    it("reads a repo's remote from its folder before its older checkout", async () => {
        const dataDir = join(testDir, 'renamed-data');
        const storage = createBotsStorage(dataDir);
        const repoPath = join(testDir, 'renamed');
        await createRepo({
            folder: repoPath,
            origin: 'https://github.com/new-owner/renamed.git',
        });
        await createRepo({
            folder: storage.toCheckoutPath(createRepoId(repoPath)),
            origin: 'https://github.com/old-owner/renamed.git',
        });
        await writeFile(
            storage.paths.bots,
            JSON.stringify({
                installations: [
                    {
                        repoPath,
                        installed: [
                            'watch',
                        ],
                        dismissed: [],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 1,
                    },
                ],
                bots: [],
            }),
        );

        await migrateBotIds(dataDir);

        assert.deepEquals(
            (await storage.readBots()).installations?.map(({remoteKey}) => remoteKey),
            [
                'github.com/new-owner/renamed',
            ],
        );
    });
    it('leaves a checkout untrusted when its trust was revoked', async () => {
        const dataDir = join(testDir, 'untrusted-data');
        const storage = createBotsStorage(dataDir);
        const repoPath = '/repos/untrusted';
        const checkout = storage.toCheckoutPath(createRepoId('github.com/owner/untrusted'));
        await createRepo({
            folder: storage.toCheckoutPath(createRepoId(repoPath)),
            origin: 'https://github.com/owner/untrusted.git',
        });
        await writeFile(
            storage.paths.bots,
            JSON.stringify({
                installations: [
                    {
                        repoPath,
                        installed: [
                            'watch',
                        ],
                        dismissed: [],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 1,
                    },
                ],
                bots: [],
            }),
        );

        await migrateBotIds(dataDir);

        assert.deepEquals(
            {
                isMoved: (await readdir(checkout)).includes('.git'),
                isTrusted: await isFolderTrusted(checkout),
            },
            {
                isMoved: true,
                isTrusted: false,
            },
        );
    });
    it('changes nothing when git cannot read a repo', async () => {
        const dataDir = join(testDir, 'unreadable-data');
        const storage = createBotsStorage(dataDir);
        const repoPath = join(testDir, 'unreadable');
        await createRepo({
            folder: repoPath,
            origin: 'https://github.com/owner/unreadable.git',
        });
        await writeFile(join(repoPath, '.git', 'config'), 'not a config');
        await mkdir(dataDir, {
            recursive: true,
        });
        await writeFile(
            storage.paths.bots,
            JSON.stringify({
                installations: [
                    {
                        repoPath,
                        installed: [
                            'watch',
                        ],
                        dismissed: [],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 1,
                    },
                ],
                bots: [],
            }),
        );
        const before = await readTree(dataDir);

        await assert.throws(migrateBotIds(dataDir));

        assert.deepEquals(await readTree(dataDir), before);
    });
    it('keeps bot data files it cannot read', async () => {
        const dataDir = join(testDir, 'corrupt-data');
        const storage = createBotsStorage(dataDir);
        const repoPath = join(testDir, 'corrupt');
        await createRepo({
            folder: repoPath,
            origin: 'https://github.com/owner/corrupt.git',
        });
        await mkdir(dataDir, {
            recursive: true,
        });
        await writeFile(
            storage.paths.bots,
            JSON.stringify({
                installations: [
                    {
                        repoPath,
                        installed: [
                            'watch',
                        ],
                        dismissed: [],
                        isAutoUpdateEnabled: true,
                        lastAttemptAt: 1,
                    },
                ],
                bots: [],
            }),
        );
        await writeFile(storage.paths.botEnvs, '{broken');
        await writeFile(storage.paths.aiThreads, '{broken');

        await migrateBotIds(dataDir);

        assert.deepEquals(
            [
                await readFile(storage.paths.botEnvs, 'utf8'),
                await readFile(storage.paths.aiThreads, 'utf8'),
            ],
            [
                '{broken',
                '{broken',
            ],
        );
    });
});
