import {createFolderMemoryStorage, type MemoryStorage} from '@agent-storm/bot-memory';
import {assert, assertWrap} from '@augment-vir/assert';
import {awaitedBlockingMap, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {existsSync} from 'node:fs';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type BotHost} from './agent-storm-client.js';
import {BotAiProvider} from './bot-ai.js';
import {type AnyBotDefinition} from './bot-definition.js';
import {BotAiRunStatus, BotRunResult, type EndedBotAiRunStatus} from './protocol.js';
import {defaultBotLane, memoryCleanupLane, runBotOnce} from './run-bot.js';

function createStubHost() {
    const calls: string[] = [];
    const host: BotHost = {
        isInAgentStorm: false,
        askQuestion() {
            return Promise.resolve(undefined);
        },
        startThread({prompt, ai, modelName, env}) {
            calls.push(`thread ${modelName} ${ai.model} ${JSON.stringify(env)}: ${prompt}`);
            return Promise.resolve({
                threadId: undefined,
            });
        },
        sendToThread({threadId, text, ai, env}) {
            calls.push(`send ${threadId} ${ai.model} ${JSON.stringify(env)}: ${text}`);
            return Promise.resolve();
        },
        readThread({threadId}) {
            calls.push(`read ${threadId}`);
            return Promise.resolve({
                latestActivityAt: 5,
                isTurnGoing: false,
                hasOwnWorktree: true,
            });
        },
        archiveThread({threadId}) {
            calls.push(`archive ${threadId}`);
            return Promise.resolve();
        },
        createWorktree() {
            return Promise.resolve({
                worktreePath: '',
            });
        },
        notify() {
            return Promise.resolve();
        },
        showFile({path}) {
            calls.push(`showFile ${path}`);
            return Promise.resolve();
        },
        readLastUserInputAt() {
            return Promise.resolve(undefined);
        },
        report(line) {
            calls.push(`report: ${line}`);
            return Promise.resolve();
        },
        runAi({execute, ai, modelName}) {
            calls.push(`ai ${modelName} ${ai.model}: ${execute.prompt}`);
            return Promise.resolve(BotAiRunStatus.Finished);
        },
        finishRun({result}) {
            calls.push(`finish: ${result}`);
            return Promise.resolve();
        },
        close() {},
    };
    return {
        host,
        calls,
    };
}

/** Calls a memory tool the way the model's CLI would, through the run's memory connection file. */
async function callMemoryTool(execute: Parameters<BotHost['runAi']>[0]['execute']) {
    const connectionPath = assertWrap.isDefined(
        Object.values(execute.mcpServers?.['agent-storm-memory']?.env || {})[0],
    );
    const connection = JSON.parse(await readFile(connectionPath, 'utf8'));
    await fetch(connection.url, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${connection.token}`,
        },
        body: JSON.stringify({
            name: 'save_memory',
            input: {
                title: 'Test note',
                body: 'A note the bot saved.',
            },
        }),
    });
}

const baseBot: AnyBotDefinition = {
    description: 'Test bot.',
    interval: {
        minutes: 1,
    },
    models: {
        main: {
            ai: {
                provider: BotAiProvider.Claude,
                model: 'base-model',
            },
        },
        worktrees: {
            ai: {
                provider: BotAiProvider.Claude,
                model: 'worktree-model',
            },
        },
    },
    execute: {
        prompt: 'static',
    },
};

describe(runBotOnce.name, () => {
    it('runs setup again after each AI run, up to the follow-up limit', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'loop',
            bot: {
                ...baseBot,
                async execute({run}) {
                    await run.report(`pass ${run.pass} after ${run.aiStatus}`);
                    return {
                        prompt: `prompt ${run.pass}`,
                    };
                },
            },
            args: {},
            host,
            modelOverrides: {
                main: {
                    model: 'override-model',
                },
            },
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Succeeded,
                calls: [
                    'report: pass 0 after undefined',
                    'ai main override-model: prompt 0',
                    `report: pass 1 after ${BotAiRunStatus.Finished}`,
                    'ai main override-model: prompt 1',
                    `report: pass 2 after ${BotAiRunStatus.Finished}`,
                    'ai main override-model: prompt 2',
                    `report: pass 3 after ${BotAiRunStatus.Finished}`,
                    `finish: ${BotRunResult.Succeeded}`,
                ],
            },
        );
    });
    it('runs lanes at the same time and calls setup again as each one ends', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'lanes',
            bot: {
                ...baseBot,
                async execute({run}) {
                    await run.report(
                        `pass ${run.pass} after ${run.aiLane} busy ${run.busyLanes.join(',')}`,
                    );
                    return run.pass
                        ? undefined
                        : [
                              {
                                  prompt: 'slow',
                                  lane: 'slow',
                              },
                              {
                                  prompt: 'fast',
                                  lane: 'fast',
                              },
                              {
                                  prompt: 'fast again',
                                  lane: 'fast',
                              },
                          ];
                },
            },
            args: {},
            host: {
                ...host,
                async runAi({execute}) {
                    calls.push(`start ${execute.prompt}`);
                    await wait({
                        milliseconds: execute.lane === 'slow' ? 60 : 10,
                    });
                    calls.push(`end ${execute.prompt}`);
                    return BotAiRunStatus.Finished;
                },
            },
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Succeeded,
                calls: [
                    'report: pass 0 after undefined busy ',
                    'start slow',
                    'start fast',
                    'end fast',
                    'report: pass 1 after fast busy slow',
                    'end slow',
                    'report: pass 2 after slow busy ',
                    `finish: ${BotRunResult.Succeeded}`,
                ],
            },
        );
    });
    it('calls setup again each interval while an AI run outlasts it', async () => {
        const {host, calls} = createStubHost();
        await runBotOnce({
            botName: 'long',
            bot: {
                ...baseBot,
                async execute({run}) {
                    await run.report(
                        `pass ${run.pass} after ${run.aiStatus} busy ${run.busyLanes.join(',')}`,
                    );
                    return run.pass
                        ? undefined
                        : {
                              prompt: 'long',
                          };
                },
            },
            args: {},
            host: {
                ...host,
                async runAi() {
                    await wait({
                        milliseconds: 100,
                    });
                    return BotAiRunStatus.Finished;
                },
            },
            interval: {
                milliseconds: 70,
            },
        });
        assert.deepEquals(calls, [
            'report: pass 0 after undefined busy ',
            'report: pass 1 after undefined busy default',
            `report: pass 2 after ${BotAiRunStatus.Finished} busy `,
            `finish: ${BotRunResult.Succeeded}`,
        ]);
    });
    it('keeps running passes after a setup throws while an AI run is going', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'flaky',
            bot: {
                ...baseBot,
                async execute({run}) {
                    if (run.pass === 1) {
                        throw new Error('nope');
                    }
                    await run.report(`pass ${run.pass} after ${run.aiStatus}`);
                    return run.pass
                        ? undefined
                        : {
                              prompt: 'long',
                          };
                },
            },
            args: {},
            host: {
                ...host,
                async runAi() {
                    await wait({
                        milliseconds: 100,
                    });
                    return BotAiRunStatus.Finished;
                },
                finishRun({result, error}) {
                    calls.push(`finish: ${result} ${error}`);
                    return Promise.resolve();
                },
            },
            interval: {
                milliseconds: 70,
            },
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Failed,
                calls: [
                    'report: pass 0 after undefined',
                    `report: pass 2 after ${BotAiRunStatus.Finished}`,
                    `finish: ${BotRunResult.Failed} nope`,
                ],
            },
        );
    });
    it('records a run with no reports and no AI as nothing to do', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'idle',
            bot: {
                ...baseBot,
                execute() {
                    return undefined;
                },
            },
            args: {},
            host,
        });
        assert.deepEquals(calls, [
            `finish: ${BotRunResult.NothingToDo}`,
        ]);
        assert.strictEquals(result, BotRunResult.NothingToDo);
    });
    it('starts threads on the resolved model and env, counting them as something done', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'starter',
            bot: {
                ...baseBot,
                env: {
                    shared: 'bot',
                    botOnly: 'bot',
                },
                async execute({agentStorm}) {
                    await agentStorm.startThread({
                        prompt: 'Pick this up.',
                        env: {
                            shared: 'thread',
                        },
                    });
                    await agentStorm.startThread({
                        prompt: 'Fix it.',
                        modelName: 'worktrees',
                    });
                    return undefined;
                },
            },
            args: {},
            host,
            modelOverrides: {
                main: {
                    model: 'override-model',
                },
            },
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Succeeded,
                calls: [
                    'thread main override-model {"shared":"thread","botOnly":"bot"}: Pick this up.',
                    'thread worktrees worktree-model {"shared":"bot","botOnly":"bot"}: Fix it.',
                    `finish: ${BotRunResult.Succeeded}`,
                ],
            },
        );
    });
    it('sends to threads on the resolved model and env, counting them as something done', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'sender',
            bot: {
                ...baseBot,
                env: {
                    botOnly: 'bot',
                },
                async execute({agentStorm}) {
                    await agentStorm.sendToThread({
                        threadId: 'thread-1',
                        text: 'One more thing.',
                    });
                    await agentStorm.sendToThread({
                        threadId: 'thread-2',
                        text: 'On the worktree model.',
                        modelName: 'worktrees',
                    });
                    return undefined;
                },
            },
            args: {},
            host,
            modelOverrides: {
                main: {
                    model: 'override-model',
                },
            },
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Succeeded,
                calls: [
                    'send thread-1 override-model {"botOnly":"bot"}: One more thing.',
                    'send thread-2 worktree-model {"botOnly":"bot"}: On the worktree model.',
                    `finish: ${BotRunResult.Succeeded}`,
                ],
            },
        );
    });
    it('fails a run that names a model the bot lacks', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'typo',
            bot: {
                ...baseBot,
                execute: {
                    prompt: 'static',
                    modelName: 'missing',
                },
            },
            args: {},
            host,
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Failed,
                calls: [
                    "report: The AI run couldn't start: Bot 'typo' has no model named 'missing'.",
                    'report: The AI run failed.',
                    `finish: ${BotRunResult.Failed}`,
                ],
            },
        );
    });
    it('reads threads without counting it as something done, and archives them', async () => {
        const {host, calls} = createStubHost();
        const threads: unknown[] = [];
        const readOnlyResult = await runBotOnce({
            botName: 'reader',
            bot: {
                ...baseBot,
                async execute({agentStorm}) {
                    threads.push(
                        await agentStorm.readThread({
                            threadId: 'thread-1',
                        }),
                    );
                    return undefined;
                },
            },
            args: {},
            host,
        });
        const archiveResult = await runBotOnce({
            botName: 'archiver',
            bot: {
                ...baseBot,
                async execute({agentStorm}) {
                    await agentStorm.archiveThread({
                        threadId: 'thread-1',
                    });
                    return undefined;
                },
            },
            args: {},
            host,
        });
        assert.deepEquals(
            {
                readOnlyResult,
                archiveResult,
                threads,
                calls,
            },
            {
                readOnlyResult: BotRunResult.NothingToDo,
                archiveResult: BotRunResult.Succeeded,
                threads: [
                    {
                        latestActivityAt: 5,
                        isTurnGoing: false,
                        hasOwnWorktree: true,
                    },
                ],
                calls: [
                    'read thread-1',
                    `finish: ${BotRunResult.NothingToDo}`,
                    'archive thread-1',
                    `finish: ${BotRunResult.Succeeded}`,
                ],
            },
        );
    });
    it('finishes as failed when an AI run fails', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'failing',
            bot: baseBot,
            args: {},
            host: {
                ...host,
                runAi({execute}) {
                    calls.push(`failed ai: ${execute.prompt}`);
                    return Promise.resolve(BotAiRunStatus.Failed);
                },
            },
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Failed,
                calls: [
                    'failed ai: static',
                    'report: The AI run failed.',
                    `finish: ${BotRunResult.Failed}`,
                ],
            },
        );
    });
    it('reports a thrown setup as a failed run', async () => {
        const {host, calls} = createStubHost();
        const result = await runBotOnce({
            botName: 'broken',
            bot: {
                ...baseBot,
                execute() {
                    throw new Error('nope');
                },
            },
            args: {},
            host,
        });
        assert.deepEquals(
            {
                result,
                calls,
            },
            {
                result: BotRunResult.Failed,
                calls: [
                    `finish: ${BotRunResult.Failed}`,
                ],
            },
        );
    });
    it('gives AI runs memory tools, starting memory only once a run uses AI', async () => {
        const tempDirPath = await mkdtemp(join(tmpdir(), 'run-bot-memory-test-'));
        try {
            const memoryPath = join(tempDirPath, 'memory');
            const {host, calls} = createStubHost();
            const runs: {
                mcpServerNames: string[];
                allowedTools: ReadonlyArray<string> | undefined;
                connectionPath: string | undefined;
            }[] = [];
            const memoryHost: typeof host = {
                ...host,
                runAi({execute}) {
                    const memoryServer = execute.mcpServers?.['agent-storm-memory'];
                    const connectionPath = Object.values(memoryServer?.env || {})[0];
                    runs.push({
                        mcpServerNames: Object.keys(execute.mcpServers || {}),
                        allowedTools: execute.allowedTools,
                        connectionPath,
                    });
                    assert.isTrue(!!connectionPath && existsSync(connectionPath));
                    return Promise.resolve(BotAiRunStatus.Finished);
                },
            };
            const memoryBot: AnyBotDefinition = {
                ...baseBot,
                enableMemory: true,
                execute({run}) {
                    return run.pass
                        ? undefined
                        : {
                              prompt: 'remember',
                              mcpServers: {
                                  other: {
                                      command: 'other',
                                      args: [],
                                  },
                              },
                          };
                },
            };

            const idleResult = await runBotOnce({
                botName: 'memory-test-bot',
                memoryStorage: createFolderMemoryStorage(memoryPath),
                bot: {
                    ...memoryBot,
                    execute() {
                        return undefined;
                    },
                },
                args: {},
                host: memoryHost,
            });
            assert.isFalse(existsSync(memoryPath));

            await runBotOnce({
                botName: 'memory-test-bot',
                memoryStorage: createFolderMemoryStorage(memoryPath),
                bot: memoryBot,
                args: {},
                host: memoryHost,
            });
            await runBotOnce({
                botName: 'memory-test-bot',
                memoryStorage: createFolderMemoryStorage(memoryPath),
                bot: {
                    ...memoryBot,
                    execute({run}) {
                        return run.pass
                            ? undefined
                            : {
                                  prompt: 'remember',
                                  allowedTools: [
                                      'Read',
                                  ],
                              };
                    },
                },
                args: {},
                host: {
                    ...memoryHost,
                    isInAgentStorm: true,
                },
            });
            await runBotOnce({
                botName: 'memory-test-bot',
                memoryStorage: createFolderMemoryStorage(memoryPath),
                bot: memoryBot,
                args: {},
                host: {
                    ...memoryHost,
                    isInAgentStorm: true,
                },
            });

            assert.deepEquals(
                {
                    idleResult,
                    runs: runs.map((run) => {
                        return {
                            mcpServerNames: run.mcpServerNames,
                            allowedTools: run.allowedTools,
                            isConnectionRemoved: !existsSync(run.connectionPath || ''),
                        };
                    }),
                    memoryFiles: await readdir(memoryPath),
                    calls,
                },
                {
                    idleResult: BotRunResult.NothingToDo,
                    runs: [
                        {
                            mcpServerNames: [
                                'other',
                                'agent-storm-memory',
                            ],
                            allowedTools: [
                                'mcp__agent-storm-memory',
                            ],
                            isConnectionRemoved: true,
                        },
                        {
                            mcpServerNames: [
                                'agent-storm-memory',
                            ],
                            allowedTools: [
                                'Read',
                                'mcp__agent-storm-memory',
                            ],
                            isConnectionRemoved: true,
                        },
                        {
                            mcpServerNames: [
                                'other',
                                'agent-storm-memory',
                            ],
                            allowedTools: undefined,
                            isConnectionRemoved: true,
                        },
                    ],
                    memoryFiles: [
                        'memory-index.sqlite',
                    ],
                    calls: [
                        `finish: ${BotRunResult.NothingToDo}`,
                        `finish: ${BotRunResult.Succeeded}`,
                        `finish: ${BotRunResult.Succeeded}`,
                        `finish: ${BotRunResult.Succeeded}`,
                    ],
                },
            );
        } finally {
            await rm(tempDirPath, {
                recursive: true,
                force: true,
            });
        }
    });
    it('cleans up memory only after a run whose AI called a memory tool', async () => {
        const tempDirPath = await mkdtemp(join(tmpdir(), 'run-bot-memory-cleanup-test-'));
        try {
            const {host, calls} = createStubHost();
            const toolCallers = [
                false,
                true,
            ];
            const cleanupHost: BotHost = {
                ...host,
                async runAi({execute}) {
                    calls.push(`ai ${execute.lane || defaultBotLane}`);
                    if (execute.lane !== memoryCleanupLane && toolCallers.shift()) {
                        await callMemoryTool(execute);
                    }
                    return BotAiRunStatus.Finished;
                },
            };
            await awaitedBlockingMap(
                [
                    1,
                    2,
                ],
                async () => {
                    return await runBotOnce({
                        botName: 'memory-cleanup-used-test-bot',
                        memoryStorage: createFolderMemoryStorage(join(tempDirPath, 'memory')),
                        bot: {
                            ...baseBot,
                            enableMemory: true,
                            memoryCleanupInterval: {
                                days: 1,
                            },
                        },
                        args: {},
                        host: cleanupHost,
                    });
                },
            );
            assert.deepEquals(
                calls.filter((call) => call.startsWith('ai')),
                [
                    `ai ${defaultBotLane}`,
                    `ai ${defaultBotLane}`,
                    `ai ${memoryCleanupLane}`,
                ],
            );
        } finally {
            await rm(tempDirPath, {
                recursive: true,
                force: true,
            });
        }
    });
    it('cleans up memory after a run that used it, once its interval passes', async () => {
        const tempDirPath = await mkdtemp(join(tmpdir(), 'run-bot-memory-cleanup-test-'));
        try {
            const {host, calls} = createStubHost();
            const cleanupStatuses: EndedBotAiRunStatus[] = [
                BotAiRunStatus.Failed,
                BotAiRunStatus.Finished,
            ];
            const cleanupHost: BotHost = {
                ...host,
                async runAi({execute}) {
                    calls.push(`ai ${execute.lane || defaultBotLane}`);
                    if (execute.lane === memoryCleanupLane) {
                        return assertWrap.isDefined(cleanupStatuses.shift());
                    }
                    await callMemoryTool(execute);
                    return BotAiRunStatus.Finished;
                },
            };
            const results = await awaitedBlockingMap(
                [
                    1,
                    2,
                    3,
                ],
                async () => {
                    return await runBotOnce({
                        botName: 'memory-cleanup-test-bot',
                        memoryStorage: createFolderMemoryStorage(join(tempDirPath, 'memory')),
                        bot: {
                            ...baseBot,
                            enableMemory: true,
                            memoryCleanupInterval: {
                                days: 1,
                            },
                        },
                        args: {},
                        host: cleanupHost,
                    });
                },
            );
            assert.deepEquals(
                {
                    results,
                    calls,
                },
                {
                    results: [
                        BotRunResult.Succeeded,
                        BotRunResult.Succeeded,
                        BotRunResult.Succeeded,
                    ],
                    calls: [
                        `ai ${defaultBotLane}`,
                        `ai ${memoryCleanupLane}`,
                        `report: The memory cleanup failed: It ended as ${BotAiRunStatus.Failed}.`,
                        `finish: ${BotRunResult.Succeeded}`,
                        `ai ${defaultBotLane}`,
                        `ai ${memoryCleanupLane}`,
                        `finish: ${BotRunResult.Succeeded}`,
                        `ai ${defaultBotLane}`,
                        `finish: ${BotRunResult.Succeeded}`,
                    ],
                },
            );
        } finally {
            await rm(tempDirPath, {
                recursive: true,
                force: true,
            });
        }
    });
    it('fails an AI run whose memory fails to start, and survives a failed memory save', async () => {
        const {host, calls} = createStubHost();
        const brokenStorage: MemoryStorage = {
            list() {
                return Promise.reject(new Error('Storage is down.'));
            },
            read() {
                return Promise.resolve(undefined);
            },
            write() {
                return Promise.reject(new Error('Storage is read-only.'));
            },
            remove() {
                return Promise.resolve();
            },
        };
        const failedResult = await runBotOnce({
            botName: 'memory-test-bot',
            bot: {
                ...baseBot,
                enableMemory: true,
            },
            args: {},
            host,
            memoryStorage: brokenStorage,
        });
        const unsavedResult = await runBotOnce({
            botName: 'memory-test-bot',
            bot: {
                ...baseBot,
                enableMemory: true,
            },
            args: {},
            host,
            memoryStorage: {
                ...brokenStorage,
                list() {
                    return Promise.resolve([]);
                },
            },
        });
        const storageMissingResult = await runBotOnce({
            botName: 'memory-test-bot',
            bot: {
                ...baseBot,
                enableMemory: true,
            },
            args: {},
            host,
        });
        assert.deepEquals(
            {
                failedResult,
                unsavedResult,
                storageMissingResult,
                calls,
            },
            {
                failedResult: BotRunResult.Failed,
                unsavedResult: BotRunResult.Succeeded,
                storageMissingResult: BotRunResult.Failed,
                calls: [
                    "report: The AI run couldn't start: Storage is down.",
                    'report: The AI run failed.',
                    `finish: ${BotRunResult.Failed}`,
                    'ai main base-model: static',
                    `finish: ${BotRunResult.Succeeded}`,
                    "report: The AI run couldn't start: Bot 'memory-test-bot' enables memory, but its runner gave it nowhere to keep it.",
                    'report: The AI run failed.',
                    `finish: ${BotRunResult.Failed}`,
                ],
            },
        );
    });
});
