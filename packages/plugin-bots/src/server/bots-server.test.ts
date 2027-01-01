import {BotAiProvider} from '@agent-storm/bot/src/bot-ai.js';
import {
    botCalls,
    botRunFileShape,
    BotRunResult,
    type BotCallName,
    type BotCallRequest,
} from '@agent-storm/bot/src/protocol.js';
import {
    buildExportsKey,
    defaultSettings,
    folderInfoShape,
    PaneKind,
    ThreadOrigin,
    ThreadStatus,
    type BuildServerExports,
    type FolderSessions,
    type NotifyParams,
    type PluginServerExportsKey,
} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {
    usageExportsKey,
    type UsageServerExports,
} from '@agent-storm/plugin-usage/src/usage-exports.js';
import {assert, assertWrap} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    awaitedForEach,
    createArray,
    DeferredPromise,
    HttpStatus,
    selectFrom,
    wrapPromiseInTimeout,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ArgValueType} from 'cli-vir';
import {mkdtempSync, rmSync} from 'node:fs';
import {chmod, mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {assertWrapValidShape, parseJsonWithShape} from 'object-shape-tester';
import {BotInstallAction, BotRunStatus, BotState, BotUpdateStep} from '../bots-api.js';
import {BotsNotificationName, botsNotificationTypes} from '../notification-types.js';
import {spendBreachMessages} from '../util/bot-reports.js';
import {findStartOfDayTimestamp} from '../util/bot-spend-limit.js';

/** The data folder is read when the modules load, so it's set before they're imported. */
const testDir = mkdtempSync(join(tmpdir(), 'agent-storm-bots-server-'));
process.env.AGENT_STORM_DATA_DIR = join(testDir, 'data');
process.once('exit', () => {
    rmSync(testDir, {
        recursive: true,
        force: true,
    });
});
const {runCommand, saveFolderTrust} = await import('agent-storm-util');
const {createBotId} = await import('./bot-discovery.js');
const {default: botsServer} = await import('./bots-server.js');
const {storedBotsShape} = await import('./bots-storage.js');

const aiBot = 'ai';
const otherBot = 'other';

async function commitAll(folder: string) {
    async function git(args: ReadonlyArray<string>) {
        await runCommand('git', args, {
            cwd: folder,
            timeout: {
                seconds: 10,
            },
        });
    }
    await git([
        'add',
        '--force',
        '.',
    ]);
    await git([
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--message=test',
    ]);
}

/** A trusted repo, its own `origin`, with two bots and a stand-in for the bot CLI that lists them. */
async function createBotRepo(folder: string) {
    const cliPath = join(folder, 'node_modules', '.bin', 'agent-storm-bot');
    const configPath = join(folder, '.agent-storm', 'agent-storm.config.json');
    await mkdir(dirname(cliPath), {
        recursive: true,
    });
    await mkdir(dirname(configPath));
    const repoPath = await realpath(folder);
    await writeFile(join(folder, 'package.json'), '{}');
    await writeFile(join(folder, 'version.txt'), 'first');
    await writeFile(
        configPath,
        JSON.stringify({
            bots: {
                [aiBot]: './ai.ts',
                [otherBot]: './other.ts',
            },
        }),
    );
    const list = JSON.stringify({
        bots: [
            aiBot,
            otherBot,
        ].map((name) => {
            return {
                name,
                description: '',
                models:
                    name === aiBot
                        ? [
                              'replies',
                              'worktrees',
                          ].map((modelName) => {
                              return {
                                  name: modelName,
                                  ai: {
                                      provider: BotAiProvider.Claude,
                                      model: modelName,
                                  },
                              };
                          })
                        : undefined,
            };
        }),
    });
    await writeFile(cliPath, `#!/bin/sh\necho '${list}'\n`);
    await chmod(cliPath, 0o755);
    await runCommand(
        'git',
        [
            'init',
            '--initial-branch=main',
        ],
        {
            cwd: folder,
            timeout: {
                seconds: 10,
            },
        },
    );
    await runCommand(
        'git',
        [
            'remote',
            'add',
            'origin',
            repoPath,
        ],
        {
            cwd: folder,
            timeout: {
                seconds: 10,
            },
        },
    );
    await commitAll(folder);
    await saveFolderTrust({
        folder: repoPath,
        isTrusted: true,
    });
    return repoPath;
}

/** Runs the real server on a repo with both bots installed. Only the shells and Build are fake. */
async function startTestServer(
    name: string,
    {
        buildReady = Promise.resolve(),
        usageReady = Promise.resolve(),
        storedBots,
        costUsd,
    }: PartialWithUndefined<{
        buildReady: Promise<void>;
        usageReady: Promise<void>;
        /** The `bots.json` the server starts with. */
        storedBots: unknown;
        /** What the fake Usage plugin reports for any bot's daily thread cost. */
        costUsd: number;
    }> = {},
) {
    const dir = join(testDir, name);
    const repoPath = await createBotRepo(join(dir, 'repo'));
    const dataDir = join(dir, 'plugin-data');
    const tempDir = join(dir, 'plugin-temp');
    await mkdir(dataDir);
    await mkdir(tempDir);
    if (storedBots) {
        await writeFile(join(dataDir, 'bots.json'), JSON.stringify(storedBots));
    }

    const events: string[] = [];
    const notifications: NotifyParams[] = [];
    const typedCommands: string[] = [];
    const shells: FolderSessions[PaneKind.Shell] = [];
    const threadStatuses = new Map<string, ThreadStatus>();
    const threadOwners = new Map<string, string>();
    const startedThreads: Parameters<BuildServerExports['startPluginThread']>[0][] = [];
    const buildOwner = {
        isRegistered: false,
    };

    function getFolderSessions() {
        return Promise.resolve({
            [PaneKind.Shell]: shells,
        });
    }
    const host = {
        readAgentStormCheckoutPath() {
            return undefined;
        },
        loadSettings() {
            return Promise.resolve(defaultSettings);
        },
        loadFolderSettings() {
            return Promise.resolve([]);
        },
        async readConfigFileFresh(path) {
            const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
            return parsed;
        },
        listFolders() {
            return Promise.resolve([
                {
                    ...folderInfoShape.default,
                    path: repoPath,
                    parentRepoPath: null,
                    isWorktreeRoot: false,
                },
            ]);
        },
        findRequestUser() {
            return undefined;
        },
        async runAsOwner(ownerUserId, callback) {
            return await callback();
        },
        notify(params) {
            events.push(`notified: ${params.title}`);
            notifications.push(params);
            return Promise.resolve();
        },
        getFolderSessions,
        createFolderSession({scope}) {
            shells.push({
                id: `shell-${shells.length}`,
                name: '',
                scope,
            });
            return getFolderSessions();
        },
        isPaneRunningCommand() {
            return Promise.resolve(false);
        },
        sendPaneText({text}) {
            typedCommands.push(text);
            return Promise.resolve();
        },
        killPaneSession({sessionId}) {
            events.push(`killed ${sessionId}`);
            return Promise.resolve();
        },
    } satisfies Partial<PluginServerHost> as Partial<PluginServerHost> as PluginServerHost;

    const build = {
        registerThreadOwner() {
            buildOwner.isRegistered = true;
            return () => {
                buildOwner.isRegistered = false;
            };
        },
        startPluginThread(params) {
            assert.isTrue(buildOwner.isRegistered);
            const {origin, threadId, ownerId} = params;
            const id = assertWrap.isDefined(threadId);
            startedThreads.push(params);
            threadStatuses.set(id, ThreadStatus.Running);
            threadOwners.set(id, ownerId);
            return Promise.resolve({
                id,
                status: ThreadStatus.Running,
                origin,
            });
        },
        readPluginThread(threadId) {
            const status = threadStatuses.get(threadId);
            return Promise.resolve(
                status && {
                    id: threadId,
                    status,
                    origin: ThreadOrigin.Bot,
                },
            );
        },
        interruptPluginThread(threadId) {
            threadStatuses.set(threadId, ThreadStatus.Idle);
            events.push('interrupted the AI turn');
            return Promise.resolve();
        },
        archivePluginThread(threadId) {
            threadStatuses.delete(threadId);
            events.push(`archived ${threadId}`);
            return Promise.resolve();
        },
        readOwnedPluginThread({threadId, ownerId}) {
            assert.strictEquals(threadOwners.get(threadId), ownerId);
            const status = threadStatuses.get(threadId);
            return Promise.resolve(
                status && {
                    id: threadId,
                    status,
                    origin: ThreadOrigin.User,
                    updatedAt: 5,
                    worktreeBranch: 'fix-login',
                },
            );
        },
        archiveOwnedPluginThread({threadId, ownerId}) {
            assert.strictEquals(threadOwners.get(threadId), ownerId);
            threadStatuses.delete(threadId);
            events.push(`archived ${threadId}`);
            return Promise.resolve();
        },
        renamePluginThreadOwner({pluginId, from, to}) {
            assert.isFalse(buildOwner.isRegistered);
            events.push(`renamed ${pluginId} owner ${from} to ${to}`);
            return Promise.resolve();
        },
    } satisfies Partial<BuildServerExports> as Partial<BuildServerExports> as BuildServerExports;

    const costReads: Parameters<UsageServerExports['readThreadsCost']>[0][] = [];
    const usageRequests = {
        count: 0,
        first: new DeferredPromise(),
    };
    const usage =
        costUsd == undefined
            ? undefined
            : ({
                  readThreadsCost(params) {
                      costReads.push(params);
                      return Promise.resolve({
                          costUsd,
                          hasUnpricedTokens: false,
                      });
                  },
              } satisfies Partial<UsageServerExports> as Partial<UsageServerExports> as UsageServerExports);

    const emittedViewerFiles: unknown[] = [];
    const server = await botsServer.start({
        emit(eventName, payload) {
            if (eventName === 'showViewerFile') {
                emittedViewerFiles.push(payload);
            }
        },
        dataDir,
        tempDir,
        host,
        async waitForPlugin<const Exports>(key: PluginServerExportsKey<Exports>) {
            if (key.pluginId === buildExportsKey.pluginId) {
                await buildReady;
                return build satisfies BuildServerExports as unknown as Exports;
            } else if (key.pluginId === usageExportsKey.pluginId && usage) {
                usageRequests.count++;
                usageRequests.first.resolve();
                await usageReady;
                return usage satisfies UsageServerExports as unknown as Exports;
            } else {
                return undefined;
            }
        },
        setStartupStatus() {},
    });
    await awaitedForEach(
        [
            aiBot,
            otherBot,
        ],
        async (botName) => {
            await server.calls.changeInstallation({
                folder: repoPath,
                action: BotInstallAction.Install,
                name: botName,
            });
        },
    );

    async function readRepo() {
        const {repos} = await server.calls.readState({});
        assert.isLengthExactly(repos, 1);
        return repos[0];
    }

    return {
        server,
        repoPath,
        dataDir,
        events,
        emittedViewerFiles,
        threadStatuses,
        startedThreads,
        notifications,
        typedCommands,
        costReads,
        usageRequests,
        readRepo,
        async readBot(botName: string) {
            const botId = createBotId({
                repoKey: repoPath,
                name: botName,
            });
            return assertWrap.isDefined((await readRepo()).bots.find((bot) => bot.botId === botId));
        },
        async readUpdatedVersion() {
            return await readFile(join((await readRepo()).checkout, 'version.txt'), 'utf8');
        },
        toBotId(botName: string) {
            return createBotId({
                repoKey: repoPath,
                name: botName,
            });
        },
        /** Starts a run and gives the call its command would make to Agent Storm. */
        async startRun(botName: string) {
            await server.calls.runNow({
                botId: createBotId({
                    repoKey: repoPath,
                    name: botName,
                }),
            });
            const runFilePath = assertWrap.isDefined(
                typedCommands.at(-1)?.match(/--agent-storm-run '?([^' ]+)/)?.[1],
            );
            const runFile = parseJsonWithShape(
                await readFile(runFilePath, 'utf8'),
                botRunFileShape,
            );
            return async function callAgentStorm<const Name extends BotCallName>(
                callName: Name,
                request: BotCallRequest<Name>,
            ) {
                return await fetch(`${runFile.url}/${callName}`, {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${runFile.token}`,
                    },
                    body: JSON.stringify(request),
                });
            };
        },
        /** Pushes a new version to the repo's origin, then starts an update that has to wait. */
        async startWaitingUpdate() {
            await writeFile(join(repoPath, 'version.txt'), 'second');
            await commitAll(repoPath);
            const update = server.calls.changeInstallation({
                folder: repoPath,
                action: BotInstallAction.Update,
                name: undefined,
            });
            assert.strictEquals((await readRepo()).updateStep, BotUpdateStep.WaitingForRuns);
            return {
                update,
            };
        },
    };
}

describe('Bots startup', () => {
    it('serves bots before Usage starts when no spend limits apply', async () => {
        const usageReady = new DeferredPromise();
        const test = await startTestServer('waiting-for-usage', {
            usageReady: usageReady.promise,
            costUsd: 0,
        });
        try {
            const usageRequested = test.usageRequests.first.promise.then(() => undefined);
            const repo = assertWrap.isDefined(
                await Promise.race([
                    test.readRepo(),
                    usageRequested,
                ]),
                'Bots waited for Usage before returning without spend limits.',
            );
            assert.deepEquals(
                repo.bots.map(({name}) => name),
                [
                    aiBot,
                    otherBot,
                ],
            );
            await awaitedForEach(repo.bots, async ({botId, settings}) => {
                await test.server.calls.updateBotSettings({
                    botId,
                    settings: {
                        ...settings,
                        limits: {
                            maxSpendPerDayUsd: 0,
                        },
                    },
                    env: undefined,
                });
            });

            const limitedRepo = test.readRepo();
            assert.isUndefined(
                await Promise.race([
                    limitedRepo,
                    usageRequested,
                ]),
            );
            usageReady.resolve();
            const spendBreach = spendBreachMessages.overLimit({
                costUsd: 0,
                maxSpendPerDayUsd: 0,
            });
            assert.deepEquals(
                (await limitedRepo).bots.map((bot) => bot.spendBreach),
                [
                    spendBreach,
                    spendBreach,
                ],
            );
            assert.strictEquals(test.usageRequests.count, 1);
            assert.isLengthExactly(test.costReads, 2);
        } finally {
            usageReady.resolve();
            await test.server.stop?.();
        }
    });

    it('serves installed bots while Build is still starting', async () => {
        const buildReady = new DeferredPromise();
        const starting = startTestServer('waiting-for-build', {
            buildReady: buildReady.promise,
        });
        try {
            const test = await wrapPromiseInTimeout(
                {
                    seconds: 10,
                },
                starting,
            );
            assert.deepEquals(
                (await test.readRepo()).bots.map(({name}) => name),
                [
                    aiBot,
                    otherBot,
                ],
            );

            const callAgentStorm = await test.startRun(aiBot);
            const startingAi = callAgentStorm('startAi', {
                text: 'work',
                ai: {
                    provider: BotAiProvider.Claude,
                    model: 'model',
                },
                env: {},
            });
            buildReady.resolve();
            assert.isTrue((await startingAi).ok);
        } finally {
            buildReady.resolve();
            await (await starting).server.stop?.();
        }
    });
    it("archives a lane's idle thread once a new thread key replaces it", async () => {
        const test = await startTestServer('replaced-lane-threads');
        try {
            const callAgentStorm = await test.startRun(aiBot);
            async function startLaneAi(threadKey: string) {
                const response = await callAgentStorm('startAi', {
                    text: 'scan',
                    ai: {
                        provider: BotAiProvider.Claude,
                        model: 'model',
                    },
                    env: {},
                    lane: 'scan',
                    threadKey,
                });
                return assertWrap.isString(
                    ((await response.json()) satisfies unknown as {threadId: unknown}).threadId,
                );
            }
            const idleThreadId = await startLaneAi('first');
            test.threadStatuses.set(idleThreadId, ThreadStatus.Idle);
            const busyThreadId = await startLaneAi('second');
            await startLaneAi('third');

            assert.deepEquals(
                {
                    events: test.events.filter((event) => event.startsWith('archived')),
                    isBusyThreadKept: test.threadStatuses.has(busyThreadId),
                },
                {
                    events: [
                        `archived ${idleThreadId}`,
                    ],
                    isBusyThreadKept: true,
                },
            );
        } finally {
            await test.server.stop?.();
        }
    });
    it('moves Build threads of renamed bots before owning them', async () => {
        const test = await startTestServer('owner-renames', {
            storedBots: {
                bots: [],
                threadOwnerRenames: [
                    {
                        from: 'old-bot',
                        to: 'new-bot',
                    },
                ],
            },
        });
        try {
            const callAgentStorm = await test.startRun(aiBot);
            assert.isTrue(
                (
                    await callAgentStorm('startAi', {
                        text: 'work',
                        ai: {
                            provider: BotAiProvider.Claude,
                            model: 'model',
                        },
                        env: {},
                    })
                ).ok,
            );
            assert.deepEquals(
                {
                    events: test.events.filter((event) => event.startsWith('renamed')),
                    stored: parseJsonWithShape(
                        await readFile(join(test.dataDir, 'bots.json'), 'utf8'),
                        storedBotsShape,
                    ).threadOwnerRenames,
                },
                {
                    events: [
                        'renamed bots owner old-bot to new-bot',
                    ],
                    stored: undefined,
                },
            );
        } finally {
            await test.server.stop?.();
        }
    });
    it('shows an installed repo under a sidebar copy once its own folder is gone', async () => {
        const name = 'moved-folder';
        const goneFolder = join(testDir, name, 'gone');
        await saveFolderTrust({
            folder: goneFolder,
            isTrusted: true,
        });
        const test = await startTestServer(name, {
            storedBots: {
                installations: [
                    {
                        remoteKey: join(await realpath(testDir), name, 'repo'),
                        repoPath: goneFolder,
                        installed: [],
                        dismissed: [],
                        lastAttemptAt: 1,
                        isAutoUpdateEnabled: false,
                    },
                ],
                bots: [],
            },
        });
        try {
            const repo = await test.readRepo();
            assert.deepEquals(
                {
                    repoPath: repo.repoPath,
                    bots: repo.bots.map((bot) => bot.name),
                },
                {
                    repoPath: test.repoPath,
                    bots: [
                        aiBot,
                        otherBot,
                    ],
                },
            );
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bot arguments', () => {
    it('checks changed definitions and argument values before a run', async () => {
        const test = await startTestServer('bot-arguments');
        const botId = test.toBotId(aiBot);
        try {
            const callAgentStorm = await test.startRun(aiBot);
            assert.isTrue(
                (
                    await callAgentStorm('reportDefinition', {
                        name: aiBot,
                        description: '',
                        args: [
                            {
                                name: 'target',
                                description: '',
                                isRequired: true,
                                type: ArgValueType.String,
                            },
                        ],
                    })
                ).ok,
            );
            assert.isTrue(
                (
                    await callAgentStorm('finishRun', {
                        result: BotRunResult.Succeeded,
                    })
                ).ok,
            );
            const bot = assertWrap.isDefined(
                (await test.readRepo()).bots.find((entry) => entry.botId === botId),
            );
            assert.strictEquals(bot.state, BotState.NeedsSetup);
            await assert.throws(
                async () => {
                    await test.server.calls.runNow({
                        botId,
                    });
                },
                {
                    matchMessage: "Set the bot's target in its settings first.",
                },
            );
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...bot.settings,
                    argValues: {
                        target: 'fixture',
                    },
                },
                env: undefined,
            });
            assert.strictEquals(
                (await test.readRepo()).bots.find((entry) => entry.botId === botId)?.state,
                BotState.Off,
            );
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bots missing required args', () => {
    it('notifies once each time a bot that is on starts missing args', async () => {
        const test = await startTestServer('missing-args');
        const botId = test.toBotId(aiBot);
        async function readSettings() {
            return assertWrap.isDefined(
                (await test.readRepo()).bots.find((bot) => bot.botId === botId),
            ).settings;
        }
        async function saveArgValues(argValues: Record<string, string>) {
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await readSettings()),
                    argValues,
                },
                env: undefined,
            });
        }
        try {
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await readSettings()),
                    isEnabled: true,
                },
                env: undefined,
            });
            const callAgentStorm = await test.startRun(aiBot);
            await callAgentStorm('reportDefinition', {
                name: aiBot,
                description: '',
                args: [
                    {
                        name: 'target',
                        description: '',
                        isRequired: true,
                        type: ArgValueType.String,
                    },
                ],
            });
            await callAgentStorm('finishRun', {
                result: BotRunResult.Succeeded,
            });
            await test.server.calls.updateBotSettings({
                botId,
                settings: await readSettings(),
                env: {
                    BOT_EXAMPLE: 'value',
                },
            });
            await saveArgValues({
                target: 'fixture',
            });
            await saveArgValues({});

            assert.deepEquals(
                test.notifications
                    .filter(
                        ({type}) => type === botsNotificationTypes[BotsNotificationName.NeedsSetup],
                    )
                    .map(({title, body}) => {
                        return {
                            title,
                            body,
                        };
                    }),
                createArray(2, () => {
                    return {
                        title: "The ai bot can't run",
                        body: 'Set its target in its settings.',
                    };
                }),
            );
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bot environment variables', () => {
    it('reads each saved change and clear after the environment was already read', async () => {
        const test = await startTestServer('bot-environment');
        try {
            const botId = test.toBotId(aiBot);
            const bot = assertWrap.isDefined(
                (await test.readRepo()).bots.find((entry) => entry.botId === botId),
            );
            const environments = await awaitedBlockingMap(
                [
                    'initial',
                    'changed',
                    '',
                ],
                async (value) => {
                    await test.server.calls.updateBotSettings({
                        botId,
                        settings: bot.settings,
                        env: value
                            ? {
                                  BOT_EXAMPLE: value,
                              }
                            : {},
                    });
                    return (await test.readRepo()).bots.find((entry) => entry.botId === botId)?.env;
                },
            );
            assert.deepEquals(environments, [
                {
                    BOT_EXAMPLE: 'initial',
                },
                {
                    BOT_EXAMPLE: 'changed',
                },
                {},
            ]);
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bot installations', () => {
    it('moves bots between the installed and pending lists after a state read', async () => {
        const test = await startTestServer('installation-lists');
        try {
            assert.isLengthExactly((await test.readRepo()).bots, 2);
            const lists = await awaitedBlockingMap(
                [
                    {
                        action: BotInstallAction.Uninstall,
                        name: aiBot,
                    },
                    {
                        action: BotInstallAction.Uninstall,
                        name: otherBot,
                    },
                    {
                        action: BotInstallAction.Install,
                        name: aiBot,
                    },
                ],
                async ({action, name}) => {
                    await test.server.calls.changeInstallation({
                        folder: test.repoPath,
                        action,
                        name,
                    });
                    const {bots, pendingBots} = await test.readRepo();
                    return {
                        installed: bots.map((bot) => bot.name),
                        pending: pendingBots.map((bot) => bot.name),
                    };
                },
            );
            assert.deepEquals(lists, [
                {
                    installed: [otherBot],
                    pending: [aiBot],
                },
                {
                    installed: [],
                    pending: [
                        aiBot,
                        otherBot,
                    ],
                },
                {
                    installed: [aiBot],
                    pending: [otherBot],
                },
            ]);
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('active bot runs', () => {
    it('keeps each bot waiting until its last question is answered or its run ends', async () => {
        const test = await startTestServer('pending-questions');

        async function readWaitingBots() {
            return (await test.readRepo()).bots
                .filter(({state}) => state === BotState.Waiting)
                .map(({name}) => name)
                .toSorted();
        }

        try {
            const firstRun = await test.startRun(aiBot);
            const otherRun = await test.startRun(otherBot);
            const question = {
                question: 'Continue the run?',
                options: ['Continue'],
                isFreeTextAllowed: false,
            };
            const finished = {
                result: BotRunResult.Succeeded,
            };
            assert.isEmpty(await readWaitingBots());
            assert.isTrue((await firstRun('askQuestion', question)).ok);
            assert.deepEquals(await readWaitingBots(), [aiBot]);
            const {questions} = await test.server.calls.readState({});
            const firstQuestion = assertWrap.isDefined(questions[0]);

            assert.isTrue((await firstRun('askQuestion', question)).ok);
            assert.isTrue((await otherRun('askQuestion', question)).ok);
            assert.deepEquals(await readWaitingBots(), [
                aiBot,
                otherBot,
            ]);

            await test.server.calls.answerQuestion({
                questionId: firstQuestion.questionId,
                answer: 'Continue',
            });
            assert.deepEquals(await readWaitingBots(), [
                aiBot,
                otherBot,
            ]);

            assert.isTrue((await firstRun('finishRun', finished)).ok);
            assert.deepEquals(await readWaitingBots(), [otherBot]);
            assert.isTrue((await otherRun('finishRun', finished)).ok);
            assert.isEmpty(await readWaitingBots());
        } finally {
            await test.server.stop?.();
        }
    });

    it('tracks simultaneous runs and restarts each bot independently', async () => {
        const test = await startTestServer('active-runs');

        async function readRunningBots() {
            return (await test.readRepo()).bots
                .filter(({state}) => state === BotState.Running)
                .map(({name}) => name)
                .toSorted();
        }

        try {
            const callFirstRun = await test.startRun(aiBot);
            await test.startRun(otherBot);
            await assert.throws(
                async () => {
                    await test.server.calls.runNow({
                        botId: test.toBotId(aiBot),
                    });
                },
                {
                    matchMessage: 'The bot is already running.',
                },
            );
            assert.deepEquals(await readRunningBots(), [
                aiBot,
                otherBot,
            ]);

            const finishedRun = await callFirstRun('finishRun', {
                result: BotRunResult.Succeeded,
            });
            assert.isTrue(finishedRun.ok);
            assert.deepEquals(await readRunningBots(), [
                otherBot,
            ]);

            await test.startRun(aiBot);
            const lateCall = await callFirstRun('finishRun', {
                result: BotRunResult.Failed,
            });
            assert.strictEquals(lateCall.status, HttpStatus.Unauthorized);
            assert.deepEquals(await readRunningBots(), [
                aiBot,
                otherBot,
            ]);
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bot updates', () => {
    it('waits for running bots without starting others', async () => {
        const test = await startTestServer('waits');
        try {
            const callAgentStorm = await test.startRun(aiBot);
            const {update} = await test.startWaitingUpdate();
            await assert.throws(
                async () => {
                    await test.server.calls.runNow({
                        botId: test.toBotId(otherBot),
                    });
                },
                {
                    matchMessage: 'The bot checkout is changing.',
                },
            );
            assert.strictEquals(await test.readUpdatedVersion(), 'first');

            await callAgentStorm('finishRun', {
                result: BotRunResult.Succeeded,
            });
            await update;
            assert.strictEquals(await test.readUpdatedVersion(), 'second');
            assert.isUndefined((await test.readRepo()).updateStep);
            assert.isLengthExactly(test.typedCommands, 1);
            await test.startRun(otherBot);
        } finally {
            await test.server.stop?.();
        }
    });

    it('stops running bots to update right away', async () => {
        const test = await startTestServer('stops');
        try {
            const callAgentStorm = await test.startRun(aiBot);
            const {ok} = await callAgentStorm('startAi', {
                text: 'work',
                ai: {
                    provider: BotAiProvider.Claude,
                    model: 'model',
                },
                env: {},
            });
            assert.isTrue(ok);
            const {update} = await test.startWaitingUpdate();
            await test.server.calls.stopRunsForUpdate({
                folder: test.repoPath,
            });
            await update;

            assert.strictEquals(await test.readUpdatedVersion(), 'second');
            assert.deepEquals(test.events, [
                'killed shell-0',
                'interrupted the AI turn',
            ]);
            const {runs} = await test.server.calls.readRuns({
                botId: test.toBotId(aiBot),
            });
            assert.deepEquals(
                runs.map((run) => run.status),
                [
                    BotRunStatus.Stopped,
                ],
            );
            const lateCall = await callAgentStorm('finishRun', {
                result: BotRunResult.Failed,
            });
            assert.strictEquals(lateCall.status, HttpStatus.Unauthorized);
        } finally {
            await test.server.stop?.();
        }
    });

    it('leaves runs alone when no update waits', async () => {
        const test = await startTestServer('idle');
        try {
            const callAgentStorm = await test.startRun(aiBot);
            await test.server.calls.stopRunsForUpdate({
                folder: test.repoPath,
            });
            assert.isEmpty(test.events);
            assert.isTrue((await callAgentStorm('heartbeat', {})).ok);
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('failing bots', () => {
    it('turns a bot off after too many failed runs in a row', async () => {
        const test = await startTestServer('failing');
        const botId = test.toBotId(aiBot);
        async function readBot() {
            return assertWrap.isDefined(
                (await test.readRepo()).bots.find((bot) => bot.botId === botId),
            );
        }
        async function turnOn() {
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await readBot()).settings,
                    isEnabled: true,
                },
                env: undefined,
            });
        }
        /** Gives whether the bot is still on after the run. */
        async function finishRun(result: BotRunResult) {
            const callAgentStorm = await test.startRun(aiBot);
            await callAgentStorm('finishRun', {
                result,
                error: 'It broke.',
            });
            return (await readBot()).settings.isEnabled;
        }
        try {
            await turnOn();
            assert.deepEquals(
                await awaitedBlockingMap(
                    [
                        BotRunResult.Failed,
                        BotRunResult.Succeeded,
                        ...createArray(5, () => BotRunResult.Failed),
                    ],
                    finishRun,
                ),
                [
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    false,
                ],
            );
            assert.strictEquals(test.events.at(-1), 'notified: The ai bot was turned off');
            assert.deepEquals((await readBot()).lastRun?.reports, [
                'Turned the bot off after 5 failed runs in a row.',
            ]);

            await turnOn();
            assert.isTrue(await finishRun(BotRunResult.Failed));
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('spend limit bypass', () => {
    it('reports daily spend since local midnight and allows AI runs while bypassed until expiry', async () => {
        const test = await startTestServer('spend-bypass', {
            costUsd: 513.46,
        });
        const botId = test.toBotId(aiBot);
        try {
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await test.readBot(aiBot)).settings,
                    limits: {
                        maxSpendPerDayUsd: 500,
                        maxAiRunDuration: undefined,
                    },
                },
                env: undefined,
            });
            const startOfDayBefore = findStartOfDayTimestamp();
            const spendBreach = (await test.readBot(aiBot)).spendBreach;
            const startOfDayAfter = findStartOfDayTimestamp();
            assert.strictEquals(
                spendBreach,
                spendBreachMessages.overLimit({
                    costUsd: 513.46,
                    maxSpendPerDayUsd: 500,
                }),
            );
            const lastSince = assertWrap.isDefined(test.costReads.at(-1)).since;
            assert.isTrue(lastSince === startOfDayBefore || lastSince === startOfDayAfter);

            const callAgentStorm = await test.startRun(aiBot);
            const blockedResponse = await callAgentStorm('startAi', {
                ai: {
                    provider: BotAiProvider.Claude,
                    model: '',
                },
                text: 'First try',
                env: {},
            });
            assert.isUndefined(
                assertWrapValidShape(await blockedResponse.json(), botCalls.startAi.responseShape)
                    .threadId,
            );

            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await test.readBot(aiBot)).settings,
                    spendLimitBypassUntil: Date.now() + 60_000,
                },
                env: undefined,
            });
            const bypassedResponse = await callAgentStorm('startAi', {
                ai: {
                    provider: BotAiProvider.Claude,
                    model: '',
                },
                text: 'Bypassed try',
                env: {},
            });
            const aiThreadId = assertWrap.isDefined(
                assertWrapValidShape(await bypassedResponse.json(), botCalls.startAi.responseShape)
                    .threadId,
            );

            await test.readBot(aiBot);
            assert.deepEquals(test.costReads.at(-1)?.threadIds, [aiThreadId]);
            const threadResponse = await callAgentStorm('startThread', {
                ai: {
                    provider: BotAiProvider.Claude,
                    model: '',
                },
                text: 'Start another thread while bypassed.',
                isInWorktree: false,
            });
            const startedThreadId = assertWrap.isDefined(
                assertWrapValidShape(
                    await threadResponse.json(),
                    botCalls.startThread.responseShape,
                ).threadId,
            );
            await test.readBot(aiBot);
            assert.deepEquals(test.costReads.at(-1)?.threadIds, [
                aiThreadId,
                startedThreadId,
            ]);

            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await test.readBot(aiBot)).settings,
                    spendLimitBypassUntil: Date.now() - 1,
                },
                env: undefined,
            });
            const expiredResponse = await callAgentStorm('startAi', {
                ai: {
                    provider: BotAiProvider.Claude,
                    model: '',
                },
                text: 'Expired bypass try',
                env: {},
            });
            assert.isUndefined(
                assertWrapValidShape(await expiredResponse.json(), botCalls.startAi.responseShape)
                    .threadId,
            );
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bot threads', () => {
    it('reads and archives only the threads the bot started', async () => {
        const test = await startTestServer('owned-threads');
        async function startThread(callAgentStorm: Awaited<ReturnType<typeof test.startRun>>) {
            const response = await callAgentStorm('startThread', {
                text: 'Fix the login page.',
                ai: {
                    provider: BotAiProvider.Claude,
                    model: '',
                },
                isInWorktree: false,
            });
            return assertWrap.isDefined(
                assertWrapValidShape(await response.json(), botCalls.startThread.responseShape)
                    .threadId,
            );
        }
        try {
            const callAiBot = await test.startRun(aiBot);
            const ownThreadId = await startThread(callAiBot);
            const otherThreadId = await startThread(await test.startRun(otherBot));

            const ownThread = await callAiBot('readThread', {
                threadId: ownThreadId,
            });
            assert.deepEquals(await ownThread.json(), {
                thread: {
                    latestActivityAt: 5,
                    isTurnGoing: true,
                    hasOwnWorktree: true,
                },
            });
            assert.deepEquals(
                [
                    await callAiBot('readThread', {
                        threadId: otherThreadId,
                    }),
                    await callAiBot('archiveThread', {
                        threadId: otherThreadId,
                    }),
                ].map(({ok}) => ok),
                [
                    false,
                    false,
                ],
            );

            assert.isTrue(
                (
                    await callAiBot('archiveThread', {
                        threadId: ownThreadId,
                    })
                ).ok,
            );
            assert.deepEquals(test.events, [
                `archived ${ownThreadId}`,
            ]);

            assert.isTrue(
                (
                    await callAiBot('showFile', {
                        path: '/tmp/reports/2026-12-30.md',
                        closePaths: [
                            '/tmp/reports/2026-12-29.md',
                        ],
                    })
                ).ok,
            );
            assert.deepEquals(test.emittedViewerFiles, [
                {
                    botId: test.toBotId(aiBot),
                    repoPath: test.repoPath,
                    path: '/tmp/reports/2026-12-30.md',
                    closePaths: [
                        '/tmp/reports/2026-12-29.md',
                    ],
                },
            ]);
        } finally {
            await test.server.stop?.();
        }
    });
});

describe('bot models', () => {
    it("moves saved settings into the first model and starts each thread on its model's settings", async () => {
        const test = await startTestServer('bot-models');
        const botId = test.toBotId(aiBot);
        const repliesAi = {
            provider: BotAiProvider.Claude,
            model: 'saved-model',
        };
        try {
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...(await test.readBot(aiBot)).settings,
                    ai: repliesAi,
                    authMethodId: 'replies-auth',
                },
                env: undefined,
            });
            await test.server.calls.refresh({});
            const migrated = (await test.readBot(aiBot)).settings;
            assert.deepEquals(
                selectFrom(migrated, {
                    ai: true,
                    authMethodId: true,
                    models: true,
                }),
                {
                    models: {
                        replies: {
                            ai: repliesAi,
                            authMethodId: 'replies-auth',
                        },
                    },
                },
            );
            await test.server.calls.updateBotSettings({
                botId,
                settings: {
                    ...migrated,
                    models: {
                        ...migrated.models,
                        worktrees: {
                            authMethodId: 'worktrees-auth',
                        },
                    },
                },
                env: undefined,
            });

            const callAgentStorm = await test.startRun(aiBot);
            const runFilePath = assertWrap.isDefined(
                test.typedCommands.at(-1)?.match(/--agent-storm-run '?([^' ]+)/)?.[1],
            );
            assert.deepEquals(
                selectFrom(
                    parseJsonWithShape(await readFile(runFilePath, 'utf8'), botRunFileShape),
                    {
                        ai: true,
                        models: true,
                    },
                ),
                {
                    ai: repliesAi,
                    models: {
                        replies: repliesAi,
                    },
                },
            );
            await awaitedForEach(
                [
                    'worktrees',
                    undefined,
                ],
                async (modelName) => {
                    await callAgentStorm('startThread', {
                        text: 'Fix the login page.',
                        ai: repliesAi,
                        modelName,
                        isInWorktree: false,
                    });
                },
            );
            assert.deepEquals(
                test.startedThreads.map(({authMethodId}) => authMethodId),
                [
                    'worktrees-auth',
                    'replies-auth',
                ],
            );
        } finally {
            await test.server.stop?.();
        }
    });
    it('starts a new lane thread when the model has another login', async () => {
        const test = await startTestServer('bot-model-lane-logins');
        try {
            await test.server.calls.updateBotSettings({
                botId: test.toBotId(aiBot),
                settings: {
                    ...(await test.readBot(aiBot)).settings,
                    models: {
                        replies: {
                            authMethodId: 'replies-auth',
                        },
                        worktrees: {
                            authMethodId: 'worktrees-auth',
                        },
                    },
                },
                env: undefined,
            });
            const callAgentStorm = await test.startRun(aiBot);
            const threadIds = await awaitedBlockingMap(
                [
                    'replies',
                    'worktrees',
                ],
                async (modelName) => {
                    const response = await callAgentStorm('startAi', {
                        text: 'scan',
                        ai: {
                            provider: BotAiProvider.Claude,
                            model: 'model',
                        },
                        env: {},
                        lane: 'scan',
                        modelName,
                    });
                    const threadId = assertWrap.isString(
                        assertWrapValidShape(await response.json(), botCalls.startAi.responseShape)
                            .threadId,
                    );
                    test.threadStatuses.set(threadId, ThreadStatus.Idle);
                    return threadId;
                },
            );

            assert.deepEquals(
                {
                    threadCount: new Set(threadIds).size,
                    authMethodIds: test.startedThreads.map(({authMethodId}) => authMethodId),
                },
                {
                    threadCount: 2,
                    authMethodIds: [
                        'replies-auth',
                        'worktrees-auth',
                    ],
                },
            );
        } finally {
            await test.server.stop?.();
        }
    });
    it('notifies only once when an interrupted bot asks the same unanswered question again', async () => {
        const test = await startTestServer('deduplicate-question-notifications');
        try {
            const questionText = 'AWS SSO session has expired. Sign in, then answer here.';
            function questionNotifications() {
                return test.notifications.filter((notification) => {
                    return (
                        notification.type.id ===
                        botsNotificationTypes[BotsNotificationName.Question].id
                    );
                });
            }
            async function ask(
                callAgentStorm: Awaited<ReturnType<typeof test.startRun>>,
                question: string,
            ) {
                const response = await callAgentStorm('askQuestion', {
                    question,
                    options: [
                        'Signed in',
                    ],
                    isFreeTextAllowed: false,
                });
                return assertWrapValidShape(
                    await response.json(),
                    botCalls.askQuestion.responseShape,
                ).questionId;
            }

            const firstRun = await test.startRun(aiBot);
            await ask(firstRun, questionText);
            assert.strictEquals(questionNotifications().length, 1);
            assert.deepEquals(
                parseJsonWithShape(
                    await readFile(join(test.dataDir, 'bots.json'), 'utf8'),
                    storedBotsShape,
                ).notifiedQuestions,
                [
                    {
                        botId: test.toBotId(aiBot),
                        question: questionText,
                    },
                ],
            );

            /**
             * Ending the run without an answer (as on an interruption or failure) drops the pending
             * question.
             */
            await firstRun('finishRun', {
                result: BotRunResult.Failed,
            });
            const secondRun = await test.startRun(aiBot);
            const secondQuestionId = await ask(secondRun, questionText);
            assert.strictEquals(questionNotifications().length, 1);
            assert.strictEquals((await test.server.calls.readState({})).questions.length, 1);

            /** Answering clears the suppression so a later ask notifies again. */
            await test.server.calls.answerQuestion({
                questionId: secondQuestionId,
                answer: 'Signed in',
            });
            await secondRun('finishRun', {
                result: BotRunResult.NothingToDo,
            });
            const thirdRun = await test.startRun(aiBot);
            await ask(thirdRun, questionText);
            assert.strictEquals(questionNotifications().length, 2);

            /** A different question from the same bot notifies right away. */
            await thirdRun('finishRun', {
                result: BotRunResult.Failed,
            });
            const fourthRun = await test.startRun(aiBot);
            await ask(fourthRun, 'Different question');
            assert.strictEquals(questionNotifications().length, 3);

            /** A clean run clears the suppression so asking the same question later notifies again. */
            await fourthRun('finishRun', {
                result: BotRunResult.Succeeded,
            });
            const fifthRun = await test.startRun(aiBot);
            await ask(fifthRun, 'Different question');
            assert.strictEquals(questionNotifications().length, 4);
        } finally {
            await test.server.stop?.();
        }
    });
});
