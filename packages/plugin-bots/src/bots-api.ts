import {botAiShape} from '@agent-storm/bot/src/bot-ai.js';
import {botLimitsShape} from '@agent-storm/bot/src/bot-limits.js';
import {botArgShape, botListModelShape, environmentShape} from '@agent-storm/bot/src/protocol.js';
import {botsPluginId, definePluginApi} from '@agent-storm/common';
import {RuntimeMode} from '@agent-storm/plugin-build/src/build-api.js';
import {anyDurationShape} from 'date-vir';
import {
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    recordShape,
    unionShape,
} from 'object-shape-tester';

export {botsPluginId} from '@agent-storm/common';

const botScopePrefix = `${botsPluginId}:`;
const botsConfigScopePrefix = `${botsPluginId}-config:`;

/** The pane group a bot's shell and AI Chat tabs live in, as `VirPaneGroup`'s `scope`. */
export function toBotScope(botId: string) {
    return `${botScopePrefix}${botId}`;
}

/** The pane group scope of a repo's `agent-storm.config` review, before the repo has bots to show. */
export function toBotsConfigScope(repoId: string) {
    return `${botsConfigScopePrefix}${repoId}`;
}

/** Whether a pane group's scope is one of the Bots activity's. */
export function isBotsScope(scope: string | undefined) {
    return !!scope && (scope.startsWith(botScopePrefix) || scope.startsWith(botsConfigScopePrefix));
}

/** The kind of a bots pane group's Bot tab: a bot's controls and history, or its repo's config. */
export const botPaneId = 'bot';

/** What started a bot run. */
export enum BotRunTrigger {
    Schedule = 'schedule',
    /** The Bots tab's Run now. */
    Manual = 'manual',
}

export enum BotRunStatus {
    Running = 'running',
    Succeeded = 'succeeded',
    /** The run didn't report anything, run AI, or ask anything of Agent Storm. */
    NothingToDo = 'nothingToDo',
    Failed = 'failed',
    /** Agent Storm stopped hearing from the run, such as when its shell closed or the app restarted. */
    Interrupted = 'interrupted',
    /** The user stopped the run. */
    Stopped = 'stopped',
}

/** What a repo's bot checkout update is doing, in the order it happens. */
export enum BotUpdateStep {
    /** Waits for the repo's running bots to finish. None of its bots start meanwhile. */
    WaitingForRuns = 'waiting-for-runs',
    /** Waits for a bot listing already in progress. */
    Waiting = 'waiting',
    Cloning = 'cloning',
    Pulling = 'pulling',
    RunningSetup = 'running-setup',
    ListingBots = 'listing-bots',
}

export enum BotInstallAction {
    Install = 'install',
    Dismiss = 'dismiss',
    Uninstall = 'uninstall',
    Update = 'update',
}

/** What a bot is doing, as the Bots sidebar shows it. */
export enum BotState {
    Off = 'off',
    Idle = 'idle',
    Running = 'running',
    /** Asked a question the user hasn't answered. */
    Waiting = 'waiting',
    /** Its last run failed or was interrupted. */
    Failed = 'failed',
    /** A required arg is unset, so the bot doesn't run. */
    NeedsSetup = 'needsSetup',
}

/** The Bots tab's settings for one of a bot's models. */
export const botModelSettingsShape = defineShape({
    /** Overrides the model's own. */
    ai: nullableShape(botAiShape),
    /** The faster service tier of the model `ai` picks, when it has one. */
    speedTier: nullableShape(''),
    /** Whether the model's AI runs and threads use ultracode, when it supports it. */
    isUltracodeEnabled: optionalShape(false, {
        alsoUndefined: true,
    }),
    /**
     * What the model's AI runs and threads log in with. Unset for the folder's default, then the
     * global default.
     */
    authMethodId: nullableShape(''),
});

export type BotModelSettings = typeof botModelSettingsShape.runtimeType;

export const botSettingsShape = defineShape({
    isEnabled: false,
    /** Overrides the bot's own interval. */
    interval: nullableShape(anyDurationShape),
    /** By the model's name. */
    models: nullableShape(
        recordShape({
            keys: '',
            values: botModelSettingsShape,
        }),
    ),
    /**
     * These four are settings saved before bots had several models. They move into `models` for the
     * bot's first model once its definition loads.
     */
    ai: nullableShape(botAiShape),
    speedTier: nullableShape(''),
    isUltracodeEnabled: optionalShape(false, {
        alsoUndefined: true,
    }),
    authMethodId: nullableShape(''),
    /** How much the bot's AI runs may do without asking. */
    runtimeMode: enumShape(RuntimeMode),
    /** Each limit set here overrides the bot's own. */
    limits: nullableShape(botLimitsShape),
    /** Epoch milliseconds until which the bot's daily spend limit is bypassed. */
    spendLimitBypassUntil: nullableShape(0),
    /** The values of the bot's args, by arg name, passed to it on every run. */
    argValues: nullableShape(
        recordShape({
            keys: '',
            values: unionShape('', 0, false),
        }),
    ),
});

export type BotSettings = typeof botSettingsShape.runtimeType;

export const botRunShape = defineShape({
    id: '',
    botId: '',
    trigger: enumShape(BotRunTrigger),
    status: enumShape(BotRunStatus),
    /** Epoch milliseconds. */
    startedAt: 0,
    /** Epoch milliseconds. */
    endedAt: nullableShape(0),
    /** What the bot reported, oldest first. */
    reports: [
        '',
    ],
    /** The Build threads the run's AI work ran in: its bot's thread at the time. */
    aiThreadIds: [
        '',
    ],
    /** The sidebar threads the run started for the user to pick up. */
    startedThreadIds: [
        '',
    ],
    error: nullableShape(''),
});

export type BotRun = typeof botRunShape.runtimeType;

export const botInfoShape = defineShape({
    botId: '',
    name: '',
    description: '',
    /**
     * The bot's own interval, which `settings.interval` overrides. Unset for a bot that only runs
     * when started.
     */
    defaultInterval: nullableShape(anyDurationShape),
    /** The bot's models, in order, which `settings.models` overrides by name. */
    models: [
        botListModelShape,
    ],
    /** The bot's own limits, which `settings.limits` overrides. */
    defaultLimits: nullableShape(botLimitsShape),
    /** Why the bot's definition failed to load. The bot can't run until it's fixed. */
    loadError: nullableShape(''),
    /** The bot's flag args, whose values `settings.argValues` holds. */
    args: [
        botArgShape,
    ],
    settings: botSettingsShape,
    /** Set on the bot's command and its AI threads, over the folder's own variables. */
    env: environmentShape,
    state: enumShape(BotState),
    /** Epoch milliseconds. Unset while the bot is off or can't run. */
    nextRunAt: nullableShape(0),
    lastRun: nullableShape(botRunShape),
    /** The bot's AI threads, most recently used first. */
    aiThreadIds: [
        '',
    ],
    /**
     * Why the bot's spend limit blocks its AI runs, even while a bypass lifts the block. Unset when
     * the bot has no spend limit or is under it.
     */
    spendBreach: nullableShape(''),
});

export type BotInfo = typeof botInfoShape.runtimeType;

/** A sidebar repo whose `.agent-storm/agent-storm.config` file may list bots. */
export const botRepoShape = defineShape({
    repoId: '',
    repoPath: '',
    name: '',
    configPath: '',
    checkout: '',
    isInstalled: false,
    isAutoUpdateEnabled: false,
    /** Set only while the repo's bot checkout is updating. */
    updateStep: nullableShape(enumShape(BotUpdateStep)),
    dismissed: [''],
    pendingBots: [
        {
            name: '',
            error: nullableShape(''),
        },
    ],
    needsInstall: false,
    /** Why the repo's bots couldn't be listed, such as `@agent-storm/bot` not being installed. */
    listError: nullableShape(''),
    bots: [
        botInfoShape,
    ],
});

export type BotRepo = typeof botRepoShape.runtimeType;

export const botQuestionShape = defineShape({
    questionId: '',
    botId: '',
    question: '',
    options: [
        '',
    ],
    isFreeTextAllowed: false,
    /** Epoch milliseconds. */
    askedAt: 0,
});

export type BotQuestion = typeof botQuestionShape.runtimeType;

export const botsStateShape = defineShape({
    repos: [
        botRepoShape,
    ],
    /** Unanswered, oldest first. */
    questions: [
        botQuestionShape,
    ],
});

export type BotsState = typeof botsStateShape.runtimeType;

export const botsApi = definePluginApi({
    pluginId: botsPluginId,
    calls: {
        readState: {
            requestShape: defineShape({}),
            responseShape: botsStateShape,
        },
        /** The repo's config file as it is now. */
        readConfigFile: {
            requestShape: defineShape({
                folder: '',
            }),
            responseShape: defineShape({
                contents: '',
            }),
        },
        changeInstallation: {
            isAdminOnly: true,
            requestShape: defineShape({
                folder: '',
                action: enumShape(BotInstallAction),
                name: nullableShape(''),
            }),
            responseShape: defineShape({}),
        },
        /** Stops every run a waiting update waits for. Does nothing when no update is waiting. */
        stopRunsForUpdate: {
            isAdminOnly: true,
            requestShape: defineShape({
                folder: '',
            }),
            responseShape: defineShape({}),
        },
        setAutoUpdate: {
            isAdminOnly: true,
            requestShape: defineShape({
                folder: '',
                isEnabled: false,
            }),
            responseShape: defineShape({}),
        },
        /** Looks for config files again and lists every installed repo's bots again. */
        refresh: {
            requestShape: defineShape({}),
            responseShape: defineShape({}),
        },
        updateBotSettings: {
            isAdminOnly: true,
            requestShape: defineShape({
                botId: '',
                settings: botSettingsShape,
                /** Replaces the bot's environment variables when set. */
                env: nullableShape(environmentShape),
            }),
            responseShape: defineShape({}),
        },
        runNow: {
            isAdminOnly: true,
            requestShape: defineShape({
                botId: '',
            }),
            responseShape: defineShape({}),
        },
        /** Newest first. */
        readRuns: {
            requestShape: defineShape({
                botId: '',
            }),
            responseShape: defineShape({
                runs: [
                    botRunShape,
                ],
            }),
        },
        /** An empty answer dismisses the question. */
        answerQuestion: {
            requestShape: defineShape({
                questionId: '',
                answer: nullableShape(''),
            }),
            responseShape: defineShape({}),
        },
        /** Makes the shell tab the bot runs in, when it has none, and gives its pane group. */
        ensureBotShell: {
            requestShape: defineShape({
                botId: '',
            }),
            responseShape: defineShape({
                folder: '',
                scope: '',
            }),
        },
    },
    events: {
        /** Something `readState` gives changed. */
        stateChanged: defineShape({}),
        runsChanged: defineShape({
            botId: '',
        }),
        /** Opens `path` in a Viewer tab inside the bot's pane group, closing `closePaths` tabs. */
        showViewerFile: defineShape({
            botId: '',
            repoPath: '',
            path: '',
            closePaths: [
                '',
            ],
        }),
    },
});
