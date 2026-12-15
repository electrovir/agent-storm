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
import {askQuestion, runShellCommand} from '@augment-vir/node';
import {type AnyDuration, convertDuration} from 'date-vir';
import {spawn} from 'node:child_process';
import {assertValidShape} from 'object-shape-tester';
import {buildUrl} from 'url-vir';
import {botDeniedClaudeTools, createAiCommand, createAiText} from './ai-command.js';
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
export type AgentStormClient = Readonly<{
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
     * Runs on the bot's model unless `ai` is set, and counts toward the bot's `maxSpendPerDayUsd`.
     * `threadId` is `undefined` outside Agent Storm, and when that limit kept the thread from
     * starting. Agent Storm keeps `env` in memory and never saves it with the thread, so it can
     * hold secrets. After Agent Storm restarts, the thread runs without it.
     */
    startThread(
        params: Readonly<
            BotExecute &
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
export type BotHost = Omit<AgentStormClient, 'startThread'> &
    Readonly<{
        /**
         * Same as `startThread` on {@link AgentStormClient}, with the model and env already
         * resolved.
         */
        startThread(
            params: Parameters<AgentStormClient['startThread']>[0] &
                Readonly<{
                    ai: BotAi;
                    env: Readonly<Record<string, string>>;
                }>,
        ): ReturnType<AgentStormClient['startThread']>;
        /** Logs `line`, and inside Agent Storm adds it to the run's history in the Bots tab. */
        report(line: string): Promise<void>;
        /** Sends `execute` to the AI on `ai` with `env` set, and waits for that AI run to end. */
        runAi(
            params: Readonly<{
                execute: BotExecute;
                ai: BotAi;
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
         * Sends the bot's definition as this run loaded it, which Agent Storm shows in place of
         * what it last listed for the bot.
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
        async readLastUserInputAt() {
            return (await callAgentStorm('readLastUserInput', {})).lastUserInputAt ?? undefined;
        },
        async report(line) {
            log.info(line);
            await callAgentStorm('report', {
                line,
            });
        },
        async runAi({execute, ai, env}) {
            const {threadId} = await callAgentStorm('startAi', {
                text: createAiText({
                    execute,
                    provider: ai.provider,
                }),
                lane: execute.lane,
                ai,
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
                        ...botDeniedClaudeTools,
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
 * How long an AI run outside Agent Storm may go on when the bot's limits set no `maxAiRunDuration`.
 *
 * @category Internal
 */
export const defaultStandaloneMaxAiRunDuration: Readonly<AnyDuration> = {
    hours: 1,
};

/** The longest delay `setTimeout` accepts, about 24.8 days. */
const maxTimerMilliseconds = 2 ** 31 - 1;

/**
 * Runs `execute` through the provider's CLI in `execute.cwd`, else `cwd`, with its output in this
 * terminal. Past `maxAiRunDuration`, the CLI gets `SIGTERM`, then `SIGKILL` once `killGrace`
 * passes.
 */
async function runAiCli({
    execute,
    ai,
    env,
    cwd,
    maxAiRunDuration,
    killGrace,
}: Readonly<{
    execute: BotExecute;
    ai: BotAi;
    env: Readonly<Record<string, string>>;
    cwd: string;
    maxAiRunDuration: Readonly<AnyDuration>;
    killGrace: Readonly<AnyDuration>;
}>) {
    const commandArgs = createAiCommand({
        execute,
        ai,
    });
    const [
        command = '',
        ...args
    ] = commandArgs;
    /** Not the command itself, whose MCP server args can hold secrets. */
    log.faint(`Running ${ai.provider} on ${ai.model}.`);
    const spawnOptions = {
        cwd: execute.cwd || cwd,
        env: {
            ...process.env,
            ...env,
        },
        stdio: 'inherit',
    } as const;
    /**
     * Spawned without a shell, so a kill reaches the CLI itself and not only a shell around it. Its
     * output goes straight to this terminal, so no pipe outlives it. Windows has no such signals,
     * and finds npm's `.cmd` shims only through a shell, so there it runs through bash as before.
     */
    const childProcess =
        process.platform === 'win32'
            ? spawn(commandArgs.map(shellQuote).join(' '), {
                  ...spawnOptions,
                  shell: 'bash',
              })
            : spawn(command, args, spawnOptions);

    /**
     * A failed model run doesn't reject: in a looping bot that would end every later run, and the
     * next run retries whatever this one left unfinished. It ends on `exit` rather than `close`,
     * since a subprocess the CLI started can hold inherited output open after the CLI is gone.
     */
    return await new Promise<EndedBotAiRunStatus>((resolve) => {
        const timers: {
            timeout: ReturnType<typeof setTimeout> | undefined;
            kill: ReturnType<typeof setTimeout> | undefined;
        } = {
            timeout: undefined,
            kill: undefined,
        };

        function finish(status: EndedBotAiRunStatus) {
            clearTimeout(timers.timeout);
            clearTimeout(timers.kill);
            resolve(status);
        }

        timers.timeout = setTimeout(
            () => {
                const limitSeconds = convertDuration(maxAiRunDuration, {
                    seconds: true,
                }).seconds;
                log.warning(
                    `${ai.provider} passed the ${limitSeconds}-second limit on an AI run, so it was stopped.`,
                );
                childProcess.kill('SIGTERM');
                timers.kill = setTimeout(
                    () => {
                        childProcess.kill('SIGKILL');
                        finish(BotAiRunStatus.TimedOut);
                    },
                    convertDuration(killGrace, {
                        milliseconds: true,
                    }).milliseconds,
                );
            },
            /** Node fires a longer delay after 1 ms instead, which would stop every run at once. */
            Math.min(
                convertDuration(maxAiRunDuration, {
                    milliseconds: true,
                }).milliseconds,
                maxTimerMilliseconds,
            ),
        );

        childProcess.once('exit', (exitCode, signal) => {
            if (timers.kill) {
                finish(BotAiRunStatus.TimedOut);
            } else if (exitCode || signal) {
                log.warning(`${ai.provider} exited with ${signal || 'code ' + String(exitCode)}.`);
                finish(BotAiRunStatus.Failed);
            } else {
                finish(BotAiRunStatus.Finished);
            }
        });
        childProcess.once('error', (error) => {
            log.warning(`${ai.provider} failed: ${extractErrorMessage(error)}`);
            /** A failed kill also lands here, and the `SIGKILL` timer still ends the run. */
            if (!timers.kill) {
                finish(BotAiRunStatus.Failed);
            }
        });
    });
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
    maxAiRunDuration = defaultStandaloneMaxAiRunDuration,
    aiKillGrace = {
        seconds: 30,
    },
}: Readonly<
    {
        /** The repo root, where the AI and git run. */
        cwd: string;
        policy: ReturnType<typeof resolveStandalonePolicy>;
    } & PartialWithUndefined<{
        /** Whether someone can answer a question in this process's terminal. */
        isTerminal: boolean;
        /** The bot's limit on each AI run, including a headless `startThread`. */
        maxAiRunDuration: Readonly<AnyDuration>;
        /** How long a timed-out AI CLI gets to exit after `SIGTERM` before it gets `SIGKILL`. */
        aiKillGrace: Readonly<AnyDuration>;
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
                await askQuestion(
                    [
                        question,
                        ...options.map((option, index) => `  ${index + 1}. ${option}`),
                        '> ',
                    ].join('\n'),
                )
            ).trim();
            const optionIndex = Number(answer) - 1;
            return options[optionIndex] ?? (answer || undefined);
        },
        [StandaloneQuestion.Fail]({question}) {
            throw new Error(`A bot asked a question outside Agent Storm: ${question}`);
        },
    };
    const threadStarters: Readonly<
        Record<
            StandaloneThread,
            (execute: Parameters<BotHost['startThread']>[0]) => MaybePromise<{
                threadId: undefined;
            }>
        >
    > = {
        [StandaloneThread.Ignore]() {
            log.faint('Skipped starting a thread outside Agent Storm.');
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
                maxAiRunDuration,
                killGrace: aiKillGrace,
            });
            return {
                threadId: undefined,
            };
        },
        [StandaloneThread.Fail]() {
            throw new Error('A bot started a thread outside Agent Storm.');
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
                maxAiRunDuration,
                killGrace: aiKillGrace,
            });
        },
        finishRun() {
            return Promise.resolve();
        },
        close() {},
    };
}
