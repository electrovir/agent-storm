import {assert} from '@augment-vir/assert';
import {wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type BotHost} from './agent-storm-client.js';
import {BotAiProvider} from './bot-ai.js';
import {type AnyBotDefinition} from './bot-definition.js';
import {BotAiRunStatus, BotRunResult} from './protocol.js';
import {runBotOnce} from './run-bot.js';

function createStubHost() {
    const calls: string[] = [];
    const host: BotHost = {
        isInAgentStorm: false,
        askQuestion() {
            return Promise.resolve(undefined);
        },
        startThread({prompt, ai, env}) {
            calls.push(`thread ${ai.model} ${JSON.stringify(env)}: ${prompt}`);
            return Promise.resolve({
                threadId: undefined,
            });
        },
        createWorktree() {
            return Promise.resolve({
                worktreePath: '',
            });
        },
        notify() {
            return Promise.resolve();
        },
        readLastUserInputAt() {
            return Promise.resolve(undefined);
        },
        report(line) {
            calls.push(`report: ${line}`);
            return Promise.resolve();
        },
        runAi({execute, ai}) {
            calls.push(`ai ${ai.model}: ${execute.prompt}`);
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

const baseBot: AnyBotDefinition = {
    description: 'Test bot.',
    interval: {
        minutes: 1,
    },
    ai: {
        provider: BotAiProvider.Claude,
        model: 'base-model',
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
            aiOverride: {
                model: 'override-model',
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
                    'ai override-model: prompt 0',
                    `report: pass 1 after ${BotAiRunStatus.Finished}`,
                    'ai override-model: prompt 1',
                    `report: pass 2 after ${BotAiRunStatus.Finished}`,
                    'ai override-model: prompt 2',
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
                    return undefined;
                },
            },
            args: {},
            host,
            aiOverride: {
                model: 'override-model',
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
                    'thread override-model {"shared":"thread","botOnly":"bot"}: Pick this up.',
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
});
