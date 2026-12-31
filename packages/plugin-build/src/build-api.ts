// cspell:words securestorage claudeai unpushed
import {
    AiProvider,
    buildPluginId,
    definePluginApi,
    type PublicUser,
    ReasoningEffort,
    RuntimeMode,
    ThreadOrigin,
    ThreadStatus,
    UserRole,
    ViewerFileStatus,
    ViewerFileType,
} from '@agent-storm/common';
import {
    AuthMethodColor,
    planLimitPointShape,
    planLimitsShape,
    UsageProvider,
} from '@agent-storm/plugin-usage/src/usage-api.js';
import {type Branded, selectFrom, type SelectFrom} from '@augment-vir/common';
import {
    defineShape,
    enumShape,
    nullableShape,
    optionalShape,
    pickShape,
    typedStringShape,
    unionShape,
} from 'object-shape-tester';

export {
    aiChatPaneId,
    aiChatTabLabel,
    AiProvider,
    buildPluginId,
    ReasoningEffort,
    RuntimeMode,
    ThreadOrigin,
    ThreadStatus,
} from '@agent-storm/common';

/** Whether a side chat's title is short enough to name its tab. */
export function isTabName(title: string) {
    return /^\s*\S+(?:\s+\S+)?\s*$/.test(title);
}

const threadScopePrefix = 'build:';

/** The pane group scope of a thread's own tabs and terminals. */
export function toThreadScope(threadId: string) {
    return `${threadScopePrefix}${threadId}`;
}

/** Reverses {@link toThreadScope}. Undefined for a scope that isn't a thread's. */
export function parseThreadScope(scope: string | undefined) {
    return scope?.startsWith(threadScopePrefix) ? scope.slice(threadScopePrefix.length) : undefined;
}

export const providerLabels: Record<AiProvider, string> = {
    [AiProvider.Claude]: 'Claude',
    [AiProvider.Codex]: 'Codex',
    [AiProvider.Antigravity]: 'Antigravity',
    [AiProvider.Custom]: 'Custom',
};

export const usageProviders: Readonly<Record<AiProvider, UsageProvider>> = {
    [AiProvider.Claude]: UsageProvider.Claude,
    [AiProvider.Codex]: UsageProvider.Codex,
    [AiProvider.Antigravity]: UsageProvider.Antigravity,
    [AiProvider.Custom]: UsageProvider.Custom,
};

/**
 * A provider the user added, which Codex runs against through a relay on the Agent Storm server.
 * Its auth methods are `AuthMethodKind.CustomApiKey` ones with its id.
 */
export const customProviderShape = defineShape({
    id: '',
    name: '',
    /**
     * Where its OpenAI-compatible API starts, such as `https://api.together.ai/v1`. Codex calls its
     * `/responses`.
     */
    baseUrl: '',
    /** What a thread's `model` holds to use each model it offers, the first being the default. */
    modelIds: [
        '',
    ],
    /** JSON of an object whose fields the relay adds to every JSON request body. Empty for none. */
    extraBodyJson: '',
    /** A PNG data URL of its logo, shown in the model picker. Unset for a generic server icon. */
    logoDataUrl: nullableShape(''),
    /** Its color in the Usage charts. Unset for one picked in turn. */
    color: nullableShape(enumShape(AuthMethodColor)),
});

export type CustomProvider = typeof customProviderShape.runtimeType;

/** The fields of a custom provider every account gets. Only admins, who edit them, get the rest. */
const customProviderSummarySelection = {
    id: true,
    name: true,
    modelIds: true,
    logoDataUrl: true,
    color: true,
} as const;

const customProviderSummaryShape = pickShape(customProviderShape, customProviderSummarySelection);

export type CustomProviderSummary = typeof customProviderSummaryShape.runtimeType;

/** Each custom provider whole for an admin or the server's own calls, else only its summary. */
export function selectVisibleCustomProviders({
    customProviders,
    user,
}: Readonly<{
    customProviders: ReadonlyArray<CustomProvider>;
    /** Undefined for the server's own calls. */
    user: Readonly<SelectFrom<PublicUser, {role: true}>> | undefined;
}>) {
    return customProviders.map((customProvider) => {
        return user && user.role !== UserRole.Admin
            ? selectFrom(customProvider, customProviderSummarySelection)
            : customProvider;
    });
}

/**
 * Whether the provider's threads each run on one of the user's custom providers, named by their
 * `customProviderId`, rather than on the provider itself.
 */
export const usesCustomProvider: Readonly<Record<AiProvider, boolean>> = {
    [AiProvider.Claude]: false,
    [AiProvider.Codex]: false,
    [AiProvider.Antigravity]: false,
    [AiProvider.Custom]: true,
};

/** A kind of saved credential a provider logs in with. */
export enum AuthMethodKind {
    ClaudeApiKey = 'claude-api-key',
    /**
     * A Claude config folder of its own signed in to a Claude plan. Threads use only its keychain
     * entry, keeping the rest of the user's Claude config.
     */
    ClaudePlan = 'claude-plan',
    CodexApiKey = 'codex-api-key',
    /** A Codex folder of its own signed in to a ChatGPT plan, sharing the rest of `~/.codex`. */
    CodexPlan = 'codex-plan',
    AntigravityApiKey = 'antigravity-api-key',
    AntigravityPlan = 'antigravity-plan',
    /** An API key of one custom provider, named by the method's `customProviderId`. */
    CustomApiKey = 'custom-api-key',
}

/**
 * Whether a provider bills a plan or an API key, as `AGENT_STORM_AUTH_KIND` tells the agent. Agents
 * in other repos match on these exact values.
 */
export enum AuthBilling {
    ClaudePlan = 'claude-plan',
    ClaudeApiKey = 'claude-api-key',
    CodexPlan = 'codex-plan',
    CodexApiKey = 'codex-api-key',
    AntigravityPlan = 'antigravity-plan',
    AntigravityApiKey = 'antigravity-api-key',
    CustomApiKey = 'custom-api-key',
}

export const authMethodKinds = {
    [AuthMethodKind.ClaudeApiKey]: {
        provider: AiProvider.Claude,
        label: 'API key',
        secretHint: 'An API key from the Claude Console, billed per token.',
        signIn: undefined,
        envName: 'ANTHROPIC_API_KEY',
        billing: AuthBilling.ClaudeApiKey,
        planUsage: undefined,
        keepsThreads: true,
    },
    [AuthMethodKind.ClaudePlan]: {
        provider: AiProvider.Claude,
        label: 'Plan login',
        secretHint: undefined,
        signIn: {
            buttonText: 'Sign in to Claude',
            hint: "Approve the sign-in on the page that just opened in your browser, and this finishes on its own. No page opened, or you're on another device? Open the link below, approve, and paste the code Claude shows.",
            codeLabel: 'Code from Claude',
        },
        /**
         * The secret is the path of the method's own Claude config folder, which names the keychain
         * entry Claude keeps its login in. Agent Storm copies the user's MCP logins into that
         * entry.
         */
        envName: 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
        billing: AuthBilling.ClaudePlan,
        planUsage: {
            spendsLogin: undefined,
        },
        keepsThreads: false,
    },
    [AuthMethodKind.CodexApiKey]: {
        provider: AiProvider.Codex,
        label: 'API key',
        secretHint: 'An API key from the OpenAI platform, billed per token.',
        signIn: undefined,
        /**
         * Codex reads `CODEX_API_KEY` first, so a thread's owner plugin that sets either variable
         * still outranks this.
         */
        envName: 'OPENAI_API_KEY',
        billing: AuthBilling.CodexApiKey,
        planUsage: undefined,
        keepsThreads: false,
    },
    [AuthMethodKind.CodexPlan]: {
        provider: AiProvider.Codex,
        label: 'Plan login',
        secretHint: undefined,
        signIn: {
            buttonText: 'Sign in to ChatGPT',
            hint: "Open the sign-in page and sign in to the plan's workspace. On this computer, sign-in finishes on its own. On another device, the last page won't load: paste its address here.",
            codeLabel: 'Address of the last page',
        },
        /** The secret is the path of the method's own Codex folder. */
        envName: 'CODEX_HOME',
        billing: AuthBilling.CodexPlan,
        planUsage: {
            spendsLogin(this: void) {
                return true;
            },
        },
        keepsThreads: false,
    },
    [AuthMethodKind.AntigravityApiKey]: {
        provider: AiProvider.Antigravity,
        label: 'API key',
        secretHint: 'An API key from Google AI Studio, billed per token.',
        signIn: undefined,
        envName: 'GEMINI_API_KEY',
        billing: AuthBilling.AntigravityApiKey,
        planUsage: undefined,
        keepsThreads: false,
    },
    [AuthMethodKind.AntigravityPlan]: {
        provider: AiProvider.Antigravity,
        label: 'Plan login',
        secretHint: undefined,
        signIn: {
            buttonText: 'Sign in to Google',
            hint: 'Open the sign-in page and sign in to the Google account with the plan. Paste the code the last page shows here.',
            codeLabel: 'Code from the last page',
        },
        /** The secret is the path of the method's own Gemini home, which keeps its login in a file. */
        envName: 'GEMINI_HOME',
        billing: AuthBilling.AntigravityPlan,
        planUsage: {
            /**
             * Antigravity meters its Claude and GPT models apart from Gemini's, so their quota
             * running out leaves the login usable.
             */
            spendsLogin(this: void, {windowId}: Readonly<{windowId: string}>) {
                return windowId.startsWith('gemini-');
            },
        },
        keepsThreads: false,
    },
    [AuthMethodKind.CustomApiKey]: {
        provider: AiProvider.Custom,
        label: 'API key',
        secretHint: "An API key from the custom provider, such as Together AI's, billed per token.",
        signIn: undefined,
        /**
         * Codex sends it to the relay, which forwards it to the custom provider. Codex reads the
         * variable as the custom model provider's `env_key`.
         */
        envName: 'AGENT_STORM_CUSTOM_PROVIDER_KEY',
        billing: AuthBilling.CustomApiKey,
        planUsage: undefined,
        keepsThreads: false,
    },
} as const satisfies Readonly<
    Record<
        AuthMethodKind,
        {
            provider: AiProvider;
            label: string;
            /** Where to get the secret, shown while adding one. Unset for a kind only sign-in adds. */
            secretHint: string | undefined;
            /** Set for a kind Agent Storm can sign in for. */
            signIn:
                | {
                      buttonText: string;
                      /** Shown while signing in. */
                      hint: string;
                      /** What the user pastes when sign-in can't finish on its own. */
                      codeLabel: string;
                  }
                | undefined;
            /** The provider's environment variable the secret goes in. */
            envName: string;
            billing: AuthBilling;
            /** Set for a kind the provider reports plan usage limits for. */
            planUsage:
                | {
                      /**
                       * Whether a usage window, once full, marks the whole login spent. Unset when only a turn
                       * that hits the limit marks it.
                       */
                      spendsLogin: ((window: Readonly<{windowId: string}>) => boolean) | undefined;
                  }
                | undefined;
            /**
             * Whether a thread that ran on this kind stays on that method. Anthropic refuses a conversation
             * from an API key's organization in any other organization.
             */
            keepsThreads: boolean;
        }
    >
>;

/** The setup steps the plugin adds, named as its server and browser parts both key them. */
export enum BuildOnboardingStep {
    AuthMethods = 'auth-methods',
    /** The model and auth method manual reviews and watch mode run on. */
    BackgroundAuth = 'background-auth',
}

/** How using one of a plan's free resets of its limits went. */
export enum PlanResetOutcome {
    /** The plan's limits were reset. */
    Reset = 'reset',
    /** None of the plan's limits were used, so there was nothing to reset. */
    NothingToReset = 'nothingToReset',
    /** The plan doesn't have that reset. */
    NoCredit = 'noCredit',
    AlreadyRedeemed = 'alreadyRedeemed',
}

/** A sidebar tab whose threads an auth method can log in. */
export enum AuthScope {
    Build = 'build',
    Review = 'review',
    Bots = 'bots',
}

export const authScopeLabels: Readonly<Record<AuthScope, string>> = {
    [AuthScope.Build]: 'Build',
    [AuthScope.Review]: 'Review',
    [AuthScope.Bots]: 'Bots',
};

/** Every AI Chat tab counts as Build's, whichever tab it's open in. */
export const authScopesByOrigin: Readonly<Record<ThreadOrigin, AuthScope>> = {
    [ThreadOrigin.User]: AuthScope.Build,
    [ThreadOrigin.SideChat]: AuthScope.Build,
    [ThreadOrigin.PaneChat]: AuthScope.Build,
    [ThreadOrigin.SelfImprove]: AuthScope.Build,
    [ThreadOrigin.Review]: AuthScope.Review,
    [ThreadOrigin.Watch]: AuthScope.Review,
    [ThreadOrigin.Bot]: AuthScope.Bots,
};

/** A saved credential, without its secret, which never leaves the server. */
export const authMethodShape = defineShape({
    id: '',
    name: '',
    kind: enumShape(AuthMethodKind),
    /** Unset shows it in the usual text color. */
    color: nullableShape(enumShape(AuthMethodColor)),
    /** The method on the same provider to use while this one's limit is reached. */
    fallbackAuthMethodId: nullableShape(''),
    /**
     * The tabs whose threads may log in with it. Unset for every tab. Elsewhere, it isn't offered,
     * and a thread or default that picked it falls through to the next default.
     */
    scopes: nullableShape([
        enumShape(AuthScope),
    ]),
    /**
     * Turned off without being deleted. Nothing offers it or logs in with it, and a thread or
     * default that picked it falls through to the next default.
     */
    isDisabled: nullableShape(false),
    /**
     * When this plan login's limit resets, in epoch milliseconds, while threads log in with its
     * fallback instead. Unset while its plan isn't spent.
     */
    planLimitResetsAt: nullableShape(0),
    /** The custom provider a `CustomApiKey` method logs in to. Unset for every other kind. */
    customProviderId: nullableShape(''),
    /**
     * Whether its account may handle restricted data, such as PHI, as
     * `AGENT_STORM_ALLOWS_RESTRICTED_DATA` tells the agent of a thread logging in with it.
     */
    allowsRestrictedData: nullableShape(false),
    /**
     * The provider refused the last login a thread made with it. Unset once a thread logs in with
     * it again or its secret is replaced.
     */
    isLoginRefused: nullableShape(false),
});

export type AuthMethod = typeof authMethodShape.runtimeType;

/** What one entry in a thread's timeline shows. */
export enum ThreadItemKind {
    UserMessage = 'userMessage',
    AssistantMessage = 'assistantMessage',
    Reasoning = 'reasoning',
    Command = 'command',
    FileChange = 'fileChange',
    /** Any other tool call (MCP, web search, sub-agents). */
    ToolCall = 'toolCall',
    Plan = 'plan',
    /** A note from the app itself, such as a move to a worktree or a provider error. */
    Notice = 'notice',
    /** The user's answers to questions the agent asked, each under its question. */
    QuestionAnswer = 'questionAnswer',
    /**
     * A command the user ran with a `!` message: the command line as its title, the output as its
     * text. The agent gets it with the thread's next message.
     */
    ShellCommand = 'shellCommand',
}

export enum ThreadItemStatus {
    InProgress = 'inProgress',
    Completed = 'completed',
    Failed = 'failed',
    Declined = 'declined',
}

/** What a pending request asks the user to allow. */
export enum ApprovalKind {
    Command = 'command',
    FileChange = 'fileChange',
    /** Any other tool or permission the provider asks for. */
    Permission = 'permission',
    /** The agent asks the user to pick from options or type their own answer. */
    Question = 'question',
}

export enum ApprovalDecision {
    Approve = 'approve',
    /** Approves this request and every later one like it for the rest of the session. */
    ApproveForSession = 'approveForSession',
    Decline = 'decline',
}

export const chatThreadIdShape = typedStringShape<Branded<string, 'model-Thread-field-id'>>();

export type ChatThreadId = typeof chatThreadIdShape.runtimeType;

export const sidebarThreadIdShape =
    typedStringShape<Branded<string, 'model-SidebarThread-field-id'>>();

export type SidebarThreadId = typeof sidebarThreadIdShape.runtimeType;

/** One AI chat. The sidebar's rows are {@link sidebarThreadShape} instead. */
export const threadShape = defineShape({
    id: chatThreadIdShape,
    /** The checkout the thread belongs to, which groups it in the sidebar. */
    repoPath: '',
    /** Where the provider runs: `repoPath`, or the worktree the thread moved to. */
    cwd: '',
    /** The worktree's branch once the thread has moved to one. */
    worktreeBranch: nullableShape(''),
    provider: enumShape(AiProvider),
    /** Empty for the provider's default model. */
    model: '',
    /** Unset for the model's default effort. */
    effort: nullableShape(enumShape(ReasoningEffort)),
    /** The id of the model's faster service tier the thread uses. Unset for standard speed. */
    speedTier: nullableShape(''),
    /** Keeps Claude's dynamic workflow orchestration on for every turn, at any effort. */
    isUltracodeEnabled: false,
    /** The custom provider a `custom` thread runs against. Unset for every other provider. */
    customProviderId: nullableShape(''),
    runtimeMode: enumShape(RuntimeMode),
    title: '',
    status: enumShape(ThreadStatus),
    /** The agent finished a reply since the thread was last on screen. */
    hasUnreadReply: false,
    /**
     * The user flagged the chat as a priority. A chat in a sidebar thread takes its priority from
     * the sidebar thread instead.
     */
    isPriority: false,
    /**
     * Every request the thread waits on is a question for the user rather than an action to
     * approve.
     */
    isAskingQuestion: false,
    /** Background tasks, such as sub-agents, the agent still waits on after its reply ended. */
    backgroundTaskCount: 0,
    origin: enumShape(ThreadOrigin),
    /** The PR a `Review` or `Watch` thread works on. */
    prUrl: nullableShape(''),
    /** The sidebar thread whose tabs hold this chat. Unset for standalone plugin or pane chats. */
    sidebarThreadId: nullableShape(sidebarThreadIdShape),
    /** Unset for the folder's default, then the global default. */
    authMethodId: nullableShape(''),
    /**
     * The Agent Storm account that started the thread, the only account besides an admin that sees
     * it. Unset for a thread an admin owns.
     */
    ownerUserId: nullableShape(''),
    /** Messages the user sent in the thread. */
    userMessageCount: 0,
    /**
     * Epoch milliseconds of the user's latest message, or the chat's creation time until it has
     * one. A sidebar thread is ordered within its folder by the latest among its chats.
     */
    lastUserMessageAt: 0,
    /** Epoch milliseconds. */
    createdAt: 0,
    /** Epoch milliseconds of the chat's latest activity. */
    updatedAt: 0,
    /** Epoch milliseconds of when the chat was archived. Unset while it's open. */
    archivedAt: nullableShape(0),
});

export type Thread = typeof threadShape.runtimeType;

/** A thread listed in Build's sidebar, holding one or more peer AI chats. */
export const sidebarThreadShape = defineShape({
    id: sidebarThreadIdShape,
    /** The main checkout the thread belongs to, which groups it in the sidebar. */
    repoPath: '',
    /** Where the thread's chats and shells run: `repoPath`, or the worktree it moved to. */
    cwd: '',
    /** The worktree's branch once the thread has moved to one. */
    worktreeBranch: nullableShape(''),
    title: '',
    /** The user flagged the thread as a priority in the sidebar. */
    isPriority: false,
    /**
     * The Agent Storm account that started the thread, the only account besides an admin that sees
     * it. Unset for a thread an admin owns.
     */
    ownerUserId: nullableShape(''),
    /** Epoch milliseconds. */
    createdAt: 0,
    /** Epoch milliseconds of the thread's latest activity. */
    updatedAt: 0,
    /** Epoch milliseconds of when the thread was archived. Unset while it's in the sidebar. */
    archivedAt: nullableShape(0),
});

export type SidebarThread = typeof sidebarThreadShape.runtimeType;

const sidebarThreadResponseShape = defineShape({
    sidebarThread: sidebarThreadShape,
});

/** Statuses of a thread that's mid-turn. */
export const busyThreadStatuses: Readonly<Record<ThreadStatus, boolean>> = {
    [ThreadStatus.Idle]: false,
    [ThreadStatus.Running]: true,
    [ThreadStatus.NeedsApproval]: true,
    [ThreadStatus.Failed]: false,
};

export const threadItemShape = defineShape({
    id: '',
    threadId: chatThreadIdShape,
    /** Groups the items one user message caused. */
    turnId: '',
    kind: enumShape(ThreadItemKind),
    status: enumShape(ThreadItemStatus),
    /** The item's one-line label: the command line, the file path, the tool name. */
    title: '',
    /**
     * The item's body: message Markdown, reasoning text, command output, a unified diff, or a
     * tool's input and result.
     */
    text: '',
    /** Absolute paths of the images the item shows, such as the screenshots a tool returned. */
    imagePaths: [
        '',
    ],
    /** Position in the thread's timeline. */
    order: 0,
    /** Epoch milliseconds. */
    createdAt: 0,
    /** Epoch milliseconds of the item's latest saved change. Streamed text doesn't change it. */
    updatedAt: 0,
});

export type ThreadItem = typeof threadItemShape.runtimeType;

export const userQuestionShape = defineShape({
    /** A few words naming the question. */
    header: '',
    question: '',
    /** Lets the user pick any number of options instead of exactly one. */
    isMultiSelect: false,
    options: [
        {
            label: '',
            description: '',
            /** Markdown to show under the option, such as a mockup or code. Empty for none. */
            preview: '',
        },
    ],
});

export type UserQuestion = typeof userQuestionShape.runtimeType;

export const approvalRequestShape = defineShape({
    id: '',
    threadId: chatThreadIdShape,
    kind: enumShape(ApprovalKind),
    /** What the provider wants to do, in one line: the command, the file, the tool name. */
    title: '',
    /** The full command, the unified diff, or the tool's input. */
    detail: '',
    /** Why the provider says it needs this, when it says. */
    reason: '',
    /** What a `Question` request asks. Empty for every other kind. */
    questions: [
        userQuestionShape,
    ],
    /** Epoch milliseconds. */
    createdAt: 0,
});

export type ApprovalRequest = typeof approvalRequestShape.runtimeType;

export const providerModelShape = defineShape({
    id: '',
    /** The provider's current target for this alias. A thread can pin it directly. */
    resolvedId: optionalShape('', {
        alsoUndefined: true,
    }),
    name: '',
    description: '',
    /** The model a thread with an empty `model` uses. */
    isDefault: false,
    /** An older version, which the picker hides behind "Show older models" until searched for. */
    isLegacy: false,
    /** Empty when the model has no effort setting. */
    supportedEfforts: [
        enumShape(ReasoningEffort),
    ],
    /** The effort the model uses when a thread sets none, when the provider says. */
    defaultEffort: nullableShape(enumShape(ReasoningEffort)),
    /** The faster service tiers the model offers besides standard speed. */
    speedTiers: [
        {
            /** What a thread's `speedTier` holds to use this tier. */
            id: '',
            name: '',
        },
    ],
    /** The model can run with a thread's `isUltracodeEnabled` on. */
    supportsUltracode: false,
});

export type ProviderModel = typeof providerModelShape.runtimeType;

/**
 * A provider refused one of its faster speed tiers to an auth method, until `expiresAt`, when the
 * next pick of that tier checks again.
 */
export const speedTierProblemShape = defineShape({
    provider: enumShape(AiProvider),
    authMethodId: '',
    speedTier: '',
    /** Why, worded for the user. */
    problem: '',
    /** In epoch milliseconds. */
    expiresAt: 0,
});

export type SpeedTierProblem = typeof speedTierProblemShape.runtimeType;

/** A provider's CLI has a newer version than the one Agent Storm runs. */
export const cliUpdateShape = defineShape({
    provider: enumShape(AiProvider),
    installedVersion: '',
    latestVersion: '',
    /** Whether `latestVersion` is installing now, whichever window started it. */
    isUpdating: false,
    /** Why the last update failed. Empty when it didn't. */
    errorMessage: '',
});

export type CliUpdate = typeof cliUpdateShape.runtimeType;

/** What typing a composer command's name does. */
export enum ComposerCommandKind {
    /** Runs as `/name` at the start of a message. */
    Command = 'command',
    /** Loads the skill's instructions, from `$name` anywhere in a message. */
    Skill = 'skill',
}

/** Where a composer command or skill is defined. */
export enum ComposerCommandSource {
    /** Ships with the provider's CLI. */
    BuiltIn = 'builtIn',
    /** Checked into the thread's checkout. */
    Repo = 'repo',
    /** Added by the user to their own config folder. */
    Personal = 'personal',
    /** Synced down from the user's provider account, such as the skills enabled on claude.ai. */
    Synced = 'synced',
    /** From an installed plugin. */
    Plugin = 'plugin',
    /** Ships with Agent Storm, which adds it to every thread. */
    AgentStorm = 'agentStorm',
    /** Anything else, such as an MCP server's prompt. */
    Other = 'other',
}

export const composerCommandShape = defineShape({
    /** What follows `/` or `$`. */
    name: '',
    description: '',
    /** What the command takes after its name, such as `<file>`. Empty for nothing. */
    argumentHint: '',
    kind: enumShape(ComposerCommandKind),
    source: enumShape(ComposerCommandSource),
});

export type ComposerCommand = typeof composerCommandShape.runtimeType;

/** A file or folder that an `@` path in the composer can name. */
export const composerPathEntryShape = defineShape({
    name: '',
    /** Also set for a symlink to a folder. */
    isFolder: false,
});

export type ComposerPathEntry = typeof composerPathEntryShape.runtimeType;

/** Whether an MCP server's tools reach the agent. */
export enum McpServerState {
    Connected = 'connected',
    /** Still connecting. */
    Pending = 'pending',
    Failed = 'failed',
    /** The user has to sign in to the server before it connects. */
    NeedsAuth = 'needsAuth',
    Disabled = 'disabled',
}

export const mcpServerShape = defineShape({
    name: '',
    state: enumShape(McpServerState),
    /** Why the server failed to connect. Empty otherwise. */
    error: '',
    /** Where the server is configured, such as `user`, `project`, or `claudeai`. */
    scope: '',
    /** The tools the server gives the agent while connected. */
    toolCount: 0,
    /** Whether the server signs in with OAuth, so the user can sign in to it again at any time. */
    isSignInSupported: false,
    /** Whether the user added the server in Agent Storm, so they can remove it there too. */
    isRemovable: false,
});

export type McpServer = typeof mcpServerShape.runtimeType;

/**
 * Whose MCP servers a call reads or changes: a thread's, or, before a new thread exists, those its
 * provider sees in a folder.
 */
const mcpTargetShape = defineShape(
    unionShape(
        {
            threadId: chatThreadIdShape,
        },
        {
            provider: enumShape(AiProvider),
            folder: '',
        },
    ),
);

export type McpTarget = typeof mcpTargetShape.runtimeType;

/** Tells two targets apart, such as to key what is kept per target. */
export function findMcpTargetKey(target: Readonly<McpTarget>) {
    return 'threadId' in target ? target.threadId : `${target.provider}:${target.folder}`;
}

export function isFolderMcpTargetKey(key: string) {
    /** Thread ids are generated by `cuid(2)`, which never contains the `:` in a folder's key. */
    return key.includes(':');
}

const mcpServersResponseShape = defineShape({
    servers: [
        mcpServerShape,
    ],
    /** Why the requested change failed, which leaves `servers` as they were. Empty on success. */
    error: '',
});

const mcpSignInResponseShape = defineShape({
    servers: [
        mcpServerShape,
    ],
    /** Why the sign-in couldn't start. Empty on success. */
    error: '',
    authUrl: '',
    /**
     * Whether the sign-in page redirects to a localhost address on the server's machine, which a
     * browser on another device can't reach. Passing that address to `submitMcpSignInCallback`
     * finishes the sign-in instead.
     */
    isCallbackExpected: false,
});

export const threadRequestShape = defineShape({
    threadId: chatThreadIdShape,
});

export const sidebarThreadRequestShape = defineShape({
    sidebarThreadId: sidebarThreadIdShape,
});

const okResponseShape = defineShape({
    ok: true,
});

const threadResponseShape = defineShape({
    thread: threadShape,
});

const threadPageRequestShape = defineShape({
    threadId: chatThreadIdShape,
    /**
     * Sends only the latest items: at least this many, back to the user message that starts their
     * turn. Unset sends all of them.
     */
    itemLimit: nullableShape(0),
    /** Leaves out the item at this `order` and every later one. */
    beforeOrder: nullableShape(0),
});

const readThreadResponseShape = defineShape({
    thread: threadShape,
    /** In ascending timeline order. */
    items: [
        threadItemShape,
    ],
    requests: [
        approvalRequestShape,
    ],
    /** Whether the thread has items before the sent ones, which `itemLimit` left out. */
    hasEarlierItems: false,
});

const authMethodsResponseShape = defineShape({
    authMethods: [
        authMethodShape,
    ],
});

const customProvidersResponseShape = defineShape({
    customProviders: [
        unionShape(customProviderShape, customProviderSummaryShape),
    ],
});

const speedTierProblemsResponseShape = defineShape({
    speedTierProblems: [
        speedTierProblemShape,
    ],
});

const cliUpdatesResponseShape = defineShape({
    cliUpdates: [
        cliUpdateShape,
    ],
});

/** The Build plugin's calls into its server part, and the events it pushes back. */
export const buildApi = definePluginApi({
    pluginId: buildPluginId,
    calls: {
        /** Every sidebar thread and chat that isn't archived, latest activity first. */
        listThreads: {
            requestShape: defineShape({}),
            responseShape: defineShape({
                threads: [
                    sidebarThreadShape,
                ],
                /** Every active AI chat belonging to a sidebar thread. */
                chats: [
                    threadShape,
                ],
                /** Every active standalone chat not belonging to a sidebar thread. */
                paneThreads: [
                    threadShape,
                ],
            }),
        },
        /**
         * One page of archived threads, most recently archived first. Every word of `searchQuery`
         * must appear, case-insensitively, in the thread's title or in one of the keywords its
         * agent attached.
         */
        listArchivedThreads: {
            requestShape: defineShape({
                searchQuery: '',
                /** Only threads from this folder. Unset for every folder. */
                folder: nullableShape(''),
                /** The last thread of the previous page. Unset for the first page. */
                afterThreadId: nullableShape(sidebarThreadIdShape),
            }),
            responseShape: defineShape({
                threads: [
                    {
                        thread: sidebarThreadShape,
                        /** The latest chat's id, used to preview the thread. */
                        previewChatId: nullableShape(chatThreadIdShape),
                        /** The thread's keywords that contain a word of `searchQuery`. */
                        matchedKeywords: [
                            '',
                        ],
                    },
                ],
                hasMore: false,
            }),
        },
        /**
         * Brings an archived thread back to the sidebar. When archiving deleted its worktree, first
         * checks the thread's branch out into a new worktree.
         */
        unarchiveSidebarThread: {
            requestShape: sidebarThreadRequestShape,
            responseShape: defineShape({
                sidebarThread: sidebarThreadShape,
                chats: [
                    threadShape,
                ],
            }),
        },
        /**
         * The models the provider offers, as its CLI lists them while logged in with the auth
         * method. A custom provider's are the ones the user listed, named as its `/models` names
         * them for the auth method's API key.
         */
        listModels: {
            requestShape: defineShape({
                provider: enumShape(AiProvider),
                /** Unset for the server's own login. Required for a custom provider. */
                authMethodId: optionalShape('', {
                    alsoUndefined: true,
                }),
                customProviderId: nullableShape(''),
            }),
            responseShape: defineShape({
                models: [
                    providerModelShape,
                ],
            }),
        },
        /** The providers whose CLI has a newer version. */
        listCliUpdates: {
            requestShape: defineShape({}),
            responseShape: cliUpdatesResponseShape,
        },
        /**
         * Starts updating the provider's CLI and answers before it finishes. `cliUpdatesChanged`
         * reports the update starting and ending, and `modelsChanged` the models the new CLI lists.
         * Does nothing while that CLI is already updating.
         */
        runCliUpdate: {
            requestShape: defineShape({
                provider: enumShape(AiProvider),
            }),
            responseShape: okResponseShape,
        },
        /** The commands and skills a thread of `provider` running in `folder` can use. */
        listCommands: {
            requestShape: defineShape({
                provider: enumShape(AiProvider),
                folder: '',
            }),
            responseShape: defineShape({
                commands: [
                    composerCommandShape,
                ],
            }),
        },
        /**
         * The files and folders in `path`, for the composer's `@` menu. A relative `path` starts
         * from `folder`, and a leading `~` is the home folder. Empty when `path` can't be read, or
         * is outside the `composerPathRoot` setting's folder and isn't inside a `folder` the
         * sidebar lists.
         */
        listPathEntries: {
            requestShape: defineShape({
                folder: '',
                path: '',
            }),
            responseShape: defineShape({
                entries: [
                    composerPathEntryShape,
                ],
            }),
        },
        /**
         * The MCP servers the target's agent sees, from its thread's running session. Without one,
         * from a short-lived session in its folder that waits for its servers to connect.
         */
        listMcpServers: {
            requestShape: defineShape({
                target: mcpTargetShape,
                /**
                 * Also connects servers added to the config since the running session started,
                 * which costs starting a short-lived CLI process.
                 */
                isNewServerLoadEnabled: false,
            }),
            responseShape: mcpServersResponseShape,
        },
        /**
         * Turns an MCP server on or off for the target's session. Claude Code also saves it for the
         * folder, so later sessions there start with it the same way.
         */
        setMcpServerEnabled: {
            requestShape: defineShape({
                target: mcpTargetShape,
                serverName: '',
                isEnabled: false,
            }),
            responseShape: mcpServersResponseShape,
        },
        /** Connects an MCP server again, such as after it failed or the user signed in to it. */
        reconnectMcpServer: {
            requestShape: defineShape({
                target: mcpTargetShape,
                serverName: '',
            }),
            responseShape: mcpServersResponseShape,
        },
        /**
         * Starts signing in to an MCP server. The user finishes at `authUrl`, then the session that
         * started the sign-in connects the server itself. `authUrl` is empty when the server needed
         * no sign-in.
         */
        signInMcpServer: {
            requestShape: defineShape({
                target: mcpTargetShape,
                serverName: '',
                /**
                 * Forgets the server's saved sign-in first, so the user signs in again even while
                 * it still works.
                 */
                isSignInForced: false,
            }),
            responseShape: mcpSignInResponseShape,
        },
        /**
         * Adds a remote MCP server that signs in with OAuth to the ones Agent Storm signs in to for
         * every chat, then starts signing in to it as `signInMcpServer` does.
         */
        addMcpServer: {
            isAdminOnly: true,
            requestShape: defineShape({
                target: mcpTargetShape,
                serverName: '',
                serverUrl: '',
            }),
            responseShape: mcpSignInResponseShape,
        },
        /** Removes a server `addMcpServer` added, from every chat. */
        removeMcpServer: {
            isAdminOnly: true,
            requestShape: defineShape({
                target: mcpTargetShape,
                serverName: '',
            }),
            responseShape: mcpServersResponseShape,
        },
        /**
         * Finishes an MCP server's sign-in with the localhost address its sign-in page redirected
         * to.
         */
        submitMcpSignInCallback: {
            requestShape: defineShape({
                target: mcpTargetShape,
                serverName: '',
                callbackUrl: '',
            }),
            responseShape: mcpServersResponseShape,
        },
        /** Starts a thread in the checkout and sends its first message or runs its shell command. */
        createThread: {
            requestShape: defineShape({
                /**
                 * Lets the caller show the thread before the reply arrives. The server picks one
                 * when unset.
                 */
                id: nullableShape(chatThreadIdShape),
                folder: '',
                provider: enumShape(AiProvider),
                model: '',
                effort: nullableShape(enumShape(ReasoningEffort)),
                speedTier: nullableShape(''),
                isUltracodeEnabled: optionalShape(false, {
                    alsoUndefined: true,
                }),
                /** As on {@link threadShape}. */
                customProviderId: nullableShape(''),
                runtimeMode: enumShape(RuntimeMode),
                text: '',
                /**
                 * Runs in the new thread, as `runShellCommand` does, instead of sending `text` to
                 * the provider. `text` still titles the thread.
                 */
                shellCommand: nullableShape(''),
                /**
                 * Kept as the thread's title, like a rename, instead of one generated from `text`.
                 * Blank to generate one.
                 */
                title: nullableShape(''),
                /**
                 * Moves the thread into a new worktree, as `moveToWorktree` does, before sending
                 * `text`.
                 */
                isInWorktree: false,
                /**
                 * With `isInWorktree`, names the new worktree's folder and branch instead of a name
                 * made from the thread's title.
                 */
                branchName: nullableShape(''),
                /**
                 * With `isInWorktree`, sends `text` to Agent Storm's `open-worktree` skill, which
                 * does the work and opens a PR, instead of as it is.
                 */
                isOpenWorktreeSkillUsed: nullableShape(false),
                /**
                 * Waits for the worktree and the provider's start before replying, so the returned
                 * thread shows whether starting failed. Otherwise replies as soon as the thread and
                 * its first message are saved.
                 */
                isStartAwaited: nullableShape(false),
                /**
                 * Starts a peer AI chat inside this sidebar thread's tabs instead of creating a new
                 * sidebar thread. With `isSidebarThread`, it is instead the caller-chosen id of the
                 * new sidebar thread.
                 */
                sidebarThreadId: nullableShape(sidebarThreadIdShape),
                /**
                 * Creates a new sidebar thread and starts its first chat. Otherwise, without
                 * `sidebarThreadId`, starts a hidden `ThreadOrigin.PaneChat` chat.
                 */
                isSidebarThread: nullableShape(false),
                /** Starts the thread flagged as a priority, as `setSidebarThreadPriority` would. */
                isPriority: nullableShape(false),
                /** As `setThreadAuthMethod` sets it. */
                authMethodId: nullableShape(''),
            }),
            responseShape: defineShape({
                thread: threadShape,
                /** Set when creating this chat also created a new sidebar thread. */
                sidebarThread: optionalShape(sidebarThreadShape, {
                    alsoUndefined: true,
                }),
            }),
        },
        readThread: {
            requestShape: threadPageRequestShape,
            responseShape: readThreadResponseShape,
        },
        readThreadItems: {
            requestShape: threadPageRequestShape,
            responseShape: pickShape(readThreadResponseShape, {
                items: true,
                hasEarlierItems: true,
            }),
        },
        /** Saves a file dropped onto a chat, so a message can name its path for the agent to read. */
        uploadFile: {
            requestShape: defineShape({
                filename: '',
                dataBase64: '',
            }),
            responseShape: defineShape({
                path: '',
            }),
        },
        /**
         * Adds to the end of a file saved by `uploadFile`, for a file too large to send in one
         * request.
         */
        appendUpload: {
            requestShape: defineShape({
                uploadPath: '',
                dataBase64: '',
            }),
            responseShape: defineShape({}),
        },
        /** Reads back a file saved by `uploadFile`, to preview it in a sent message. */
        readUpload: {
            requestShape: defineShape({
                uploadPath: '',
                isTextPreview: optionalShape(false, {
                    alsoUndefined: true,
                }),
            }),
            responseShape: defineShape({
                dataBase64: '',
            }),
        },
        /**
         * Reads an image file for the chat to show, from an absolute path. Rejects anything but an
         * image file. A member can read only uploads and images inside their folders.
         */
        readImage: {
            requestShape: defineShape({
                imagePath: '',
            }),
            responseShape: defineShape({
                mimeType: '',
                dataBase64: '',
            }),
        },
        /** Sends a message. Starts the provider again first if it isn't running. */
        sendMessage: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                text: '',
            }),
            responseShape: okResponseShape,
        },
        /**
         * Runs a shell command in the thread's folder, like a `!` line in Claude Code. Its output
         * streams into the thread, and the agent gets it with the thread's next message. Resolves
         * once the command starts.
         */
        runShellCommand: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                command: '',
            }),
            responseShape: okResponseShape,
        },
        /** Stops the running turn, declining every pending request. */
        interrupt: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                /**
                 * Also removes the thread's newest user message when the user sent it moments ago,
                 * so they can edit and send it again. The thread's next message tells the agent to
                 * disregard it.
                 */
                withdrawRecentMessage: nullableShape(false),
            }),
            responseShape: defineShape({
                ok: true,
                /**
                 * The text of the message `withdrawRecentMessage` removed. Empty when it removed
                 * none.
                 */
                withdrawnText: '',
            }),
        },
        /**
         * Stops the thread's AI process, ending any running turn, so the thread's next message
         * starts a new one.
         */
        restartThread: {
            requestShape: threadRequestShape,
            responseShape: okResponseShape,
        },
        /**
         * Copies a thread, its finished timeline items included, into a new thread that continues
         * the conversation on its own. A running original keeps working. The copy is a
         * `ThreadOrigin.User` chat in the tabs of the thread that holds the original, or a
         * `ThreadOrigin.PaneChat` beside an original outside Build's threads.
         */
        forkThread: {
            requestShape: threadRequestShape,
            responseShape: threadResponseShape,
        },
        resolveRequest: {
            requestShape: defineShape({
                requestId: '',
                decision: enumShape(ApprovalDecision),
                /** One answer per question, in order, when approving a `Question` request. */
                answers: [
                    '',
                ],
            }),
            responseShape: okResponseShape,
        },
        /**
         * Creates a worktree of the thread's checkout, runs the post-worktree command there, and
         * resumes the thread in it.
         */
        moveToWorktree: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                /**
                 * A worktree of the same repo to branch from instead of the thread's checkout, so
                 * the new branch stacks on that worktree's branch.
                 */
                folder: nullableShape(''),
                /** Names the new worktree's folder and branch instead of a name made from the title. */
                branchName: nullableShape(''),
            }),
            responseShape: threadResponseShape,
        },
        /**
         * Moves a thread outside any worktree, with its AI Chat tabs, into a worktree that already
         * exists directly inside its repo folder, such as one made outside Agent Storm. A thread
         * mid-turn finishes that turn in its old folder.
         */
        moveToExistingWorktree: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                folder: '',
            }),
            responseShape: threadResponseShape,
        },
        /**
         * Uses `provider`, `customProviderId`, `model`, `effort`, `speedTier`, and
         * `isUltracodeEnabled` from the thread's next message on. A missing `effort` is the model's
         * default, a missing `speedTier` is standard speed, and a missing `isUltracodeEnabled` is
         * off. A new provider gets the thread's earlier messages with that next message. While the
         * thread runs, a new provider instead stops the current one and continues its turn.
         */
        setThreadModel: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                provider: enumShape(AiProvider),
                /** As on {@link threadShape}. */
                customProviderId: nullableShape(''),
                model: '',
                effort: nullableShape(enumShape(ReasoningEffort)),
                speedTier: nullableShape(''),
                isUltracodeEnabled: optionalShape(false, {
                    alsoUndefined: true,
                }),
            }),
            responseShape: threadResponseShape,
        },
        /**
         * Switches the credential the thread's provider logs in with. The provider restarts with it
         * and resumes the conversation at the next message, or at the next turn when the thread is
         * mid-turn.
         */
        setThreadAuthMethod: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                /** Unset for the folder's default, then the global default. */
                authMethodId: nullableShape(''),
            }),
            responseShape: threadResponseShape,
        },
        listAuthMethods: {
            requestShape: defineShape({}),
            responseShape: authMethodsResponseShape,
        },
        /** Only admins get each one whole. Everyone else gets its `CustomProviderSummary`. */
        listCustomProviders: {
            requestShape: defineShape({}),
            responseShape: customProvidersResponseShape,
        },
        /**
         * `extraBodyJson` must be empty or a JSON object, and `logoDataUrl` empty or a small PNG
         * data URL.
         */
        addCustomProvider: {
            isAdminOnly: true,
            requestShape: pickShape(customProviderShape, {
                name: true,
                baseUrl: true,
                modelIds: true,
                extraBodyJson: true,
                logoDataUrl: true,
                color: true,
            }),
            responseShape: defineShape({
                customProvider: customProviderShape,
            }),
        },
        /** Replaces everything but the id. Its fields must be valid as `addCustomProvider`'s. */
        updateCustomProvider: {
            isAdminOnly: true,
            requestShape: customProviderShape,
            responseShape: okResponseShape,
        },
        /** Also deletes its auth methods. Its threads fail until they switch to another provider. */
        deleteCustomProvider: {
            isAdminOnly: true,
            requestShape: defineShape({
                id: '',
            }),
            responseShape: okResponseShape,
        },
        /** Leaves out the ones past their `expiresAt`. */
        listSpeedTierProblems: {
            requestShape: defineShape({}),
            responseShape: speedTierProblemsResponseShape,
        },
        /**
         * Asks the provider whether the auth method can use the model's faster speed tier, with a
         * tiny turn that spends a fraction of a cent. Saves a refusal that lasts until the account
         * changes, and forgets a saved one once the tier works. `problem` is empty when the tier
         * works.
         */
        checkSpeedTier: {
            requestShape: defineShape({
                provider: enumShape(AiProvider),
                authMethodId: '',
                /** Empty for the provider's default model. */
                model: '',
                speedTier: '',
                /** The thread whose chat history shows why the tier was refused or the check failed. */
                threadId: nullableShape(chatThreadIdShape),
            }),
            responseShape: defineShape({
                problem: '',
            }),
        },
        addAuthMethod: {
            isAdminOnly: true,
            requestShape: defineShape({
                name: '',
                kind: enumShape(AuthMethodKind),
                secret: '',
                /** As on {@link authMethodShape}. */
                color: nullableShape(enumShape(AuthMethodColor)),
                /** As on {@link authMethodShape}. */
                fallbackAuthMethodId: nullableShape(''),
                /** As on {@link authMethodShape}. Every tab saves as unset. */
                scopes: nullableShape([
                    enumShape(AuthScope),
                ]),
                /** As on {@link authMethodShape}. Required for a `CustomApiKey` method. */
                customProviderId: nullableShape(''),
                /** As on {@link authMethodShape}. */
                allowsRestrictedData: nullableShape(false),
            }),
            responseShape: defineShape({
                authMethod: authMethodShape,
            }),
        },
        /**
         * Renames an auth method and sets its color, fallback, scopes, whether it's disabled, and
         * whether it allows restricted data, unset for none (every tab for scopes, enabled for
         * `isDisabled`), and replaces its secret when `secret` or `planSignInSessionId` is set.
         */
        updateAuthMethod: {
            isAdminOnly: true,
            requestShape: defineShape({
                id: '',
                name: '',
                secret: nullableShape(''),
                /** A finished `startPlanSignIn` of the method's kind, whose login replaces its own. */
                planSignInSessionId: nullableShape(''),
                /** As on {@link authMethodShape}. */
                color: nullableShape(enumShape(AuthMethodColor)),
                /** As on {@link authMethodShape}. */
                fallbackAuthMethodId: nullableShape(''),
                /** As on {@link authMethodShape}. Every tab saves as unset. */
                scopes: nullableShape([
                    enumShape(AuthScope),
                ]),
                /** As on {@link authMethodShape}. */
                isDisabled: nullableShape(false),
                /** As on {@link authMethodShape}. */
                allowsRestrictedData: nullableShape(false),
            }),
            responseShape: okResponseShape,
        },
        /**
         * A saved plan login's plan usage. Answers from the latest reading while it is a few
         * minutes old, and otherwise reads it again, which spends one token of a Claude plan.
         */
        readAuthPlanLimits: {
            requestShape: defineShape({
                authMethodId: '',
            }),
            responseShape: planLimitsShape,
        },
        /**
         * A saved plan login's plan usage readings since `since`, oldest first. Empty while the
         * Usage plugin, which keeps them, is off.
         */
        readAuthPlanLimitHistory: {
            requestShape: defineShape({
                authMethodId: '',
                /** Epoch milliseconds. */
                since: 0,
            }),
            responseShape: defineShape({
                points: [
                    planLimitPointShape,
                ],
            }),
        },
        /**
         * Uses one of a saved plan login's free resets of its plan limits, by the `id` its
         * `resetCredits` list it under, then reads its plan usage again.
         */
        redeemAuthPlanResetCredit: {
            isAdminOnly: true,
            requestShape: defineShape({
                authMethodId: '',
                creditId: '',
            }),
            responseShape: defineShape({
                outcome: enumShape(PlanResetOutcome),
            }),
        },
        /** Threads and defaults that used it fall back to the next default. */
        deleteAuthMethod: {
            isAdminOnly: true,
            requestShape: defineShape({
                id: '',
            }),
            responseShape: okResponseShape,
        },
        /**
         * Signs in for an auth method of a kind with `signIn` set. The user signs in at
         * `signInUrl`, `planSignInDone` says how sign-in ended, and `addPlanSignIn` saves it as a
         * new method or `updateAuthMethod` swaps it in for a saved one's login. The secret never
         * leaves the server.
         */
        startPlanSignIn: {
            isAdminOnly: true,
            requestShape: defineShape({
                kind: enumShape(AuthMethodKind),
            }),
            responseShape: defineShape({
                sessionId: '',
                signInUrl: '',
            }),
        },
        /** Passes on what the user pastes when sign-in can't finish on its own. */
        sendPlanSignInCode: {
            isAdminOnly: true,
            requestShape: defineShape({
                sessionId: '',
                code: '',
            }),
            responseShape: okResponseShape,
        },
        /** Saves a finished sign-in as a new auth method. */
        addPlanSignIn: {
            isAdminOnly: true,
            requestShape: defineShape({
                sessionId: '',
                name: '',
                /** As on {@link authMethodShape}. */
                color: nullableShape(enumShape(AuthMethodColor)),
                /** As on {@link authMethodShape}. */
                fallbackAuthMethodId: nullableShape(''),
                /** As on {@link authMethodShape}. Every tab saves as unset. */
                scopes: nullableShape([
                    enumShape(AuthScope),
                ]),
                /** As on {@link authMethodShape}. */
                allowsRestrictedData: nullableShape(false),
            }),
            responseShape: defineShape({
                authMethod: authMethodShape,
            }),
        },
        /** Stops a sign-in, or drops a finished one's unsaved secret, without a `planSignInDone`. */
        cancelPlanSignIn: {
            isAdminOnly: true,
            requestShape: defineShape({
                sessionId: '',
            }),
            responseShape: okResponseShape,
        },
        /**
         * Claude uses the new mode right away, even mid-turn. Codex uses it from the thread's next
         * message on.
         */
        setThreadRuntimeMode: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                runtimeMode: enumShape(RuntimeMode),
            }),
            responseShape: threadResponseShape,
        },
        renameThread: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                title: '',
            }),
            responseShape: threadResponseShape,
        },
        renameSidebarThread: {
            requestShape: defineShape({
                sidebarThreadId: sidebarThreadIdShape,
                title: '',
            }),
            responseShape: sidebarThreadResponseShape,
        },
        /** Sets the sidebar thread's `isPriority` without moving it in the sidebar's order. */
        setSidebarThreadPriority: {
            requestShape: defineShape({
                sidebarThreadId: sidebarThreadIdShape,
                isPriority: false,
            }),
            responseShape: sidebarThreadResponseShape,
        },
        /** Clears the chat's `hasUnreadReply` without moving it in the sidebar's order. */
        markThreadRead: {
            requestShape: threadRequestShape,
            responseShape: okResponseShape,
        },
        /** Sets the chat's `hasUnreadReply` without moving it in the sidebar's order. */
        markThreadUnread: {
            requestShape: threadRequestShape,
            responseShape: threadResponseShape,
        },
        /** What deleting the thread's worktree would lose, read from git at the time of the call. */
        readWorktreeChanges: {
            requestShape: defineShape({
                threadId: unionShape(chatThreadIdShape, sidebarThreadIdShape),
            }),
            responseShape: defineShape({
                hasUncommittedChanges: false,
                /** Commits on the branch that no other branch or remote has. */
                branchCommitCount: 0,
                /** Commits on the branch that no remote has. */
                unpushedCommitCount: 0,
            }),
        },
        /** Stops a single chat and hides it from its thread's tabs. */
        archiveThread: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
            }),
            responseShape: okResponseShape,
        },
        /** Stops a sidebar thread and all of its chats, and hides it from the sidebar. */
        archiveSidebarThread: {
            requestShape: defineShape({
                sidebarThreadId: sidebarThreadIdShape,
                /**
                 * Also deletes the thread's worktree folder, uncommitted changes included, when the
                 * thread made that worktree itself and no other thread works in it. Its branch
                 * stays.
                 */
                deleteWorktree: optionalShape(false, {
                    alsoUndefined: true,
                }),
            }),
            responseShape: okResponseShape,
        },
        /**
         * Starts a voice call with OpenAI's realtime model, which controls Agent Storm through its
         * own tools. Takes the browser's WebRTC offer and returns the answer that connects its
         * audio straight to OpenAI. The server keeps its own connection to the call to run the
         * tools.
         */
        startVoiceCall: {
            requestShape: defineShape({
                sdpOffer: '',
            }),
            responseShape: defineShape({
                callId: '',
                sdpAnswer: '',
            }),
        },
        /** Hangs up a voice call from `startVoiceCall`. Does nothing for a call that already ended. */
        endVoiceCall: {
            requestShape: defineShape({
                callId: '',
            }),
            responseShape: okResponseShape,
        },
        /** Reads one file for a Viewer tab, or says why it can't be shown. */
        readViewerFile: {
            requestShape: defineShape({
                /** The tab's folder, which a relative `path` resolves against. */
                folder: '',
                /** Relative to `folder`, absolute, or starting with `~/`. */
                path: '',
                /** The `modifiedAtMs` the caller already shows. 0 asks for the content regardless. */
                knownModifiedAtMs: 0,
            }),
            responseShape: defineShape({
                status: enumShape(ViewerFileStatus),
                resolvedPath: '',
                /** The last segment of `resolvedPath`. */
                fileName: '',
                fileType: nullableShape(enumShape(ViewerFileType)),
                mimeType: '',
                /** The file's modified time in whole milliseconds. 0 when the file can't be read. */
                modifiedAtMs: 0,
                /** The file's bytes, base64-encoded. Empty unless `status` is `Loaded`. */
                contentBase64: '',
                /**
                 * The URL path a loaded HTML file's frame loads it from, where its relative links
                 * reach the files in its folder and beneath it. Empty otherwise.
                 */
                pageUrl: '',
            }),
        },
        /** Shows a Viewer tab's file in the server machine's file manager. */
        revealViewerFile: {
            requestShape: defineShape({
                /** The tab's folder, which a relative `path` resolves against. */
                folder: '',
                /** Relative to `folder`, absolute, or starting with `~/`. */
                path: '',
            }),
            responseShape: okResponseShape,
        },
        /** Shows a file in a Viewer tab beside a thread's chat, as its agent's `show_file` does. */
        showThreadFile: {
            requestShape: defineShape({
                threadId: chatThreadIdShape,
                /** The thread's folder, which a relative `path` resolves against. */
                folder: '',
                /** Relative to `folder`, absolute, or starting with `~/`. */
                path: '',
            }),
            responseShape: okResponseShape,
        },
    },
    events: {
        /** A thread was created, renamed, or changed status or folder. */
        threadChanged: threadShape,
        threadArchived: threadRequestShape,
        /** Items were added or replaced in a thread. */
        itemsChanged: defineShape({
            threadId: chatThreadIdShape,
            items: [
                threadItemShape,
            ],
        }),
        /** Items were removed from a thread, as when the user withdraws a message. */
        itemsRemoved: defineShape({
            threadId: chatThreadIdShape,
            itemIds: [
                '',
            ],
        }),
        /** Streamed text to append to an in-progress item's `text`. */
        itemDelta: defineShape({
            threadId: chatThreadIdShape,
            itemId: '',
            delta: '',
        }),
        /** A thread's full set of pending requests, after any was added or answered. */
        requestsChanged: defineShape({
            threadId: chatThreadIdShape,
            requests: [
                approvalRequestShape,
            ],
        }),
        /** A voice call's model ran one of its tools. */
        voiceToolRun: defineShape({
            callId: '',
            toolName: '',
            /** What the tool did, for the user to read. */
            summary: '',
            /** The thread the tool acted on. Empty for none. */
            threadId: '',
            /** Why the tool failed. Empty on success. */
            error: '',
        }),
        /** A voice call's model asked the window that started the call to show a thread. */
        voiceOpenThread: defineShape({
            callId: '',
            threadId: '',
        }),
        /** An auth method was added, changed, or deleted. */
        authMethodsChanged: authMethodsResponseShape,
        /**
         * A custom provider was added, changed, or deleted. Carries no list, as admins see more of
         * each than everyone else does: call `listCustomProviders` again.
         */
        customProvidersChanged: defineShape({}),
        /** A speed tier problem was saved or forgotten. */
        speedTierProblemsChanged: speedTierProblemsResponseShape,
        /** A CLI update started or ended. */
        cliUpdatesChanged: cliUpdatesResponseShape,
        /** A provider's models were listed again for an auth method, as after its CLI updated. */
        modelsChanged: defineShape({
            provider: enumShape(AiProvider),
            /** Unset for the server's own login. */
            authMethodId: optionalShape('', {
                alsoUndefined: true,
            }),
            models: [
                providerModelShape,
            ],
        }),
        /** A saved plan login's plan usage was read. */
        authPlanLimitsChanged: defineShape({
            authMethodId: '',
            planLimits: planLimitsShape,
        }),
        /** A `startPlanSignIn` sign-in finished, ready for `addPlanSignIn`, or failed. */
        planSignInDone: defineShape({
            sessionId: '',
            /** Empty on success. */
            errorMessage: '',
        }),
        /** A sidebar thread was created or updated. */
        sidebarThreadChanged: sidebarThreadShape,
        /** A sidebar thread was archived. */
        sidebarThreadArchived: sidebarThreadRequestShape,
        /** A thread's agent asked to show a file in a Viewer tab beside its chat. */
        showViewerFile: defineShape({
            threadId: chatThreadIdShape,
            /** Absolute. */
            path: '',
        }),
        /** A thread's agent started a new chat tab inside a sidebar thread. */
        showChatTab: defineShape({
            threadId: chatThreadIdShape,
            sidebarThreadId: sidebarThreadIdShape,
        }),
    },
});
