import {
    getEnumValues,
    type MaybePromise,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {defineShape, recordShape} from 'object-shape-tester';
import {type UserAccess} from './auth-api.js';
import {canAccessActivity, canAccessPane} from './member-access.js';
import {definePluginServerExportsKey} from './plugins.js';

export const buildPluginId = 'build';

/** Lives here so Build can open the Bots tab for a bot's thread without depending on it. */
export const botsPluginId = 'bots';

/**
 * The Review plugin's id, which is also its activity's and starts its route. Lives here so Build's
 * server can link to a PR's review without loading Review's UI.
 */
export const reviewActivityId = 'review';

/**
 * The Voice activity's id. Lives here so Build's server can check access to it without loading its
 * UI.
 */
export const voiceActivityId = 'voice';

/** The Review activity's route to the PR `owner/repoName#number`. */
export function toReviewPrPaths({
    owner,
    repoName,
    number,
}: Readonly<{
    owner: string;
    repoName: string;
    number: string;
}>) {
    return [
        reviewActivityId,
        owner,
        repoName,
        number,
    ];
}

/** The pane a tab shows a thread in, which a tab of another plugin's thread uses too. */
export const aiChatPaneId = 'ai-chat';

/** Who started a thread. Only {@link sidebarThreadOrigins} show in the sidebar and to agent tools. */
export enum ThreadOrigin {
    User = 'user',
    /** Runs a PR review for the Review plugin. */
    Review = 'review',
    /** Runs watch mode's passes for the Review plugin. */
    Watch = 'watch',
    /** An extra AI Chat tab in a thread's tabs. Its generated title names its tab. */
    SideChat = 'sideChat',
    /** An AI Chat tab outside Build's threads, such as in a Review or Build folder's tabs. */
    PaneChat = 'paneChat',
    /**
     * The threads of agent-storm's built-in self-improvement, which its self-improvement bot
     * replaced. Nothing starts one anymore.
     */
    SelfImprove = 'selfImprove',
    /** Runs a bot's AI work for the Bots plugin. */
    Bot = 'bot',
}

export function allowedThreadOrigins(access: Readonly<UserAccess>) {
    const build = canAccessActivity({
        access,
        activityId: buildPluginId,
    });
    const chat = canAccessPane({
        access,
        paneId: aiChatPaneId,
    });
    const review = canAccessActivity({
        access,
        activityId: reviewActivityId,
    });
    const allowed: Record<ThreadOrigin, boolean> = {
        [ThreadOrigin.User]: build,
        [ThreadOrigin.SelfImprove]: build,
        [ThreadOrigin.SideChat]: chat,
        [ThreadOrigin.PaneChat]: chat,
        [ThreadOrigin.Review]: review,
        [ThreadOrigin.Watch]: review,
        [ThreadOrigin.Bot]: canAccessActivity({
            access,
            activityId: botsPluginId,
        }),
    };
    return getEnumValues(ThreadOrigin).filter((origin) => allowed[origin]);
}

const isSidebarOrigin: Readonly<Record<ThreadOrigin, boolean>> = {
    [ThreadOrigin.User]: true,
    [ThreadOrigin.Review]: false,
    [ThreadOrigin.Watch]: false,
    [ThreadOrigin.SideChat]: false,
    [ThreadOrigin.PaneChat]: false,
    /** Its proposals wait for the user there, beside the checkout it improves. */
    [ThreadOrigin.SelfImprove]: true,
    /** Its thread shows in the bot's own tabs in the Bots tab. */
    [ThreadOrigin.Bot]: false,
};

/** An AI Chat tab's label, and a side chat's title until it gets a generated one. */
export const aiChatTabLabel = 'AI Chat';

/** A thread tab's name, shown instead of the AI Chat pane's label. */
export const threadTabNames: Readonly<Record<ThreadOrigin, string>> = {
    [ThreadOrigin.User]: aiChatTabLabel,
    [ThreadOrigin.Review]: 'AI Review',
    [ThreadOrigin.Watch]: 'AI Watch',
    [ThreadOrigin.SideChat]: aiChatTabLabel,
    [ThreadOrigin.PaneChat]: aiChatTabLabel,
    [ThreadOrigin.SelfImprove]: aiChatTabLabel,
    [ThreadOrigin.Bot]: aiChatTabLabel,
};

export function isSidebarThreadOrigin(origin: `${ThreadOrigin}`) {
    return isSidebarOrigin[origin];
}

/** The origins of the threads the sidebar lists. Any other thread shows only in a tab. */
export const sidebarThreadOrigins = getEnumValues(ThreadOrigin).filter(isSidebarThreadOrigin);

/** The origin of a thread started from an AI Chat tab. */
export function findNewThreadOrigin({
    parentThreadId,
    isSidebarThread,
}: Readonly<
    PartialWithUndefined<{
        parentThreadId: string | null;
        /** Set only by Build's new-thread composer and the agent tool that starts threads. */
        isSidebarThread: boolean | null;
    }>
>) {
    if (parentThreadId) {
        return ThreadOrigin.SideChat;
    }
    return isSidebarThread ? ThreadOrigin.User : ThreadOrigin.PaneChat;
}

/** The agent CLI a thread talks to. */
export enum AiProvider {
    Claude = 'claude',
    Codex = 'codex',
    Antigravity = 'antigravity',
    /**
     * A provider the user added, such as Together AI, which Codex runs against. A thread's
     * `customProviderId` says which.
     */
    Custom = 'custom',
}

/** How much thinking a model does before it answers. */
export enum ReasoningEffort {
    Low = 'low',
    Medium = 'medium',
    High = 'high',
    ExtraHigh = 'xhigh',
    Max = 'max',
    Ultra = 'ultra',
}

/** How much a thread's agent may do without asking the user first. */
export enum RuntimeMode {
    /** Asks before commands and file changes. */
    Supervised = 'supervised',
    /** Makes file edits without asking, and asks before everything else. */
    AutoAcceptEdits = 'autoAcceptEdits',
    /** The provider's own reviewer approves routine actions and asks about the rest. */
    Auto = 'auto',
    /** Runs commands and edits without asking. */
    FullAccess = 'fullAccess',
}

export enum ThreadStatus {
    Idle = 'idle',
    Running = 'running',
    /** Paused on at least one pending request the user must answer. */
    NeedsApproval = 'needsApproval',
    /** The provider's process failed. The next message starts it again. */
    Failed = 'failed',
}

/**
 * Picks a plugin's thread out of the ones it started: the newest one of `origin` in `cwd` that
 * isn't archived.
 */
export type PluginThreadTarget = Readonly<{
    cwd: string;
    /** Never `ThreadOrigin.User`: those threads are the user's. */
    origin: ThreadOrigin;
}>;

/** Several folders of one origin or several plugin origins in one folder. */
export type PluginThreadsTarget = Readonly<
    | {
          folders: ReadonlyArray<string>;
          origin: PluginThreadTarget['origin'];
          cwd?: undefined;
          origins?: undefined;
      }
    | {
          cwd: string;
          origins: ReadonlyArray<PluginThreadTarget['origin']>;
          folders?: undefined;
          origin?: undefined;
      }
>;

/** The part of a Build thread the plugins that run threads get to see. */
export type PluginThread = Readonly<{
    id: string;
    status: ThreadStatus;
    origin: ThreadOrigin;
}>;

/** A thread that a plugin started for one of its owners, such as a bot. */
export type OwnedPluginThreadParams = Readonly<{
    threadId: string;
    pluginId: string;
    ownerId: string;
}>;

export type PluginThreadReference = SelectFrom<
    PluginThread,
    {
        id: true;
        origin: true;
    }
>;

/**
 * The tools a plugin's thread may use, as a bot's AI run sets them. Empty lists and no servers
 * leave the thread's tools as its runtime mode and the folder's config give them.
 */
export const pluginThreadToolsShape = defineShape({
    /**
     * Claude permission rules for the only tools the thread may use. Once set, Claude denies every
     * other tool without asking, whatever the runtime mode. Codex ignores this.
     */
    allowedTools: [
        '',
    ],
    /** Claude permission rules denied even when an allowed rule matches. Codex ignores this. */
    disallowedTools: [
        '',
    ],
    /** Directories outside the thread's folder it may use too. */
    additionalDirectories: [
        '',
    ],
    /**
     * MCP servers added to the thread's own, keyed by server name. Their variables come from the
     * owner's `readEnv`.
     */
    mcpServers: recordShape({
        keys: '',
        values: {
            command: '',
            args: [
                '',
            ],
        },
    }),
});

export type PluginThreadTools = typeof pluginThreadToolsShape.runtimeType;

/** What Build's server part gives the plugins that run their AI work as its threads. */
export type BuildServerExports = Readonly<{
    findPluginThread(target: PluginThreadTarget): Promise<PluginThread | undefined>;
    /**
     * Same as `findPluginThread` for each requested folder or origin, in request order, with one
     * database query.
     */
    findPluginThreads(target: PluginThreadsTarget): Promise<(PluginThread | undefined)[]>;
    findPluginThreadReferences(
        target: PluginThreadsTarget,
    ): Promise<(PluginThreadReference | undefined)[]>;
    /**
     * Sends `text` to the target thread, or starts one when there's none. The origin's model
     * setting wins over the folder's default model, and moves an existing thread onto it too. A new
     * thread runs with full access, since nobody may be watching it to approve actions.
     */
    sendToPluginThread(
        params: PluginThreadTarget &
            Readonly<{
                text: string;
                /** The PR the thread works on, which its usage is logged against. */
                prUrl: string;
            }>,
    ): Promise<PluginThread>;
    /**
     * Shrinks the thread's context before its next message: Claude compacts the conversation. Does
     * nothing for Codex, which compacts on its own.
     */
    compactThread(threadId: string): Promise<void>;
    /**
     * Same as `sendToPluginThread`, except that it always starts a new thread, on the given model
     * and runtime mode rather than the origin's defaults.
     */
    startPluginThread(
        params: Readonly<
            {
                cwd: string;
                /** `ThreadOrigin.User` puts the thread in the sidebar for the user to pick up. */
                origin: ThreadOrigin;
                text: string;
                provider: AiProvider;
                model: string;
                runtimeMode: RuntimeMode;
                isInWorktree: boolean;
                /**
                 * The new thread's id, which the plugin's `registerThreadOwner` reader gets, so the plugin
                 * can have the thread's variables ready before its provider starts.
                 */
                threadId: string;
                /**
                 * The plugin starting the thread, whose `registerThreadOwner` reader gives more variables
                 * for it.
                 */
                pluginId: string;
                /** What in that plugin the thread belongs to, such as a bot's id. */
                ownerId: string;
            } & PartialWithUndefined<{
                /** Generated from `text` when unset. */
                title: string;
                effort: ReasoningEffort;
                speedTier: string;
                /** Only for a Claude model that supports it. */
                isUltracodeEnabled: boolean;
                /** Unset for the folder's default, then the global default. */
                authMethodId: string;
                /** Runs the thread in this folder while it stays grouped under `cwd`. */
                workingDirectory: string;
                /** Declines every approval and question the thread raises instead of waiting on the user. */
                isUnattended: boolean;
                /** Saved with the thread, for its life. */
                tools: PluginThreadTools;
            }>
        >,
    ): Promise<PluginThread>;
    /**
     * Sends `text` to a thread `startPluginThread` started, first moving it onto `model`, `effort`,
     * `speedTier`, `isUltracodeEnabled`, `authMethodId`, and `runtimeMode` on its provider when
     * they changed. Its folder and tools stay as they were when it started, and so does the auth
     * method of a Claude conversation on an API key, which no other organization can continue.
     * Undefined, without sending, for a thread that is archived or never existed.
     */
    continuePluginThread(
        params: Readonly<
            {
                threadId: string;
                text: string;
                model: string;
                runtimeMode: RuntimeMode;
                /** Replaces the thread's earlier `isUnattended`. */
                isUnattended: boolean;
            } & PartialWithUndefined<{
                effort: ReasoningEffort;
                speedTier: string;
                /** Only for a Claude model that supports it. */
                isUltracodeEnabled: boolean;
                /** Unset for the folder's default, then the global default. */
                authMethodId: string;
            }>
        >,
    ): Promise<PluginThread | undefined>;
    /**
     * Same as `continuePluginThread` but sends `text` as the `send_to_thread` agent tool does,
     * leaving the thread's model and settings as they are, which the user may have changed. Throws
     * for a thread that `pluginId` didn't start for `ownerId`, and for one that never existed.
     */
    sendToOwnedPluginThread(
        params: OwnedPluginThreadParams &
            Readonly<{
                text: string;
            }>,
    ): Promise<void>;
    /** Undefined for a thread that is archived or never existed. */
    readPluginThread(threadId: string): Promise<PluginThread | undefined>;
    /**
     * Same as `readPluginThread` plus the thread's activity and worktree, but throws for a thread
     * that `pluginId` didn't start for `ownerId`, archived or not, and for one that never existed.
     */
    readOwnedPluginThread(params: OwnedPluginThreadParams): Promise<
        | (PluginThread &
              Readonly<{
                  /** Epoch milliseconds of the thread's latest activity. */
                  updatedAt: number;
                  /** Set once the thread moved into a worktree of its own. */
                  worktreeBranch: string | undefined;
              }>)
        | undefined
    >;
    /**
     * Moves every thread `pluginId` started for `from` to `to`, archived threads included, for a
     * plugin whose owner ids changed.
     */
    renamePluginThreadOwner(
        params: Readonly<{
            pluginId: string;
            from: string;
            to: string;
        }>,
    ): Promise<void>;
    /** Stops the thread's turn, declining whatever it waits on the user for. */
    interruptPluginThread(threadId: string): Promise<void>;
    /** Same as archiving it from the sidebar, but leaves its worktree. */
    archivePluginThread(threadId: string): Promise<void>;
    /**
     * Same as `archivePluginThread`, but throws for a thread that `pluginId` didn't start for
     * `ownerId`. Does nothing for an owned thread that is already archived.
     */
    archiveOwnedPluginThread(params: OwnedPluginThreadParams): Promise<void>;
    /**
     * Has `readEnv` give the variables of each thread `pluginId` started, each time that thread's
     * provider starts. Build never saves them, so they can hold secrets. `env` is set on the
     * provider over the folder's own variables, and a provider API key among them, such as
     * `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, replaces the user's own login. A restarted Build has
     * no reader, and a plugin's dependency restarting doesn't restart the plugin, so register again
     * on a schedule. Returns the call that removes it.
     */
    registerThreadOwner(
        params: Readonly<{
            pluginId: string;
            readEnv(
                params: Readonly<{
                    ownerId: string;
                    threadId: string;
                }>,
            ): MaybePromise<
                Readonly<{
                    env: Readonly<Record<string, string>>;
                    /** Each of the thread's `tools.mcpServers` variables, by server name. */
                    mcpServerEnvs: Readonly<Record<string, Readonly<Record<string, string>>>>;
                }>
            >;
        }>,
    ): () => void;
}>;

/**
 * Lives in common rather than in Build, so a plugin that runs Build threads needs no package
 * dependency on Build, which depends on it.
 */
export const buildExportsKey = definePluginServerExportsKey<BuildServerExports>(buildPluginId);
