import {type PluginThreadTools} from '@agent-storm/common';
import {type HostedProcessAttachment, type PluginServerHost} from '@agent-storm/core/server';
import {type UsageRecordInput} from '@agent-storm/plugin-usage/src/usage-exports.js';
import {check} from '@augment-vir/assert';
import {
    getObjectTypedEntries,
    typedObjectFromEntries,
    type MaybePromise,
    type Overwrite,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {
    type ApprovalDecision,
    type ApprovalRequest,
    type AuthBilling,
    type ComposerCommand,
    type McpServer,
    type ProviderModel,
    type ReasoningEffort,
    type RuntimeMode,
    type ThreadItem,
    type ThreadStatus,
} from '../../build-api.js';
import {type AgentToolConnection} from '../agent-tool-server.js';

/**
 * Drops the unset variables a process's environment type allows, which a spawn handshake can't
 * carry.
 */
export function filterStringEnv(env: Readonly<Record<string, string | undefined>>) {
    return typedObjectFromEntries(
        getObjectTypedEntries(env).filter(
            (
                entry,
            ): entry is [
                string,
                string,
            ] => {
                return check.isString(entry[1]);
            },
        ),
    );
}

/** An item as a provider describes it, before it belongs to a thread and turn. */
export type ProviderItem = Readonly<
    SelectFrom<ThreadItem, {kind: true; status: true; title: true; text: true}> & {
        /** The provider's own id for the item, which later updates to the same item reuse. */
        providerItemId: string;
    }
>;

/** What one model response spent. A repeated `dedupeKey` replaces the earlier record. */
export type ProviderUsage = Readonly<
    SelectFrom<
        UsageRecordInput,
        {
            dedupeKey: true;
            model: true;
            speed: true;
            inputTokens: true;
            outputTokens: true;
            cacheReadTokens: true;
            cacheWriteTokens: true;
            reasoningTokens: true;
            isPlanCovered: true;
        }
    >
>;

/**
 * Runs a thread's provider process in Agent Storm's daemon, so it outlives this server. Attaching
 * again takes over the process already running for the thread.
 */
export type ProviderProcessHost = Readonly<{
    attach(
        params: Omit<Parameters<PluginServerHost['attachHostedProcess']>[0], 'processId'>,
    ): Promise<HostedProcessAttachment>;
}>;

export type ProviderRequestId = PartialWithUndefined<{
    /**
     * The provider's own id for a request it repeats, unchanged, after Agent Storm restarts and
     * reconnects to it. A request with one stays on screen through the restart, and an answer given
     * before the repeat arrives answers the repeat.
     */
    providerRequestId: string;
}>;

/** Where a provider session reports what its agent does. Bound to one thread. */
export type ProviderSink = Readonly<{
    putItem(item: ProviderItem): MaybePromise<void>;
    appendDelta(params: Readonly<{providerItemId: string; delta: string}>): void;
    /**
     * The thread's item with this provider id as last saved, for an item a session before this
     * server's restart started.
     */
    findItem(
        providerItemId: string,
    ): Promise<SelectFrom<ProviderItem, {kind: true; title: true; text: true}> | undefined>;
    setStatus(status: ThreadStatus): MaybePromise<void>;
    setBackgroundTaskCount(count: number): MaybePromise<void>;
    /**
     * Whether the thread has a request the user hasn't answered, from the provider or from one of
     * Agent Storm's tools, that holds up the session's work. `ask_user` questions don't.
     */
    isWaitingOnUser(): boolean;
    /**
     * The provider's process stopped responding mid-work. Kills it and has the agent continue in a
     * new one.
     */
    reportStall(): MaybePromise<void>;
    /** Records the id the provider resumes the conversation by. */
    setProviderSessionId(providerSessionId: string): MaybePromise<void>;
    /**
     * Shows the user a request and resolves to their answer. Resolves to a decline when `signal`
     * aborts or the session stops first.
     */
    requestApproval(
        request: Readonly<
            SelectFrom<ApprovalRequest, {kind: true; title: true; detail: true; reason: true}> &
                ProviderRequestId
        >,
        signal?: AbortSignal | undefined,
    ): Promise<ApprovalDecision>;
    /** Shows the user, in red in the chat, why something the provider did failed. */
    addErrorNotice(text: string): MaybePromise<void>;
    /** Logs a model response's tokens in the Usage plugin, when it runs. Never throws. */
    recordUsage(
        usage: ProviderUsage & SelectFrom<UsageRecordInput, {authMethod: true}>,
    ): MaybePromise<void>;
    /** The provider says its plan's rate limits changed, so Usage reads them again. */
    reportRateLimitsChanged(): void;
    /** The reply that just ended reached the login's plan limit. */
    reportPlanLimitReached(
        params: Readonly<{
            /** When the limit resets, in epoch milliseconds. Unset when the provider didn't say. */
            resetsAt: number | undefined;
            /** A completed reply switches at the next turn. A failed reply resumes immediately. */
            didFinishReply: boolean;
        }>,
    ): void;
    /**
     * The reply that just ended either had its login refused or got a reply with it, so the user
     * can see which auth methods need signing in again.
     */
    reportLoginCheck(isLoginRefused: boolean): void;
    /**
     * The reply that just ended failed because the provider only continues the conversation with
     * the login it ran on before. Also releases the session, like `releaseSession`.
     */
    reportConversationRefused(): void;
    /**
     * The reply that just ended said whether the session's faster speed tier worked, which the
     * session reports only while it asks for one.
     */
    reportSpeedTierCheck(
        params: Readonly<
            SpeedTierCheck & {
                speedTier: string;
            }
        >,
    ): MaybePromise<void>;
    /** The provider's process ended, so the next message must start a new session. */
    endSession(): void;
    /**
     * Kills the provider's process once the current turn ends, so the next message starts a new
     * one.
     */
    releaseSession(): void;
}>;

/** Whether a provider lets an auth method use a faster speed tier. */
export type SpeedTierCheck = Readonly<{
    /** Why it can't, worded for the user. Unset when it can. */
    problem: string | undefined;
    /**
     * Whether `problem` holds until the account itself changes, such as a plan without the tier,
     * rather than clearing on its own, such as a rate limit.
     */
    isLasting: boolean;
}>;

export type SessionModelSettings = Readonly<{
    /** Empty for the provider's default model. */
    model: string;
    /** Unset for the model's default effort. */
    effort: ReasoningEffort | undefined;
    /** The model's faster service tier, by its id. Unset for standard speed. */
    speedTier: string | undefined;
    /** Only Claude models that support it honor this. */
    isUltracodeEnabled: boolean;
}>;

/** Lists and changes the MCP servers a provider's session connects to. */
export type McpControl = Readonly<{
    /** Leaves out Agent Storm's own tool server, which the session can't work without. */
    listServers(): Promise<McpServer[]>;
    setServerEnabled(params: Readonly<{serverName: string; isEnabled: boolean}>): Promise<void>;
    reconnectServer(serverName: string): Promise<void>;
    /**
     * Starts signing in to a server. The user finishes at `authUrl`, after which the provider
     * connects the server itself. `authUrl` is empty when the server needed no sign-in.
     */
    signIn(serverName: string): Promise<
        Readonly<{
            authUrl: string;
            /** Whether the sign-in page redirects to a localhost address on the server's machine. */
            isCallbackExpected: boolean;
        }>
    >;
    /** Forgets a server's saved sign-in and connects it again, which leaves it needing one. */
    signOut(serverName: string): Promise<void>;
    /**
     * Finishes a sign-in with the localhost address its sign-in page redirected to, for a browser
     * that can't reach that address itself.
     */
    submitSignInCallbackUrl(
        params: Readonly<{
            serverName: string;
            callbackUrl: string;
        }>,
    ): Promise<void>;
    /**
     * Connects servers added to the config or the MCP hub since the session started, which it
     * otherwise only reads at startup, and drops hub servers removed since. Unset where a session
     * can't take new servers.
     */
    loadNewServers?: (() => Promise<void>) | undefined;
}>;

/** A running provider process for one thread. */
export type ProviderSession = Readonly<{
    /** Unset for a provider whose MCP servers Agent Storm can't manage. */
    mcp?: McpControl | undefined;
    send(
        params: Readonly<{
            text: string;
            /**
             * Where the user's own words start in `text`. Anything before it, such as an earlier
             * conversation handed over from another provider, is context.
             */
            userTextStart: number;
        }>,
    ): MaybePromise<void>;
    interrupt(): Promise<void>;
    setRuntimeMode(runtimeMode: RuntimeMode): MaybePromise<void>;
    /**
     * Switches models within the same provider without ending the session. Claude applies it from
     * its next request, mid-turn included. Codex applies it from the next message.
     */
    setModel(settings: SessionModelSettings): MaybePromise<void>;
    /**
     * Whether the process will wake itself later, as Claude's `/loop` and cron tasks do. Those live
     * only in the process, so stopping it while idle would drop them.
     */
    hasScheduledWork(): boolean;
    /**
     * Lets go of the provider's process without stopping it, which only the process host's kill
     * does.
     */
    stop(): void;
}>;

export type ProviderAdapter = Readonly<{
    /** Starts the provider's CLI in `cwd` only long enough to ask it for its models. */
    listModels(
        params: Readonly<{
            cwd: string;
            /**
             * Replaces the environment the provider runs with, which also picks the login it lists
             * models for. Unset inherits the server's.
             */
            env: Record<string, string> | undefined;
            /** The same login's last listing, for a provider that stops listing replaced models. */
            previousModels?: ReadonlyArray<Readonly<ProviderModel>> | undefined;
        }>,
    ): Promise<ProviderModel[]>;
    /**
     * Finds and installs a newer version of the provider's CLI. Unset for a provider that doesn't
     * run the user's installed CLI, as Claude runs the one bundled with its SDK.
     */
    cliUpdater?:
        | Readonly<{
              /** Undefined when the installed CLI is the newest. */
              findUpdate(): Promise<
                  Readonly<{installedVersion: string; latestVersion: string}> | undefined
              >;
              update(): Promise<void>;
          }>
        | undefined;
    /**
     * Starts the provider's CLI in `cwd` to manage its MCP servers without a thread's session,
     * until `close`. Unset for a provider whose MCP servers Agent Storm can't manage.
     */
    openMcpControl?:
        | ((
              params: Readonly<{
                  cwd: string;
                  /** Replaces the environment the provider runs with. Unset inherits the server's. */
                  env: Record<string, string> | undefined;
                  agentTools: AgentToolConnection;
              }>,
          ) => Promise<McpControl & Readonly<{close(): void}>>)
        | undefined;
    /** Starts the provider's CLI in `cwd` only long enough to ask it for its commands and skills. */
    listCommands(
        params: Readonly<{
            cwd: string;
        }>,
    ): Promise<ComposerCommand[]>;
    /**
     * Runs one tool-free turn on `prompt` in a session that isn't saved, and resolves to the reply.
     * Uses a small model where the provider has one, else `model`.
     */
    generateTitle(
        params: Readonly<{
            cwd: string;
            /** Empty for the provider's default model. */
            model: string;
            prompt: string;
            /**
             * Replaces the environment the provider runs with, which also picks the login it runs with.
             * Unset inherits the server's.
             */
            env: Record<string, string> | undefined;
        }>,
    ): Promise<string>;
    /**
     * Runs one tiny turn on `model` at `speedTier` to see whether a session started with `env` gets
     * it. Unset for a provider whose speed tiers always work.
     */
    checkSpeedTier?:
        | ((
              params: Readonly<{
                  /** Empty for the provider's default model. */
                  model: string;
                  speedTier: string;
                  /** Replaces the environment the provider runs with. Unset inherits the server's. */
                  env: Record<string, string> | undefined;
              }>,
          ) => Promise<SpeedTierCheck>)
        | undefined;
    /**
     * Asks the provider's CLI in `cwd` whether a session started with `env` and `ownerEnv`, as
     * `start` takes them, would bill a plan or an API key. Unset when it can't tell.
     */
    readAuthBilling(
        params: Readonly<{
            cwd: string;
            env: Record<string, string> | undefined;
            ownerEnv: Readonly<Record<string, string>>;
        }>,
    ): Promise<AuthBilling | undefined>;
    /**
     * Copies a saved conversation into a new one that continues on its own, and resolves to the
     * copy's `providerSessionId`. Unset for a provider that can't, whose forked threads hand the
     * new session the conversation's messages instead.
     */
    forkSession?: ((providerSessionId: string) => Promise<string>) | undefined;
    start(
        params: Readonly<{
            cwd: string;
            /** Empty for the provider's default model. */
            model: string;
            /** Unset for the model's default effort. */
            effort: ReasoningEffort | undefined;
            /** The model's faster service tier, by its id. Unset for standard speed. */
            speedTier: string | undefined;
            /** Only Claude models that support it honor this. */
            isUltracodeEnabled: boolean;
            runtimeMode: RuntimeMode;
            /** Resumes this conversation when set. */
            providerSessionId: string | null;
            sink: ProviderSink;
            /** Where the session's agent calls Agent Storm's own tools. */
            agentTools: AgentToolConnection;
            /** Replaces the environment the provider runs with. Unset inherits the server's. */
            env: Record<string, string> | undefined;
            /**
             * The part of `env` the thread's owner plugin set. A provider that ignores its API key
             * variables logs in with the key from here, never from the folder's own variables.
             */
            ownerEnv: Readonly<Record<string, string>>;
            /**
             * Unset for a thread whose tools only its runtime mode and folder set. Each MCP server gets
             * its `env` from the thread's owner plugin.
             */
            tools:
                | Overwrite<
                      PluginThreadTools,
                      {
                          mcpServers: Record<
                              string,
                              PluginThreadTools['mcpServers'][string] & {
                                  env: Readonly<Record<string, string>>;
                              }
                          >;
                      }
                  >
                | undefined;
            processHost: ProviderProcessHost;
        }>,
    ): Promise<ProviderSession>;
}>;
