import {assert, check} from '@augment-vir/assert';
import {
    type MaybePromise,
    type PartialWithUndefined,
    type RequireExactlyOne,
} from '@augment-vir/common';
import {type ArgDefinitions, type ParsedArgs} from 'cli-vir';
import {type AnyDuration, anyDurationShape, convertDuration} from 'date-vir';
import {
    assertValidShape,
    checkValidShape,
    defineShape,
    optionalShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {type AgentStormClient} from './agent-storm-client.js';
import {type BotModel, botModelShape} from './bot-ai.js';
import {type BotLimits, botLimitsShape} from './bot-limits.js';
import {type EndedBotAiRunStatus} from './protocol.js';
import {type StandalonePolicy, standalonePolicyShape} from './standalone-policy.js';

/**
 * What a bot asks the model to do for one AI run.
 *
 * @category Main
 */
export type BotExecute<ModelName extends string = string> = RequireExactlyOne<{
    prompt: string;
    /** A skill name, followed by its arguments, without Claude's `/` or Codex's `$`. */
    skill: string;
}> &
    PartialWithUndefined<{
        /** Which of the bot's {@link BotDefinition.models} the run uses. The first one when unset. */
        modelName: ModelName;
        /**
         * AI runs in different lanes run at the same time. A lane runs one AI run at a time, so a setup
         * that returns a run for a lane in `busyLanes` has it skipped. Inside Agent Storm, each lane
         * gets its own thread. Runs without one share the bot's default lane.
         */
        lane: string;
        /**
         * Inside Agent Storm, AI runs in a lane keep going to the same thread while this stays the
         * same, and a new value starts a new thread. Change it when the bot starts a new piece of work,
         * so one thread doesn't keep growing across all of them. A lane only remembers its latest
         * thread, so going back to an earlier value starts a new thread too.
         */
        threadKey: string;
        /**
         * Claude permission rules (`Read`, `Bash(git log *)`, `Edit(.not-committed/**)`) for the tools
         * this run may use. Every other tool is denied without a prompt, since nobody is at the
         * terminal to answer one: a standalone Claude run without this can't edit files or run commands
         * unless your own Claude settings allow them. Codex has no per-tool allowlist, so a Codex run
         * ignores this and gets whatever its own config allows. Inside Agent Storm, a Claude thread
         * with this list denies every other tool too, whatever the Bots tab's runtime mode.
         */
        allowedTools: ReadonlyArray<string>;
        /**
         * Claude permission rules denied even when an `allowedTools` rule matches. Codex ignores this
         * too.
         */
        disallowedTools: ReadonlyArray<string>;
        /** Directories outside the repo this run may use. */
        additionalDirectories: ReadonlyArray<string>;
        /**
         * MCP servers for this run, keyed by server name. For Claude they're the run's entire MCP
         * configuration, so the repo's `.mcp.json` is ignored. Codex adds them to the servers in its
         * own config, and its server names may only hold letters, digits, dashes, and underscores.
         * Inside Agent Storm, they're added to the thread's own servers, and their `env` is kept as the
         * run's `env` is.
         */
        mcpServers: Readonly<
            Record<
                string,
                Readonly<
                    {
                        command: string;
                        args: ReadonlyArray<string>;
                    } & PartialWithUndefined<{
                        /** Added to the environment the server inherits from the model's CLI. */
                        env: Readonly<Record<string, string>>;
                    }>
                >
            >
        >;
        /**
         * Extra environment variables for this run's model, on top of the bot's `env`. Agent Storm
         * keeps them in memory and never saves them with the run's thread, so they can hold secrets.
         * After Agent Storm restarts, a message typed into the thread gets none of them until the bot's
         * next run sends them again.
         */
        env: Readonly<Record<string, string>>;
        /**
         * The folder the model works in instead of the repo root, such as a scratch copy outside the
         * repo. Codex's sandbox keeps the run's writes inside it. Inside Agent Storm, every AI run goes
         * to the bot's one thread, which starts over as a new thread when this, `env`, the tool and MCP
         * server settings, or the provider changes.
         */
        cwd: string;
        /**
         * Inside Agent Storm, declines every approval and question the model raises instead of waiting
         * on the user, for work done while nobody is watching.
         */
        isUnattended: boolean;
    }>;

/**
 * The run a bot's setup function is part of.
 *
 * @category Main
 */
export type BotRun = Readonly<{
    botName: string;
    /**
     * Which call of the setup this is within the run: 0 first, then one more after each AI run
     * ends, and one more each interval while AI runs are still going. Use it to tell a fresh run
     * from a follow-up that should read the AI's result.
     */
    pass: number;
    /**
     * How the AI run that ended right before this pass ended. Unset on pass 0, and on a pass that
     * the bot's interval started.
     */
    aiStatus: EndedBotAiRunStatus | undefined;
    /** The lane of the AI run `aiStatus` describes. */
    aiLane: string | undefined;
    /** Lanes whose AI run is still going. A run returned for one of them is skipped. */
    busyLanes: ReadonlyArray<string>;
    /**
     * Adds a line to this run's entry in the Bots tab's run history, and logs it. A run that never
     * reports, runs AI, or calls `agentStorm` (other than to read) is recorded as having nothing to
     * do.
     */
    report(line: string): Promise<void>;
}>;

/**
 * Does a bot's script work, then picks what the model does, if anything. Returning `undefined` or
 * an empty array skips the model for this pass, so a bot only spends tokens when something needs
 * judgment. An array starts one AI run per lane. After each AI run the setup is called again, so
 * the AI's result can be acted on within the same run. Each lane gets a few AI runs per run at
 * most, so a setup that keeps asking for AI can't hold the run forever.
 *
 * @category Main
 */
export type BotSetup<Args extends ArgDefinitions, ModelName extends string = string> = (
    params: Readonly<{
        args: ParsedArgs<Args>;
        agentStorm: AgentStormClient<ModelName>;
        run: BotRun;
    }>,
) => MaybePromise<BotExecute<ModelName> | ReadonlyArray<BotExecute<ModelName>> | undefined>;

/**
 * A bot: a script that runs on an interval and calls AI only when needed.
 *
 * @category Main
 */
export type BotDefinition<
    Args extends ArgDefinitions = ArgDefinitions,
    ModelName extends string = string,
> = {
    /** Shown in Agent Storm's Bots tab. */
    description: string;
    /**
     * The models the bot's AI work can run on, by name, such as a cheap one for quick replies and a
     * strong one for code changes. Each AI run and thread picks one by name, else runs on the
     * first. The Bots tab shows a model and login picker for each, which replaces the model set
     * here.
     */
    models: Readonly<Record<ModelName, BotModel>>;
    execute: BotExecute<NoInfer<ModelName>> | BotSetup<Args, NoInfer<ModelName>>;
} & PartialWithUndefined<{
    /**
     * How long from the start of one run to the next. While a run's AI runs outlast it, the setup
     * is called again each interval instead, so idle lanes keep working. The Bots tab can override
     * it. Without one, the bot only runs when started: `agent-storm-bot` runs it once, and Agent
     * Storm only through "Run now".
     */
    interval: AnyDuration;
    /**
     * Everything the bot accepts after its name on the `agent-storm-bot` command line. Agent
     * Storm's Bots tab shows each flag arg as a setting, passes it on every run, and doesn't run
     * the bot while a required one is unset. Positional args are only for the command line.
     */
    args: Args;
    /**
     * Extra environment variables for the model, on top of this process's own. Agent Storm keeps
     * them as it keeps a run's `env`, never saving them with the bot's threads.
     */
    env: Readonly<Record<string, string>>;
    /**
     * Gives every AI run tools to search, save, and delete long-term memories, with any provider.
     * Agent Storm keeps them in its data folder, and `agent-storm-bot` in its `--memory-dir`, else
     * under `~/.agent-storm/bot-memory`. Like any `mcpServers`, memory makes a standalone Claude
     * run ignore the repo's `.mcp.json`.
     */
    enableMemory: boolean;
    /**
     * How often to clean up the bot's memory. Once this long has passed since the last cleanup, a
     * run whose AI used memory ends with one more AI run, in the `memory-cleanup` lane, that merges
     * duplicate memories and fixes or deletes wrong ones. It may only read the repo. Unset never
     * cleans up. Needs `enableMemory`.
     */
    memoryCleanupInterval: AnyDuration;
    /** Overrides the config's {@link StandalonePolicy} for this bot. */
    standalone: StandalonePolicy;
    limits: BotLimits;
    /**
     * False leaves the bot out of `agent-storm-bot --list`, and so out of Agent Storm's Bots tab.
     * Running the bot by name skips this check. `agentStormCheckoutPath` is the git checkout Agent
     * Storm itself runs from, undefined when it runs from a release (such as through `npx
     * agent-storm`) or when the list isn't for Agent Storm.
     */
    isAvailable: (
        params: Readonly<{
            agentStormCheckoutPath: string | undefined;
        }>,
    ) => MaybePromise<boolean>;
}>;

/**
 * Any bot, whatever args it takes. Generic code that runs many bots can't know each one's args, so
 * this widens them.
 *
 * @category Internal
 */
export type AnyBotDefinition = BotDefinition<any>;

const botDefinitionShape = defineShape({
    description: '',
    interval: optionalShape(anyDurationShape, {
        alsoUndefined: true,
    }),
    models: recordShape({
        keys: '',
        values: botModelShape,
    }),
    memoryCleanupInterval: optionalShape(anyDurationShape, {
        alsoUndefined: true,
    }),
});

const executeObjectShape = defineShape({
    prompt: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    skill: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

/**
 * Throws when `bot` isn't a bot definition, such as a module whose default export is something
 * else.
 *
 * @category Internal
 */
export function assertBotDefinition(bot: unknown): asserts bot is AnyBotDefinition {
    assertValidShape(bot, botDefinitionShape);
    assert.isObject(bot);
    assert.isNotEmpty(bot.models, 'A bot needs at least one model in `models`.');
    if (check.hasKey(bot, 'standalone') && bot.standalone != undefined) {
        assertValidShape(bot.standalone, standalonePolicyShape);
    }
    if (check.hasKey(bot, 'limits') && bot.limits != undefined) {
        assertValidShape(bot.limits, botLimitsShape);
    }
    assert.isTrue(
        check.hasKey(bot, 'execute') &&
            (check.isFunction(bot.execute) ||
                (checkValidShape(bot.execute, executeObjectShape) &&
                    (check.isString(bot.execute.prompt) || check.isString(bot.execute.skill)))),
        'A bot needs an `execute` function, or an `execute` object with a `prompt` or a `skill`.',
    );
    if (bot.interval) {
        assert.isAbove(
            convertDuration(bot.interval, {
                milliseconds: true,
            }).milliseconds,
            0,
            "A bot's interval must be longer than zero.",
        );
    }
    assert.isTrue(
        !bot.memoryCleanupInterval || (check.hasKey(bot, 'enableMemory') && !!bot.enableMemory),
        'A bot with a `memoryCleanupInterval` needs `enableMemory`.',
    );
}

/**
 * Defines a bot, typing its setup function's `args` from its `args` definitions. The CLI checks it
 * when it loads the bot, so one invalid bot doesn't keep the config's other bots from loading.
 *
 * @category Main
 */
export function defineBot<
    const Args extends ArgDefinitions = Record<string, never>,
    const ModelName extends string = string,
>(bot: BotDefinition<Args, ModelName>) {
    return bot;
}
