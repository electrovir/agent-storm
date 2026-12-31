import {assert} from '@augment-vir/assert';
import {
    extractErrorMessage,
    log,
    mapObjectValues,
    type MaybePromise,
    type PartialWithUndefined,
    shellQuote,
    wait,
} from '@augment-vir/common';
import {runShellCommand} from '@augment-vir/node';
import {type AnyDuration, convertDuration} from 'date-vir';
import {createInterface} from 'node:readline/promises';
import {assertValidShape} from 'object-shape-tester';
import {buildUrl} from 'url-vir';
import {createAiCommand, createAiText} from './ai-command.js';
import {type BotAi} from './bot-ai.js';
import {type BotExecute} from './bot-definition.js';
import {
    BotAiRunStatus,
    type BotCallName,
    type BotCallRequest,
    type BotCallResponse,
    botCalls,
    type BotRunFile,
    type BotRunResult,
    type EndedBotAiRunStatus,
} from './protocol.js';
import {
    type resolveStandalonePolicy,
    StandaloneQuestion,
    StandaloneThread,
} from './standalone-policy.js';

/**
 * What a bot can ask of Agent Storm. Outside Agent Storm, each call follows the config's
 * `standalone` policy instead of failing.
 *
 * @category Main
 */
export type AgentStormClient<ModelName extends string = string> = Readonly<{
    /** False when the bot runs from the bare CLI or a deployment. */
    isInAgentStorm: boolean;
    /**
     * Shows the question in the bot's Bots tab, with a notification, and waits for the user's
     * answer: one of `options`, or their own text when `isFreeTextAllowed`. `undefined` when the
     * user dismisses it.
     */
    askQuestion(
        params: Readonly<
            {
                question: string;
                options: ReadonlyArray<string>;
            } & PartialWithUndefined<{
                isFreeTextAllowed: boolean;
            }>
        >,
    ): Promise<string | undefined>;
    /**
     * Starts a thread in Agent Storm's sidebar for the user to pick up, without waiting for it.
     * Runs on the bot's model that `modelName` names, else its first, and counts toward the bot's
     * `maxSpendPerDayUsd`. `threadId` is `undefined` outside Agent Storm, and when that limit kept
     * the thread from starting. Agent Storm keeps `env` in memory and never saves it with the
     * thread, so it can hold secrets. After Agent Storm restarts, the thread runs without it.
     */
    startThread(
        params: Readonly<
            BotExecute<ModelName> &
                PartialWithUndefined<{
                    title: string;
                    /** Starts the thread in a new worktree of the repo. */
                    isInWorktree: boolean;
                }>
        >,
    ): Promise<
        Readonly<{
            threadId: string | undefined;
        }>
    >;
    /**
     * Sends `text` to a thread this bot owns, such as one from its `startThread` in this run or an
     * earlier one, as if the user typed it, starting the thread's agent if it isn't running. The
     * thread keeps its own model and settings. Throws for any other thread, and when the bot's
     * `maxSpendPerDayUsd` is spent. Outside Agent Storm, follows the same `standalone` policy as
     * `startThread`, running on the bot's model that `modelName` names, else its first.
     */
    sendToThread(
        params: Readonly<
            {
                threadId: string;
                text: string;
            } & PartialWithUndefined<{
                /**
                 * Which of the bot's `models` to run on when `sendToThread` runs headless outside Agent
                 * Storm; defaults to the first. Ignored inside Agent Storm, where the thread keeps its own
                 * model.
                 */
                modelName: ModelName;
            }>
        >,
    ): Promise<void>;
    /**
     * Reads a thread this bot started, in this run or an earlier one, such as to archive the ones
     * nobody has touched in a while. Throws for any other thread. `undefined` once the thread is
     * archived, and outside Agent Storm.
     */
    readThread(
        params: Readonly<{
            threadId: string;
        }>,
    ): Promise<Readonly<NonNullable<BotCallResponse<'readThread'>['thread']>> | undefined>;
    /**
     * Archives a thread this bot started, in this run or an earlier one, the same as archiving it
     * from the sidebar but leaving its folder. Throws for any other thread. Does nothing for a
     * thread that is already archived, and outside Agent Storm.
     */
    archiveThread(
        params: Readonly<{
            threadId: string;
        }>,
    ): Promise<void>;
    /**
     * Makes a worktree of the repo on a new branch named `name`, beside the repo's checkout. Inside
     * Agent Storm, the repo's post-worktree command runs in it too.
     */
    createWorktree(
        params: Readonly<{
            name: string;
        }>,
    ): Promise<
        Readonly<{
            worktreePath: string;
        }>
    >;
    /** Sends an Agent Storm notification. Logged outside Agent Storm. */
    notify(
        params: Readonly<{
            title: string;
            body: string;
        }>,
    ): Promise<void>;
    /**
     * Opens `path` in a Viewer tab inside the bot's pane group. Any Viewer tabs showing a path in
     * `closePaths` are closed so stale reports don't pile up. Does nothing outside Agent Storm.
     */
    showFile(
        params: Readonly<
            {
                path: string;
            } & PartialWithUndefined<{
                closePaths: ReadonlyArray<string>;
            }>
        >,
    ): Promise<void>;
    /**
     * Epoch milliseconds of the user's last input in Agent Storm, such as for a bot that only works
     * while the user is away. `undefined` before their first input, and outside Agent Storm.
     */
    readLastUserInputAt(): Promise<number | undefined>;
}>;

/**
 * The client plus what the runner itself needs from wherever the bot runs.
 *
 * @category Internal
 */
export type BotHost = Omit<AgentStormClient, 'startThread' | 'sendToThread'> &
    Readonly<{
        /** Same as `startThread` on {@link AgentStormClient}, with the model and env already resolved. */
        startThread(
            params: Parameters<AgentStormClient['startThread']>[0] &
                Readonly<{
                    ai: BotAi;
                    /** The name of the bot's model that `ai` is. */
                    modelName: string;
                    env: Readonly<Record<string, string>>;
                }>,
        ): ReturnType<AgentStormClient['startThread']>;
        /**
         * Same as `sendToThread` on {@link AgentStormClient}, with the model and env a headless run
         * outside Agent Storm uses.
         */
        sendToThread(
            params: Parameters<AgentStormClient['sendToThread']>[0] &
                Readonly<{
                    ai: BotAi;
                    env: Readonly<Record<string, string>>;
                }>,
        ): ReturnType<AgentStormClient['sendToThread']>;
        /** Logs `line`, and inside Agent Storm adds it to the run's history in the Bots tab. */
        report(line: string): Promise<void>;
        /** Sends `execute` to the AI on `ai` with `env` set, and waits for that AI run to end. */
        runAi(
            params: Readonly<{
                execute: BotExecute;
                ai: BotAi;
                /** The name of the bot's model that `ai` is. */
                modelName: string;
                env: Readonly<Record<string, string>>;
            }>,
        ): Promise<EndedBotAiRunStatus>;
        /** Records how the run ended. Does nothing outside Agent Storm. */
        finishRun(
            params: Readonly<{
                result: BotRunResult;
                error: string | undefined;
            }>,
        ): Promise<void>;
        /** Stops anything that would keep the process alive. */
        close(): void;
    }>;

/** Names a branch and a sibling folder, and is quoted into shell commands. */
const worktreeNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)*$/;

/**
 * The host for a run that Agent Storm started: every call goes to the Bots plugin.
 *
 * @category Internal
 */
export function createConnectedHost({
    runFile,
    pollInterval = {
        seconds: 2,
    },
}: Readonly<
    {
        runFile: Readonly<BotRunFile>;
    } & PartialWithUndefined<{
        pollInterval: AnyDuration;
    }>
>): BotHost &
    Readonly<{
        /**
         * Sends the bot's definition as this run loaded it, which Agent Storm shows in place of what it
         * last listed for the bot.
         */
        reportDefinition(entry: BotCallRequest<'reportDefinition'>): Promise<void>;
    }> {
    async function callAgentStorm<const Name extends BotCallName>(
        name: Name,
        request: BotCallRequest<Name>,
    ): Promise<BotCallResponse<Name>> {
        const response = await fetch(
            buildUrl(runFile.url, {
                paths: [
                    name,
                ],
            }).href,
            {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${runFile.token}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify(request),
            },
        );
        if (!response.ok) {
            throw new Error(
                `Agent Storm rejected '${name}' (${response.status}): ${await response.text()}`,
            );
        }
        const body: unknown = await response.json();
        assertValidShape(body, botCalls[name].responseShape);
        return body;
    }

    /**
     * Calls `read` until it gives a value. Each call doubles as the run's heartbeat.
     *
     * Annotated because it's recursive.
     */
    async function pollUntilDefined<T>(read: () => Promise<T | undefined>): Promise<T> {
        const value = await read();
        if (value != undefined) {
            return value;
        }
        await wait(pollInterval);
        return await pollUntilDefined(read);
    }

    async function sendHeartbeat() {
        try {
            await callAgentStorm('heartbeat', {});
        } catch (error) {
            log.warning(`Agent Storm heartbeat failed: ${extractErrorMessage(error)}`);
        }
    }

    /**
     * Agent Storm marks a run interrupted when it stops hearing from it, and failed when its shell
     * goes idle before the first call.
     */
    const heartbeat = setInterval(
        sendHeartbeat,
        convertDuration(
            {
                seconds: 10,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    heartbeat.unref();
    void sendHeartbeat();

    return {
        isInAgentStorm: true,
        async askQuestion({question, options, isFreeTextAllowed}) {
            const {questionId} = await callAgentStorm('askQuestion', {
                question,
                options: [
                    ...options,
                ],
                isFreeTextAllowed: !!isFreeTextAllowed,
            });
            log.info(`Waiting for an answer in Agent Storm's Bots tab: ${question}`);
            const {answer} = await pollUntilDefined(async () => {
                const {isPending, answer} = await callAgentStorm('readAnswer', {
                    questionId,
                });
                return isPending
                    ? undefined
                    : {
                          answer: answer || undefined,
                      };
            });
            return answer;
        },
        async startThread({title, isInWorktree, ...execute}) {
            const {threadId} = await callAgentStorm('startThread', {
                text: createAiText({
                    execute,
                    provider: execute.ai.provider,
                }),
                ai: execute.ai,
                modelName: execute.modelName,
                title,
                isInWorktree: !!isInWorktree,
                cwd: execute.cwd,
                isUnattended: execute.isUnattended,
                env: {
                    ...execute.env,
                },
            });
            return {
                threadId: threadId || undefined,
            };
        },
        async sendToThread({threadId, text}) {
            await callAgentStorm('sendToThread', {
                threadId,
                text,
            });
        },
        async readThread({threadId}) {
            return (
                (
                    await callAgentStorm('readThread', {
                        threadId,
                    })
                ).thread || undefined
            );
        },
        async archiveThread({threadId}) {
            await callAgentStorm('archiveThread', {
                threadId,
            });
        },
        async reportDefinition(entry) {
            /**
             * An Agent Storm older than this package rejects the call, and the run works without
             * it.
             */
            try {
                await callAgentStorm('reportDefinition', entry);
            } catch (error) {
                log.warning(
                    `Couldn't send the bot's definition to Agent Storm: ${extractErrorMessage(error)}`,
                );
            }
        },
        async createWorktree({name}) {
            return await callAgentStorm('createWorktree', {
                name,
            });
        },
        async notify(params) {
            await callAgentStorm('notify', params);
        },
        async showFile({path, closePaths}) {
            await callAgentStorm('showFile', {
                path,
                closePaths: closePaths
                    ? [
                          ...closePaths,
                      ]
                    : undefined,
            });
        },
        async readLastUserInputAt() {
            return (await callAgentStorm('readLastUserInput', {})).lastUserInputAt ?? undefined;
        },
        async report(line) {
            log.info(line);
            await callAgentStorm('report', {
                line,
            });
        },
        async runAi({execute, ai, modelName, env}) {
            const {threadId} = await callAgentStorm('startAi', {
                text: createAiText({
                    execute,
                    provider: ai.provider,
                }),
                lane: execute.lane,
                threadKey: execute.threadKey,
                ai,
                modelName,
                env: {
                    ...env,
                },
                cwd: execute.cwd,
                isUnattended: execute.isUnattended,
                tools: {
                    allowedTools: [
                        ...(execute.allowedTools || []),
                    ],
                    disallowedTools: [
                        ...(execute.disallowedTools || []),
                    ],
                    additionalDirectories: [
                        ...(execute.additionalDirectories || []),
                    ],
                    mcpServers: mapObjectValues(execute.mcpServers || {}, (name, server) => {
                        return {
                            command: server.command,
                            args: [
                                ...server.args,
                            ],
                            env: {
                                ...server.env,
                            },
                        };
                    }),
                },
            });
            if (!threadId) {
                return BotAiRunStatus.OverSpendLimit;
            }
            log.info(
                execute.lane
                    ? `AI is working on the '${execute.lane}' lane in thread ${threadId}.`
                    : `AI is working in the bot's AI Chat tab (thread ${threadId}).`,
            );
            return await pollUntilDefined(async () => {
                const {status} = await callAgentStorm('readAi', {
                    threadId,
                });
                return status === BotAiRunStatus.Running || status === BotAiRunStatus.Waiting
                    ? undefined
                    : status;
            });
        },
        async finishRun({result, error}) {
            await callAgentStorm('finishRun', {
                result,
                error,
            });
        },
        close() {
            clearInterval(heartbeat);
        },
    };
}

/**
 * Runs `execute` through the provider's CLI in `execute.cwd`, else `cwd`, with its output in this
 * terminal.
 */
async function runAiCli({
    execute,
    ai,
    env,
    cwd,
}: Readonly<{
    execute: BotExecute;
    ai: BotAi;
    env: Readonly<Record<string, string>>;
    cwd: string;
}>) {
    const command = createAiCommand({
        execute,
        ai,
    });
    /** Not the command itself, whose MCP server args can hold secrets. */
    log.faint(`Running ${ai.provider} on ${ai.model}.`);
    /**
     * A failed model run doesn't reject: in a looping bot that would end every later run, and the
     * next run retries whatever this one left unfinished.
     */
    const result = await runShellCommand(command, {
        hookUpToConsole: true,
        cwd: execute.cwd || cwd,
        env: {
            ...process.env,
            ...env,
        },
    });
    if (result.exitCode) {
        log.warning(`${ai.provider} exited with code ${result.exitCode}.`);
    }
    return result.exitCode ? BotAiRunStatus.Failed : BotAiRunStatus.Finished;
}

async function askInTerminal(question: string) {
    const terminal = createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    /** Without a listener, Ctrl+C only rejects the question instead of ending the process. */
    terminal.on('SIGINT', () => {
        terminal.close();
        process.kill(process.pid, 'SIGINT');
    });
    try {
        return await terminal.question(question, {
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
    } finally {
        terminal.close();
    }
}

/**
 * The host for a run outside Agent Storm: AI runs through its CLI here, and Agent Storm-only calls
 * follow the standalone policy.
 *
 * @category Internal
 */
export function createStandaloneHost({
    cwd,
    policy,
    isTerminal = process.stdin.isTTY,
}: Readonly<
    {
        /** The repo root, where the AI and git run. */
        cwd: string;
        policy: ReturnType<typeof resolveStandalonePolicy>;
    } & PartialWithUndefined<{
        /** Whether someone can answer a question in this process's terminal. */
        isTerminal: boolean;
    }>
>): BotHost {
    const questionAnswerers: Readonly<
        Record<
            StandaloneQuestion,
            (
                params: Readonly<{
                    question: string;
                    options: ReadonlyArray<string>;
                }>,
            ) => MaybePromise<string | undefined>
        >
    > = {
        [StandaloneQuestion.Ignore]() {
            return undefined;
        },
        [StandaloneQuestion.FirstOption]({options}) {
            return options[0];
        },
        async [StandaloneQuestion.Terminal]({question, options}) {
            if (!isTerminal) {
                return options[0];
            }
            const answer = (
                await askInTerminal(
                    [
                        question,
                        ...options.map((option, index) => `  ${index + 1}. ${option}`),
                        '> ',
                    ].join('\n'),
                )
            ).trim();
            const optionIndex = Number(answer) - 1;
            return options[optionIndex] || answer || undefined;
        },
        [StandaloneQuestion.Fail]({question}) {
            throw new Error(`A bot asked a question outside Agent Storm: ${question}`);
        },
    };
    const threadStarters: Readonly<
        Record<
            StandaloneThread,
            (
                execute: BotExecute &
                    Readonly<{
                        ai: BotAi;
                        env: Readonly<Record<string, string>>;
                    }>,
            ) => MaybePromise<{
                threadId: undefined;
            }>
        >
    > = {
        [StandaloneThread.Ignore]() {
            log.faint('Skipped starting or messaging a thread outside Agent Storm.');
            return {
                threadId: undefined,
            };
        },
        async [StandaloneThread.RunHeadless](execute) {
            await runAiCli({
                execute,
                ai: execute.ai,
                env: execute.env,
                cwd,
            });
            return {
                threadId: undefined,
            };
        },
        [StandaloneThread.Fail]() {
            throw new Error('A bot started or messaged a thread outside Agent Storm.');
        },
    };

    return {
        isInAgentStorm: false,
        async askQuestion(params) {
            return await questionAnswerers[policy.question](params);
        },
        async startThread(params) {
            /** A headless run has no thread to title or put in a worktree. */
            return await threadStarters[policy.thread](params);
        },
        async sendToThread({text, ai, env}) {
            await threadStarters[policy.thread]({
                prompt: text,
                ai,
                env,
            });
        },
        readThread() {
            return Promise.resolve(undefined);
        },
        archiveThread() {
            return Promise.resolve();
        },
        async createWorktree({name}) {
            assert.matches(
                name,
                worktreeNamePattern,
                `Worktree name '${name}' may only hold letters, digits, dots, dashes, and underscores.`,
            );
            const worktreePath = `../${name}`;
            await runShellCommand(
                [
                    'git worktree add -b',
                    shellQuote(name),
                    shellQuote(worktreePath),
                ].join(' '),
                {
                    cwd,
                    rejectOnError: true,
                },
            );
            return {
                worktreePath: (
                    await runShellCommand(
                        [
                            'git -C',
                            shellQuote(worktreePath),
                            'rev-parse --path-format=absolute --show-toplevel',
                        ].join(' '),
                        {
                            cwd,
                            rejectOnError: true,
                        },
                    )
                ).stdout.trim(),
            };
        },
        notify({title, body}) {
            log.info(
                [
                    title,
                    body,
                ]
                    .filter(Boolean)
                    .join(': '),
            );
            return Promise.resolve();
        },
        showFile() {
            return Promise.resolve();
        },
        readLastUserInputAt() {
            return Promise.resolve(undefined);
        },
        report(line) {
            log.info(line);
            return Promise.resolve();
        },
        async runAi(params) {
            return await runAiCli({
                ...params,
                cwd,
            });
        },
        finishRun() {
            return Promise.resolve();
        },
        close() {},
    };
}
