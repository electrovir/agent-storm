import {
    memoryCleanupPrompt,
    memoryMcpServerName,
    type MemoryStorage,
    readMemoryCleanedUpAt,
    saveMemoryCleanedUpAt,
    startBotMemory,
} from '@agent-storm/bot-memory';
import {assertWrap, check} from '@augment-vir/assert';
import {
    ensureArray,
    extractErrorMessage,
    getObjectTypedKeys,
    log,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {type ParsedArgs} from 'cli-vir';
import {type AnyDuration, convertDuration} from 'date-vir';
import {type AgentStormClient, type BotHost} from './agent-storm-client.js';
import {type BotAi, mergeBotAi} from './bot-ai.js';
import {type AnyBotDefinition, type BotExecute} from './bot-definition.js';
import {BotAiRunStatus, BotRunResult, type EndedBotAiRunStatus} from './protocol.js';

/**
 * How many AI runs a setup function gets per lane between interval passes, so a setup that keeps
 * asking for AI can't hold the run forever. Whatever is left waits for the next pass or run.
 */
const maxAiRunsPerLane = 3;

/**
 * The lane of an AI run whose execute sets none.
 *
 * @category Util
 */
export const defaultBotLane = 'default';

/**
 * The lane of the AI run that cleans up a bot's memory.
 *
 * @category Util
 */
export const memoryCleanupLane = 'memory-cleanup';

type EndedLane = Readonly<{
    lane: string;
    status: EndedBotAiRunStatus;
}>;

/** A wait that can be called off, so a pending one doesn't keep the process alive. */
function startTimer(milliseconds: number) {
    const timer: {
        id: ReturnType<typeof setTimeout> | undefined;
    } = {
        id: undefined,
    };
    return {
        promise: new Promise<undefined>((resolve) => {
            timer.id = setTimeout(() => resolve(undefined), Math.max(0, milliseconds));
        }),
        cancel() {
            clearTimeout(timer.id);
        },
    };
}

/**
 * Runs a bot once: its setup, the AI runs it asks for (at the same time when they're in different
 * lanes), and a follow-up setup pass each time one of them ends, so the AI's result can be acted
 * on. With an `interval`, the setup also runs again each interval while AI runs are still going.
 * The run ends once no AI run is going after a pass. Reports how the run ended to `host`. A failed
 * AI run, or a setup that throws, fails the whole run, even though the follow-up passes still run
 * while AI runs are going. An AI run stopped at one of the bot's limits doesn't.
 *
 * @category Internal
 * @returns How the run ended.
 */
export async function runBotOnce({
    botName,
    bot,
    args,
    host,
    modelOverrides,
    interval,
    memoryStorage,
}: Readonly<
    {
        botName: string;
        bot: AnyBotDefinition;
        args: ParsedArgs<any>;
        host: BotHost;
    } & PartialWithUndefined<{
        /**
         * Replaces each of the bot's models it has an entry for, by the model's name, such as the Bots
         * tab's settings.
         */
        modelOverrides: Readonly<Record<string, Readonly<PartialWithUndefined<BotAi>>>>;
        /** How often the setup runs again while AI runs are going. */
        interval: AnyDuration;
        /** Where the bot keeps its memory, used only when the bot enables memory. */
        memoryStorage: MemoryStorage;
    }>
>) {
    const counts = {
        reports: 0,
        aiRuns: 0,
        failedAiRuns: 0,
        /** Calls that ask something of Agent Storm, which make a run more than nothing to do. */
        actions: 0,
    };
    const runningLanes = new Map<string, Promise<EndedLane>>();
    const aiRunCounts = new Map<string, number>();
    const intervalMilliseconds = interval
        ? convertDuration(interval, {
              milliseconds: true,
          }).milliseconds
        : undefined;

    /** Throws for a name the bot has no model for, such as a typo in a static `execute`. */
    function resolveModel(name: string | undefined) {
        const modelName = name || assertWrap.isDefined(getObjectTypedKeys(bot.models)[0]);
        const model = bot.models[modelName];
        if (!model) {
            throw new Error(`Bot '${botName}' has no model named '${modelName}'.`);
        }
        return {
            modelName,
            ai: mergeBotAi(model.ai, modelOverrides?.[modelName]),
        };
    }

    const agentStorm: AgentStormClient = {
        isInAgentStorm: host.isInAgentStorm,
        async askQuestion(params) {
            counts.actions++;
            return await host.askQuestion(params);
        },
        async startThread(params) {
            counts.actions++;
            return await host.startThread({
                ...params,
                ...resolveModel(params.modelName),
                env: {
                    ...bot.env,
                    ...params.env,
                },
            });
        },
        async sendToThread(params) {
            counts.actions++;
            await host.sendToThread({
                ...params,
                ai: resolveModel(params.modelName).ai,
                env: {
                    ...bot.env,
                },
            });
        },
        async readThread(params) {
            return await host.readThread(params);
        },
        async archiveThread(params) {
            counts.actions++;
            await host.archiveThread(params);
        },
        async createWorktree(params) {
            counts.actions++;
            return await host.createWorktree(params);
        },
        async notify(params) {
            counts.actions++;
            await host.notify(params);
        },
        async showFile(params) {
            counts.actions++;
            await host.showFile(params);
        },
        async readLastUserInputAt() {
            return await host.readLastUserInputAt();
        },
    };

    async function readExecutes({
        pass,
        aiStatus,
        aiLane,
    }: Readonly<{
        pass: number;
        aiStatus: EndedBotAiRunStatus | undefined;
        aiLane: string | undefined;
    }>) {
        if (!check.isFunction(bot.execute)) {
            return pass
                ? []
                : [
                      bot.execute,
                  ];
        }
        return ensureArray(
            await bot.execute({
                args,
                agentStorm,
                run: {
                    botName,
                    pass,
                    aiStatus,
                    aiLane,
                    busyLanes: [
                        ...runningLanes.keys(),
                    ],
                    async report(line) {
                        counts.reports++;
                        await host.report(line);
                    },
                },
            }),
        ).filter(check.isDefined);
    }

    /** Started by the run's first AI run, so a run with nothing to do never downloads it. */
    const memoryHolder: {
        started: ReturnType<typeof startBotMemory> | undefined;
    } = {
        started: undefined,
    };

    async function closeMemory() {
        /** A memory that failed to start already failed the AI run that started it. */
        const memory = await memoryHolder.started?.catch(() => undefined);
        try {
            await memory?.close();
        } catch (error) {
            log.warning(`Bot '${botName}' couldn't save its memory: ${extractErrorMessage(error)}`);
        }
    }

    async function startMemory() {
        if (!memoryStorage) {
            throw new Error(
                `Bot '${botName}' enables memory, but its runner gave it nowhere to keep it.`,
            );
        }
        memoryHolder.started ||= startBotMemory({
            storage: memoryStorage,
            botName,
            async onEmptySearch(query) {
                await host.report(`A memory search found nothing for '${query}'.`);
            },
        });
        return await memoryHolder.started;
    }

    /**
     * Runs the memory cleanup when it's due, only after a run whose AI used memory, so a bot that
     * hasn't touched its memory never pays for one.
     */
    async function cleanUpMemory() {
        const memory = await memoryHolder.started?.catch(() => undefined);
        if (!memory?.wasUsed() || !memoryStorage || !bot.memoryCleanupInterval) {
            return;
        }
        const cleanedUpAt = await readMemoryCleanedUpAt(memoryStorage);
        const isDue =
            cleanedUpAt == undefined ||
            Date.now() - cleanedUpAt >=
                convertDuration(bot.memoryCleanupInterval, {
                    milliseconds: true,
                }).milliseconds;
        if (!isDue) {
            return;
        }
        await closeMemory();
        memoryHolder.started = startBotMemory({
            storage: memoryStorage,
            botName,
            isCleanupRun: true,
        });
        const status = await startAi(memoryCleanupLane, {
            prompt: memoryCleanupPrompt,
            allowedTools: [
                'Read',
                'Grep',
                'Glob',
            ],
            isUnattended: true,
        });
        if (status !== BotAiRunStatus.Finished) {
            throw new Error(`It ended as ${status}.`);
        }
        await saveMemoryCleanedUpAt(memoryStorage);
    }

    async function startAi(lane: string, execute: BotExecute) {
        const memory = bot.enableMemory ? await startMemory() : undefined;
        return await host.runAi({
            execute: {
                ...execute,
                lane: lane === defaultBotLane ? undefined : lane,
                ...(memory
                    ? {
                          mcpServers: {
                              ...execute.mcpServers,
                              [memoryMcpServerName]: memory.mcpServer,
                          },
                          /**
                           * A standalone Claude run denies every tool nothing allows, and inside Agent
                           * Storm an `allowedTools` list denies every tool it leaves out.
                           */
                          allowedTools:
                              execute.allowedTools?.length || !host.isInAgentStorm
                                  ? [
                                        ...(execute.allowedTools || []),
                                        `mcp__${memoryMcpServerName}`,
                                    ]
                                  : execute.allowedTools,
                      }
                    : {}),
            },
            ...resolveModel(execute.modelName),
            env: {
                ...bot.env,
                ...execute.env,
            },
        });
    }

    async function runLane(lane: string, execute: BotExecute) {
        /** One lane's failure to start must not end the run while other lanes are still going. */
        const status = await startAi(lane, execute).catch(
            async (error: unknown): Promise<EndedBotAiRunStatus> => {
                await host.report(`The AI run couldn't start: ${extractErrorMessage(error)}`);
                return BotAiRunStatus.Failed;
            },
        );
        counts.aiRuns++;
        if (status === BotAiRunStatus.Failed) {
            counts.failedAiRuns++;
            await host.report(
                lane === defaultBotLane ? 'The AI run failed.' : `The '${lane}' AI run failed.`,
            );
        }
        return {
            lane,
            status,
        };
    }

    function startLanes(executes: ReadonlyArray<BotExecute>) {
        const maxRuns = check.isFunction(bot.execute) ? maxAiRunsPerLane : 1;
        executes.forEach((execute) => {
            const lane = execute.lane || defaultBotLane;
            const aiRunCount = aiRunCounts.get(lane) ?? 0;
            if (runningLanes.has(lane) || aiRunCount >= maxRuns) {
                return;
            }
            aiRunCounts.set(lane, aiRunCount + 1);
            const running = runLane(lane, execute);
            /**
             * A lane can reject while no `Promise.race` is watching it, which Node reports as
             * unhandled.
             */
            running.catch(() => undefined);
            runningLanes.set(lane, running);
        });
    }

    /**
     * Runs passes until no AI run is going.
     *
     * @returns The error of the last pass that threw while AI runs were going.
     */
    async function runPasses() {
        const progress: {
            pass: number;
            ended: EndedLane | undefined;
            intervalPassAt: number;
            passError: string | undefined;
        } = {
            pass: 0,
            ended: undefined,
            intervalPassAt: Date.now(),
            passError: undefined,
        };
        for (;;) {
            try {
                startLanes(
                    await readExecutes({
                        pass: progress.pass,
                        aiStatus: progress.ended?.status,
                        aiLane: progress.ended?.lane,
                    }),
                );
            } catch (error) {
                /**
                 * The AI runs still going need the later passes to act on their results, and the
                 * next run can't start until they end.
                 */
                if (!runningLanes.size) {
                    throw error;
                }
                progress.passError = extractErrorMessage(error);
                log.error(`Bot '${botName}' pass ${progress.pass} failed: ${progress.passError}`);
            }
            progress.pass++;
            if (!runningLanes.size) {
                return progress.passError;
            }
            const timer =
                intervalMilliseconds == undefined
                    ? undefined
                    : startTimer(progress.intervalPassAt + intervalMilliseconds - Date.now());
            const ended = await Promise.race([
                ...runningLanes.values(),
                ...(timer
                    ? [
                          timer.promise,
                      ]
                    : []),
            ]).finally(() => timer?.cancel());
            if (ended) {
                runningLanes.delete(ended.lane);
            } else if (intervalMilliseconds != undefined) {
                /** Each interval pass is like a fresh run, so the lanes get their AI runs back. */
                progress.intervalPassAt += intervalMilliseconds;
                aiRunCounts.clear();
            }
            progress.ended = ended;
        }
    }

    try {
        const passError = await runPasses();
        /** The bot's own work is done, so a failed cleanup doesn't fail its run. */
        await cleanUpMemory().catch(async (error: unknown) => {
            await host.report(`The memory cleanup failed: ${extractErrorMessage(error)}`);
        });
        await closeMemory();
        if (passError || counts.failedAiRuns) {
            await host.finishRun({
                result: BotRunResult.Failed,
                error: passError || 'An AI run failed.',
            });
            return BotRunResult.Failed;
        }
        const result =
            counts.reports || counts.aiRuns || counts.actions
                ? BotRunResult.Succeeded
                : BotRunResult.NothingToDo;
        await host.finishRun({
            result,
            error: undefined,
        });
        return result;
    } catch (error) {
        log.error(`Bot '${botName}' failed: ${extractErrorMessage(error)}`);
        /** The next run must not start an AI run in a lane this one still has going. */
        await Promise.allSettled(runningLanes.values());
        await closeMemory();
        await host.finishRun({
            result: BotRunResult.Failed,
            error: extractErrorMessage(error),
        });
        return BotRunResult.Failed;
    }
}
