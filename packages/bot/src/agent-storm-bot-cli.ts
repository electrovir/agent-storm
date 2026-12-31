import {createFolderMemoryStorage} from '@agent-storm/bot-memory';
import {extractErrorMessage, log, mapObjectValues, wait} from '@augment-vir/common';
import {ArgValueType, FlagRequirement, parseArgs, parseStrippedArgs} from 'cli-vir';
import {convertDuration, getNowInIsoString, type AnyDuration} from 'date-vir';
import {createHash} from 'node:crypto';
import {readFile, rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, join} from 'node:path';
import {assertValidShape} from 'object-shape-tester';
import {createConnectedHost, createStandaloneHost} from './agent-storm-client.js';
import {BotAiEffort, BotAiProvider} from './bot-ai.js';
import {
    listBots,
    loadAgentStormConfig,
    loadBot,
    toBotListEntry,
    type LoadedAgentStormConfig,
} from './load-config.js';
import {agentStormCheckoutEnvVar, botRunFileShape, BotRunResult} from './protocol.js';
import {runBotOnce} from './run-bot.js';
import {resolveStandalonePolicy} from './standalone-policy.js';

/** Reads the run file Agent Storm wrote, then deletes it, since it holds the run's token. */
async function takeRunFile(path: string) {
    const contents: unknown = JSON.parse(await readFile(path, 'utf8'));
    await rm(path, {
        force: true,
    });
    assertValidShape(contents, botRunFileShape);
    return contents;
}

/** The bot's memory in `memoryDir`, else in a folder of its own for this repo and bot. */
function createCliMemoryStorage({
    memoryDir,
    botName,
}: Readonly<{
    memoryDir: string | undefined;
    botName: string;
}>) {
    const cwd = process.cwd();
    return createFolderMemoryStorage(
        memoryDir ||
            join(
                homedir(),
                '.agent-storm',
                'bot-memory',
                `${basename(cwd)}-${createHash('sha256').update(cwd).digest('hex').slice(0, 8)}`,
                botName,
            ),
    );
}

async function loadCliBot({
    loaded,
    botName,
    botArgs,
}: Readonly<{
    loaded: LoadedAgentStormConfig;
    botName: string | undefined;
    botArgs: ReadonlyArray<string>;
}>) {
    if (!botName) {
        throw new Error('Name the bot to run, or pass --list to see the bots.');
    }
    const bot = await loadBot({
        ...loaded,
        name: botName,
    });
    return {
        botName,
        bot,
        args: parseStrippedArgs(botArgs, bot.args || {}, {
            commandDescription: `Arguments for the '${botName}' bot.`,
        }),
    };
}

async function runCli(importMeta: ImportMeta) {
    const cliArgs = parseArgs(
        process.argv,
        {
            once: {
                flag: {
                    valueRequirement: FlagRequirement.Blocked,
                },
                description: "Runs the bot once and exits, instead of on the bot's interval.",
            },
            maxFailedRuns: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                type: ArgValueType.Number,
                description:
                    'Exits with code 1 after this many failed runs in a row, such as for a deployment to restart the bot.',
            },
            list: {
                flag: {
                    valueRequirement: FlagRequirement.Blocked,
                },
                description: "Prints the config's bots as JSON and exits.",
            },
            provider: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                type: BotAiProvider,
                description:
                    "Overrides the provider of each of the bot's models. Pass --model with it.",
            },
            model: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                description: "Overrides each of the bot's models.",
            },
            effort: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                type: BotAiEffort,
                description: "Overrides the effort of each of the bot's models.",
            },
            memoryDir: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                description:
                    'The folder the bot keeps its memory in, when it enables memory. A wrapper can sync this folder elsewhere, such as to S3.',
            },
            agentStormRun: {
                flag: {
                    valueRequirement: FlagRequirement.Required,
                },
                description: 'Set by Agent Storm when it runs the bot.',
            },
            botName: {
                position: {
                    index: 0,
                    /** Everything after the bot name belongs to the bot, flags included. */
                    disableFlags: true,
                },
                description: 'The bot to run, as named in .agent-storm/agent-storm.config.',
            },
            botArgs: {
                position: {
                    rest: true,
                },
                description: "The bot's own arguments.",
            },
        },
        {
            binName: 'agent-storm-bot',
            packageJsonPath: undefined,
            importMeta,
            commandDescription:
                "Runs a bot from this directory's .agent-storm/agent-storm.config file. Put this command's flags before the bot name.",
        },
    );

    if (cliArgs.agentStormRun) {
        /** Taken before the bot loads, so a bot that fails to load still deletes it. */
        const runFile = await takeRunFile(cliArgs.agentStormRun);
        Object.assign(process.env, runFile.env);
        const host = createConnectedHost({
            runFile,
        });
        try {
            const cliBot = await loadCliBot({
                loaded: await loadAgentStormConfig(process.cwd()),
                botName: cliArgs.botName,
                botArgs: cliArgs.botArgs,
            });
            await host.reportDefinition(
                toBotListEntry({
                    name: cliBot.botName,
                    bot: cliBot.bot,
                }),
            );
            return await runBotOnce({
                ...cliBot,
                host,
                modelOverrides:
                    runFile.models ||
                    /** An Agent Storm older than this package sends only `ai`, for the whole bot. */
                    mapObjectValues(cliBot.bot.models, () => runFile.ai || {}),
                /** An Agent Storm older than this package doesn't send the interval. */
                interval: runFile.interval || cliBot.bot.interval,
                memoryStorage: createCliMemoryStorage({
                    memoryDir: runFile.memoryDir || undefined,
                    botName: cliBot.botName,
                }),
            });
        } catch (error) {
            log.error(extractErrorMessage(error));
            await host.finishRun({
                result: BotRunResult.Failed,
                error: extractErrorMessage(error),
            });
            return BotRunResult.Failed;
        } finally {
            host.close();
        }
    }

    const loaded = await loadAgentStormConfig(process.cwd());

    if (cliArgs.list) {
        process.stdout.write(
            `${JSON.stringify(
                await listBots({
                    ...loaded,
                    agentStormCheckoutPath: process.env[agentStormCheckoutEnvVar] || undefined,
                }),
            )}\n`,
        );
        return BotRunResult.Succeeded;
    }

    const {botName, bot, args} = await loadCliBot({
        loaded,
        botName: cliArgs.botName,
        botArgs: cliArgs.botArgs,
    });
    const runParams = {
        botName,
        bot,
        args,
        host: createStandaloneHost({
            cwd: process.cwd(),
            policy: resolveStandalonePolicy(bot.standalone, loaded.config.standalone),
        }),
        memoryStorage: createCliMemoryStorage({
            memoryDir: cliArgs.memoryDir || undefined,
            botName,
        }),
        modelOverrides: mapObjectValues(bot.models, () => {
            return {
                provider: cliArgs.provider || undefined,
                model: cliArgs.model || undefined,
                effort: cliArgs.effort || undefined,
            };
        }),
    };

    if (cliArgs.once || !bot.interval) {
        return await runBotOnce(runParams);
    }

    return await runLoop({
        ...runParams,
        interval: bot.interval,
        maxFailedRuns: cliArgs.maxFailedRuns || undefined,
    });
}

/**
 * Runs the bot on its interval until its process is stopped, such as by its deployment, or until
 * `maxFailedRuns` runs in a row fail.
 */
async function runLoop({
    maxFailedRuns,
    ...runParams
}: Readonly<
    Parameters<typeof runBotOnce>[0] & {
        interval: AnyDuration;
        maxFailedRuns: number | undefined;
    }
>) {
    const intervalMilliseconds = convertDuration(runParams.interval, {
        milliseconds: true,
    }).milliseconds;
    const progress = {
        failedRunsInARow: 0,
    };
    for (;;) {
        const startedAt = Date.now();
        log.faint(`Starting '${runParams.botName}' at ${getNowInIsoString()}.`);
        const result = await runBotOnce(runParams);
        progress.failedRunsInARow =
            result === BotRunResult.Failed ? progress.failedRunsInARow + 1 : 0;
        if (maxFailedRuns && progress.failedRunsInARow >= maxFailedRuns) {
            log.error(`'${runParams.botName}' failed ${progress.failedRunsInARow} runs in a row.`);
            return BotRunResult.Failed;
        }
        /** A run that outlasted its interval ran its setup each interval itself. */
        const intervalsPassed = Math.max(
            1,
            Math.ceil((Date.now() - startedAt) / intervalMilliseconds),
        );
        await wait({
            milliseconds: Math.max(
                0,
                startedAt + intervalsPassed * intervalMilliseconds - Date.now(),
            ),
        });
    }
}

/**
 * Runs the `agent-storm-bot` command and exits. `importMeta` is the bin script's, which the
 * command's arguments follow.
 */
export async function runAgentStormBotCli(importMeta: ImportMeta) {
    try {
        const result = await runCli(importMeta);
        process.exit(result === BotRunResult.Failed ? 1 : 0);
    } catch (error) {
        log.error(extractErrorMessage(error));
        process.exit(1);
    }
}
