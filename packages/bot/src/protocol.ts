/**
 * The `cli-vir` entry point also loads its parser, which imports `node:fs`, and browser code
 * imports this file.
 */
import {ArgValueType} from 'cli-vir/dist/arg-definition.js';
import {anyDurationShape} from 'date-vir';
import {
    defineShape,
    enumShape,
    intersectShape,
    nullableShape,
    recordShape,
} from 'object-shape-tester';
import {botAiShape, botModelShape} from './bot-ai.js';
import {botLimitsShape} from './bot-limits.js';

/**
 * How a bot run ended.
 *
 * @category Internal
 */
export enum BotRunResult {
    /** The run reported something, ran AI, or asked something of Agent Storm. */
    Succeeded = 'succeeded',
    /** The run did none of what {@link BotRunResult.Succeeded} counts. */
    NothingToDo = 'nothingToDo',
    Failed = 'failed',
}

/**
 * Where an AI run stands.
 *
 * @category Main
 */
export enum BotAiRunStatus {
    Running = 'running',
    /** Paused on a question or an approval only the user can answer. */
    Waiting = 'waiting',
    Finished = 'finished',
    Failed = 'failed',
    /** Agent Storm stopped it at the bot's `maxAiRunDuration` limit. */
    TimedOut = 'timedOut',
    /** Agent Storm stopped it, or never started it, at the bot's `maxSpendPerDayUsd` limit. */
    OverSpendLimit = 'overSpendLimit',
}

/**
 * How an AI run ended.
 *
 * @category Main
 */
export type EndedBotAiRunStatus = Exclude<
    BotAiRunStatus,
    BotAiRunStatus.Running | BotAiRunStatus.Waiting
>;

/**
 * The CLI flag through which Agent Storm hands a run its {@link BotRunFile}.
 *
 * @category Internal
 */
export const agentStormRunFlag = 'agent-storm-run';

/**
 * How Agent Storm runs `agent-storm-bot` in a repo. `--no` keeps npx from downloading a package of
 * that name when the repo doesn't have it installed. Without `--`, npm claims the CLI's own flags
 * and fails on the ones it doesn't know.
 *
 * @category Internal
 */
export const botCliCommand = 'npx --no -- agent-storm-bot';

/**
 * Set by Agent Storm on the `agent-storm-bot --list` it runs, to the git checkout Agent Storm
 * itself runs from. Unset when Agent Storm runs from a release. Bots read it as `isAvailable`'s
 * `agentStormCheckoutPath`.
 *
 * @category Internal
 */
export const agentStormCheckoutEnvVar = 'AGENT_STORM_CHECKOUT';

/**
 * Environment variables, by name.
 *
 * @category Internal
 */
export const environmentShape = recordShape({
    keys: '',
    values: '',
});

/**
 * The JSON file Agent Storm writes for one run and passes through {@link agentStormRunFlag}. The CLI
 * deletes it once read, since it holds the run's token.
 *
 * @category Internal
 */
export const botRunFileShape = defineShape({
    /** The Bots plugin's loopback server, without a trailing slash. */
    url: '',
    /** Sent as a bearer token. Only valid for this run. */
    token: '',
    runId: '',
    /**
     * The Bots tab's model for the bot's first model, for an `agent-storm-bot` too old to read
     * `models`.
     */
    ai: nullableShape(botAiShape),
    /** The Bots tab's model for each of the bot's models it replaces, by the model's name. */
    models: nullableShape(
        recordShape({
            keys: '',
            values: botAiShape,
        }),
    ),
    /** The Bots tab's environment variables, set on the CLI's process before the bot loads. */
    env: nullableShape(environmentShape),
    /**
     * The Bots tab's interval, else the bot's own, which the run's setup is called again on while
     * its AI runs outlast it.
     */
    interval: nullableShape(anyDurationShape),
    /**
     * The folder the bot keeps its memory in. Sent here rather than as `--memory-dir`, which an
     * `agent-storm-bot` older than this field fails on.
     */
    memoryDir: nullableShape(''),
});

/**
 * The contents of a {@link botRunFileShape} file.
 *
 * @category Internal
 */
export type BotRunFile = typeof botRunFileShape.runtimeType;

/**
 * One of a bot's flag args, which the Bots tab shows as a setting and passes on every run. A flag
 * that takes no value is a `boolean`.
 *
 * @category Internal
 */
export const botArgShape = defineShape({
    name: '',
    description: '',
    isRequired: false,
    type: enumShape(ArgValueType),
    /** The only values the arg accepts, for one limited to a set. */
    choices: nullableShape([
        '',
    ]),
});

/**
 * The contents of a {@link botArgShape}.
 *
 * @category Internal
 */
export type BotArg = typeof botArgShape.runtimeType;

/**
 * One of a bot's models, with its name.
 *
 * @category Internal
 */
export const botListModelShape = intersectShape(botModelShape, {
    name: '',
});

/**
 * One bot in {@link botListShape}.
 *
 * @category Internal
 */
export const botListEntryShape = defineShape({
    name: '',
    description: '',
    /** Unset for a bot that only runs when started. */
    interval: nullableShape(anyDurationShape),
    /** The bot's first model, for an Agent Storm too old to read `models`. */
    ai: nullableShape(botAiShape),
    /** The bot's models, in order. Unset from a bot CLI too old to send them. */
    models: nullableShape([
        botListModelShape,
    ]),
    limits: nullableShape(botLimitsShape),
    /** Unset from a bot CLI too old to send them. */
    args: nullableShape([
        botArgShape,
    ]),
    /** Why the bot's definition failed to load. The other fields are then blank. */
    error: nullableShape(''),
});

/**
 * Each call the CLI makes to Agent Storm's Bots plugin during a run: a POST to `<url>/<call name>`
 * with a JSON body, authorized by the run's token.
 *
 * @category Internal
 */
export const botCalls = {
    /** Keeps the run from being marked interrupted. Every other call does the same. */
    heartbeat: {
        requestShape: defineShape({}),
        responseShape: defineShape({}),
    },
    /** Adds a line to the run's entry in the Bots tab's run history. */
    report: {
        requestShape: defineShape({
            line: '',
        }),
        responseShape: defineShape({}),
    },
    /**
     * The bot's definition as the run loaded it, which replaces the bot's listing, so an edit to a
     * file the bot imports shows in the Bots tab after the bot's next run.
     */
    reportDefinition: {
        requestShape: botListEntryShape,
        responseShape: defineShape({}),
    },
    finishRun: {
        requestShape: defineShape({
            result: enumShape(BotRunResult),
            error: nullableShape(''),
        }),
        responseShape: defineShape({}),
    },
    /**
     * Sends the run's AI work to the bot's thread for its lane, which its AI Chat tab shows. A
     * `cwd`, `env`, or provider other than the thread started with starts a new thread in its
     * place.
     */
    startAi: {
        requestShape: defineShape({
            text: '',
            /** Unset for the bot's default lane. */
            lane: nullableShape(''),
            /** A value other than the lane's thread started with starts a new thread. */
            threadKey: nullableShape(''),
            ai: botAiShape,
            /**
             * Which of the bot's models `ai` is, for that model's Bots tab settings. Unset from a
             * bot CLI too old to send it, which means the bot's first model.
             */
            modelName: nullableShape(''),
            env: environmentShape,
            /** The repo root when unset. */
            cwd: nullableShape(''),
            isUnattended: nullableShape(false),
            /** Unset from a bot CLI too old to send them. */
            tools: nullableShape({
                allowedTools: [
                    '',
                ],
                disallowedTools: [
                    '',
                ],
                additionalDirectories: [
                    '',
                ],
                mcpServers: recordShape({
                    keys: '',
                    values: {
                        command: '',
                        args: [
                            '',
                        ],
                        env: environmentShape,
                    },
                }),
            }),
        }),
        responseShape: defineShape({
            /** Unset when the bot's spend limit kept the AI run from starting. */
            threadId: nullableShape(''),
        }),
    },
    readAi: {
        requestShape: defineShape({
            threadId: '',
        }),
        responseShape: defineShape({
            status: enumShape(BotAiRunStatus),
        }),
    },
    askQuestion: {
        requestShape: defineShape({
            question: '',
            options: [
                '',
            ],
            isFreeTextAllowed: false,
        }),
        responseShape: defineShape({
            questionId: '',
        }),
    },
    readAnswer: {
        requestShape: defineShape({
            questionId: '',
        }),
        responseShape: defineShape({
            isPending: false,
            /** Empty when the user dismissed the question. */
            answer: nullableShape(''),
        }),
    },
    /** Starts a thread in Agent Storm's sidebar that the user picks up. */
    startThread: {
        requestShape: defineShape({
            text: '',
            ai: botAiShape,
            /** Same as `startAi`'s. */
            modelName: nullableShape(''),
            title: nullableShape(''),
            isInWorktree: false,
            /** The repo root when unset. */
            cwd: nullableShape(''),
            isUnattended: nullableShape(false),
            /** Extra environment variables for the thread's model, never saved with the thread. */
            env: nullableShape(environmentShape),
        }),
        responseShape: defineShape({
            /** Unset when the bot's spend limit kept the thread from starting. */
            threadId: nullableShape(''),
        }),
    },
    /** Sends a message to a thread the bot started, in any of its runs. */
    sendToThread: {
        requestShape: defineShape({
            threadId: '',
            text: '',
        }),
        responseShape: defineShape({}),
    },
    /** Reads a thread the bot started, in any of its runs. Throws for any other thread. */
    readThread: {
        requestShape: defineShape({
            threadId: '',
        }),
        responseShape: defineShape({
            /** Unset once the thread is archived. */
            thread: nullableShape({
                /** Epoch milliseconds of the thread's latest activity. */
                latestActivityAt: 0,
                /** Whether the thread's agent is working, or waiting on the user's answer. */
                isTurnGoing: false,
                /**
                 * Whether the thread moved into a worktree of its own, such as through
                 * `isInWorktree` or its agent's `move_to_worktree`.
                 */
                hasOwnWorktree: false,
            }),
        }),
    },
    /** Archives a thread the bot started, in any of its runs, leaving its folder. */
    archiveThread: {
        requestShape: defineShape({
            threadId: '',
        }),
        responseShape: defineShape({}),
    },
    createWorktree: {
        requestShape: defineShape({
            name: '',
        }),
        responseShape: defineShape({
            worktreePath: '',
        }),
    },
    notify: {
        requestShape: defineShape({
            title: '',
            body: '',
        }),
        responseShape: defineShape({}),
    },
    /**
     * Opens `path` in a Viewer tab in the bot's pane group, closing any Viewer tabs in
     * `closePaths`.
     */
    showFile: {
        requestShape: defineShape({
            path: '',
            closePaths: nullableShape([
                '',
            ]),
        }),
        responseShape: defineShape({}),
    },
    readLastUserInput: {
        requestShape: defineShape({}),
        responseShape: defineShape({
            /** Epoch milliseconds. Unset until the user's first input. */
            lastUserInputAt: nullableShape(0),
        }),
    },
} as const;

/**
 * The name of one of {@link botCalls}.
 *
 * @category Internal
 */
export type BotCallName = keyof typeof botCalls;

/**
 * The request body of one of {@link botCalls}.
 *
 * @category Internal
 */
export type BotCallRequest<Name extends BotCallName> =
    (typeof botCalls)[Name]['requestShape']['runtimeType'];

/**
 * The response body of one of {@link botCalls}.
 *
 * @category Internal
 */
export type BotCallResponse<Name extends BotCallName> =
    (typeof botCalls)[Name]['responseShape']['runtimeType'];

/**
 * What `agent-storm-bot --list` prints as its last line of output, for Agent Storm to find a repo's
 * bots.
 *
 * @category Internal
 */
export const botListShape = defineShape({
    bots: [
        botListEntryShape,
    ],
});

/**
 * The output of `agent-storm-bot --list`.
 *
 * @category Internal
 */
export type BotList = typeof botListShape.runtimeType;
