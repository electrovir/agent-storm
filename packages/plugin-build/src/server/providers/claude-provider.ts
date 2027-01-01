// cspell:words claudeai dont
import {UsageAuthMethod, UsageSpeed} from '@agent-storm/plugin-usage/src/usage-api.js';
import {
    type CanUseTool,
    type McpServerStatus as ClaudeMcpServerStatus,
    type query as ClaudeQuery,
    type EffortLevel,
    type FastModeDisabledReason,
    type HookCallback,
    type McpServerConfig,
    type ModelInfo,
    type PermissionMode,
    type PermissionResult,
    type Query,
    type SDKMessage,
    type SdkPluginConfig,
    type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {assert, check, waitUntil} from '@augment-vir/assert';
import {
    extractErrorMessage,
    mapObjectValues,
    removeDuplicates,
    wait,
    wrapInTry,
    type SelectFrom,
} from '@augment-vir/common';
import {runCommand} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {access, constants, mkdtemp, rm, stat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    assertValidShape,
    assertWrapValidShape,
    checkValidShape,
    defineShape,
    enumShape,
    optionalShape,
    unknownShape,
} from 'object-shape-tester';
import {
    AiProvider,
    ApprovalDecision,
    AuthBilling,
    McpServerState,
    ReasoningEffort,
    RuntimeMode,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadStatus,
    type ProviderModel,
} from '../../build-api.js';
import {removeContextWindowSuffix} from '../../util/provider-model.js';
import {parseReasoningEfforts} from '../../util/reasoning-effort.js';
import {agentStormSkillsDir, claudePluginDir} from '../agent-storm-skills.js';
import {
    agentToolServerName,
    agentToolTimeout,
    type AgentToolConnection,
} from '../agent-tool-server.js';
import {providerAuthEnvNames} from '../auth-method-store.js';
import {type ClaudeSessionStore} from '../claude-session-store.js';
import {
    classifyClaudeCommands,
    dispatchClaudeSkillMentions,
    findClaudeConfigDir,
    findHiddenRepoSkills,
    hasSkillOrRepoSkillMention,
    linkAgentsSkillsDirs,
    pointToHiddenRepoSkills,
    readClaudeCommandOrigins,
} from './claude-commands.js';
import {
    claudeApprovalKinds,
    completeClaudeToolItem,
    describeClaudeToolUse,
    readClaudeMessageUsage,
    readClaudeToolResultText,
    readOnlyClaudeTools,
    type ClaudeToolDescription,
} from './claude-items.js';
import {restoreClaudeTranscript} from './claude-transcript.js';
import {spawnHostedClaudeProcess} from './hosted-claude-process.js';
import {sortModelsByCapability} from './model-capability.js';
import {
    filterStringEnv,
    type McpControl,
    type ProviderAdapter,
    type ProviderSink,
    type SpeedTierCheck,
} from './provider-session.js';

export const sdkPackage = '@anthropic-ai/claude-agent-sdk';
export const bundledSdkUrl = import.meta.resolve(sdkPackage);

/**
 * How long a working session may send nothing before it counts as stalled. Claude Code streams
 * every reply and reports a running command's progress, so a healthy session is never this quiet.
 * It outlasts an Agent Storm tool call's own work. Time spent waiting on the user doesn't count.
 */
const stallTimeout = {
    minutes: 15,
} as const satisfies AnyDuration;

const toolInputShape = defineShape({});

const toolResultBlockShape = defineShape({
    type: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    tool_use_id: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    content: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    is_error: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

/** The levels Claude Code accepts. It has no equivalent of Ultra. */
const claudeEfforts: Readonly<Partial<Record<ReasoningEffort, EffortLevel>>> = {
    [ReasoningEffort.Low]: 'low',
    [ReasoningEffort.Medium]: 'medium',
    [ReasoningEffort.High]: 'high',
    [ReasoningEffort.ExtraHigh]: 'xhigh',
    [ReasoningEffort.Max]: 'max',
};

const claudePermissionModes: Readonly<Record<RuntimeMode, PermissionMode>> = {
    [RuntimeMode.Supervised]: 'default',
    [RuntimeMode.AutoAcceptEdits]: 'acceptEdits',
    [RuntimeMode.Auto]: 'auto',
    [RuntimeMode.FullAccess]: 'bypassPermissions',
};

/** The speed tier id for Claude Code's fast mode. */
const claudeFastSpeedTier = 'fast';

const claudeFastSpeedTiers: ProviderModel['speedTiers'] = [
    {
        id: claudeFastSpeedTier,
        name: 'Fast',
    },
];

/**
 * Claude Code allows ultracode on the models that support `xhigh` effort, since its ultracode check
 * is its `xhigh` effort check.
 */
function supportsClaudeUltracode(supportedEfforts: ReadonlyArray<ReasoningEffort>) {
    return supportedEfforts.includes(ReasoningEffort.ExtraHigh);
}

/**
 * Why Claude Code ran a fast request at standard speed, worded as Claude Code words it. `pending`
 * isn't here: it only means Claude Code hasn't finished checking the account yet.
 */
const claudeFastModeProblems: Readonly<
    Record<Exclude<FastModeDisabledReason, 'pending'>, SpeedTierCheck>
> = {
    free: {
        problem: 'Fast mode requires a paid subscription.',
        isLasting: true,
    },
    preference: {
        problem: 'Fast mode has been disabled by your organization.',
        isLasting: true,
    },
    extra_usage_disabled: {
        problem: 'Fast mode requires usage credits. Turn on extra usage for this account.',
        isLasting: true,
    },
    network_error: {
        problem: 'Fast mode is unavailable due to network connectivity issues.',
        isLasting: false,
    },
    unknown: {
        problem: 'Fast mode is currently unavailable.',
        isLasting: false,
    },
    not_first_party: {
        problem: 'Fast mode is not available on this provider.',
        isLasting: true,
    },
    disabled_by_env: {
        problem: 'Fast mode is turned off by an environment variable.',
        isLasting: true,
    },
    model_not_allowed: {
        problem: "This model is not in your organization's allowed models for fast mode.",
        isLasting: true,
    },
    sdk_opt_in_required: {
        problem: 'Fast mode is not available in the Agent SDK.',
        isLasting: true,
    },
};

/**
 * What a Claude Code result says about the fast mode its request asked for. Undefined while Claude
 * Code is still checking the account.
 */
function readClaudeFastModeCheck({
    fast_mode_state: fastModeState,
    fast_mode_disabled_reason: disabledReason,
}: Readonly<
    SelectFrom<
        Extract<SDKMessage, {type: 'result'}>,
        {fast_mode_state: true; fast_mode_disabled_reason: true}
    >
>) {
    if (fastModeState == undefined || disabledReason === 'pending') {
        return undefined;
    }
    /**
     * `off` without a reason means nothing blocks fast mode. A turn that fast mode was turned on
     * during reports this, and the next turn runs fast.
     */
    return fastModeState === 'cooldown'
        ? {
              problem: 'Fast mode is paused after a rate limit.',
              isLasting: false,
          }
        : disabledReason
          ? claudeFastModeProblems[disabledReason]
          : {
                problem: undefined,
                isLasting: true,
            };
}

/**
 * Older Claude versions, which Claude Code doesn't list. A login that listed a version while it was
 * current remembers it without an entry here, so these are for logins that never did.
 */
const olderClaudeModels: ReadonlyArray<ProviderModel> = [
    {
        id: 'claude-fable-5-1',
        name: 'Fable 5.1',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: [],
    },
    {
        id: 'claude-fable-5',
        name: 'Fable 5',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: [],
    },
    {
        id: 'claude-opus-5-5',
        name: 'Opus 5.5',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: claudeFastSpeedTiers,
    },
    {
        id: 'claude-opus-5',
        name: 'Opus 5',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: claudeFastSpeedTiers,
    },
    {
        id: 'claude-opus-4-8',
        name: 'Opus 4.8',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: claudeFastSpeedTiers,
    },
    {
        id: 'claude-opus-4-7',
        name: 'Opus 4.7',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: claudeFastSpeedTiers,
    },
    {
        id: 'claude-opus-4-6',
        name: 'Opus 4.6',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.Max,
        ],
        speedTiers: claudeFastSpeedTiers,
    },
    {
        id: 'claude-opus-4-5',
        name: 'Opus 4.5',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.Max,
        ],
        speedTiers: claudeFastSpeedTiers,
    },
    {
        id: 'claude-sonnet-5-5',
        name: 'Sonnet 5.5',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: [],
    },
    {
        id: 'claude-sonnet-5',
        name: 'Sonnet 5',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.ExtraHigh,
            ReasoningEffort.Max,
        ],
        speedTiers: [],
    },
    {
        id: 'claude-sonnet-4-6',
        name: 'Sonnet 4.6',
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.Medium,
            ReasoningEffort.High,
            ReasoningEffort.Max,
        ],
        speedTiers: [],
    },
    {
        id: 'claude-haiku-4-5',
        name: 'Haiku 4.5',
        supportedEfforts: [],
        speedTiers: [],
    },
].map((model) => {
    return {
        ...model,
        description: '',
        isDefault: false,
        isLegacy: true,
        supportsUltracode: supportsClaudeUltracode(model.supportedEfforts),
    };
});

/**
 * Claude's model variants from most to least capable, going by Claude Code's own model
 * descriptions. Claude Code lists Fable after Opus, but its descriptions rank Fable higher.
 */
const claudeVariantsByCapability = [
    'fable',
    'opus',
    'sonnet',
    'haiku',
];

/** Splits a model name like `Opus 5.5` into its lowercase variant and its numeric version. */
export function parseClaudeModelName(name: string) {
    const match = /^(\S+) (\d+(?:\.\d+)*)$/.exec(name);
    return match?.[1] && match[2]
        ? {
              variant: match[1].toLowerCase(),
              version: match[2].split('.').map(Number),
          }
        : undefined;
}

export function listClaudeModels(
    reportedModels: ReadonlyArray<Readonly<ModelInfo>>,
    /** The same login's last listing, whose replaced versions stay listed as older models. */
    previousModels: ReadonlyArray<Readonly<ProviderModel>> = [],
) {
    const reportedIds = reportedModels.flatMap(({value, resolvedModel = ''}) => {
        return [
            removeContextWindowSuffix(value),
            removeContextWindowSuffix(resolvedModel),
        ];
    });
    /**
     * Claude Code lists its default model twice: under the value `default`, and under the model's
     * own alias. The `default` row only stays when no other row covers it.
     */
    const defaultAliasModel = reportedModels.find((model) => {
        return model.value === 'default';
    });
    const coveringModel = reportedModels.find((model) => {
        return (
            model !== defaultAliasModel &&
            !!defaultAliasModel?.resolvedModel &&
            model.resolvedModel === defaultAliasModel.resolvedModel
        );
    });
    const defaultModel = coveringModel || defaultAliasModel;
    const rememberedModels = previousModels.flatMap((model): ProviderModel[] => {
        return model.resolvedId
            ? [
                  {
                      ...model,
                      id: model.resolvedId,
                      description: '',
                      isDefault: false,
                      isLegacy: true,
                  },
              ]
            : [];
    });
    return sortModelsByCapability({
        models: [
            ...reportedModels
                .filter((model) => !coveringModel || model !== defaultAliasModel)
                .map((model): ProviderModel => {
                    const supportedEfforts = model.supportsEffort
                        ? parseReasoningEfforts(model.supportedEffortLevels)
                        : [];
                    return {
                        id: model.value,
                        resolvedId: model.resolvedModel,
                        ...splitClaudeModelVersion(model),
                        isDefault: model === defaultModel,
                        isLegacy: false,
                        supportedEfforts,
                        speedTiers: model.supportsFastMode ? claudeFastSpeedTiers : [],
                        supportsUltracode: supportsClaudeUltracode(supportedEfforts),
                    };
                }),
            ...removeDuplicates(
                [
                    ...olderClaudeModels,
                    ...rememberedModels,
                ],
                (model) => removeContextWindowSuffix(model.id),
            ).filter((model) => !reportedIds.includes(removeContextWindowSuffix(model.id))),
        ],
        variantsByCapability: claudeVariantsByCapability,
        parseModel(model) {
            return parseClaudeModelName(model.name);
        },
    });
}

/**
 * Claude Code names a model by family alone ("Opus") and starts its description with the version
 * ("Opus 5.5 · Best for everyday, complex tasks"), so the version moves into the name.
 */
function splitClaudeModelVersion({
    displayName,
    description,
}: Readonly<{displayName: string; description: string}>) {
    const [
        version,
        ...rest
    ] = description.split(' · ');
    return version && rest.length
        ? {
              name: version,
              description: rest.join(' · '),
          }
        : {
              name: displayName,
              description,
          };
}

/** The messages a session sends Claude, as the async iterable `query` reads its prompt from. */
function createMessageQueue() {
    const state: {
        messages: SDKUserMessage[];
        wake: (() => void) | undefined;
        isClosed: boolean;
    } = {
        messages: [],
        wake: undefined,
        isClosed: false,
    };
    return {
        push(content: SDKUserMessage['message']['content']) {
            state.messages.push({
                type: 'user',
                message: {
                    role: 'user',
                    content,
                },
                parent_tool_use_id: null,
                origin: {
                    kind: 'human',
                },
            });
            state.wake?.();
        },
        close() {
            state.isClosed = true;
            state.wake?.();
        },
        async *[Symbol.asyncIterator]() {
            while (!state.isClosed) {
                const message = state.messages.shift();
                if (message) {
                    yield message;
                } else {
                    await new Promise<void>((resolve) => {
                        state.wake = resolve;
                    });
                    state.wake = undefined;
                }
            }
        },
    };
}

const claudeMcpServerStates: Readonly<Record<ClaudeMcpServerStatus['status'], McpServerState>> = {
    connected: McpServerState.Connected,
    pending: McpServerState.Pending,
    failed: McpServerState.Failed,
    'needs-auth': McpServerState.NeedsAuth,
    disabled: McpServerState.Disabled,
};

/** Claude Code's reply to starting an MCP server's sign-in. */
const claudeMcpSignInReplyShape = defineShape({
    authUrl: optionalShape('', {
        alsoUndefined: true,
    }),
    callbackExpected: optionalShape(false, {
        alsoUndefined: true,
    }),
});

/**
 * The SDK's `Query` sends Claude Code's MCP sign-in requests (`mcp_authenticate`,
 * `mcp_oauth_callback_url`, `mcp_clear_auth`) but leaves these methods out of its type
 * declarations.
 */
type ClaudeMcpSignInQuery = Query &
    Readonly<{
        mcpAuthenticate(serverName: string): Promise<unknown>;
        mcpClearAuth(serverName: string): Promise<unknown>;
        mcpSubmitOAuthCallbackUrl(serverName: string, callbackUrl: string): Promise<unknown>;
    }>;

/**
 * Claude Code saves a server turned on or off for the session's folder, so it stays that way in the
 * folder's later sessions.
 */
function createClaudeMcpControl(claudeQuery: Query): McpControl {
    return {
        async listServers() {
            return (
                (await claudeQuery.mcpServerStatus())
                    /**
                     * A session started before `createClaudeEnv` turned claude.ai connectors off still has
                     * them loaded.
                     */
                    .filter((server) => {
                        return server.name !== agentToolServerName && server.scope !== 'claudeai';
                    })
                    .map((server) => {
                        return {
                            name: server.name,
                            state: claudeMcpServerStates[server.status],
                            error: server.error || '',
                            scope: server.scope || '',
                            toolCount: server.tools?.length ?? 0,
                            isSignInSupported:
                                server.config?.type === 'http' || server.config?.type === 'sse',
                            isRemovable: false,
                        };
                    })
            );
        },
        async setServerEnabled({serverName, isEnabled}) {
            await claudeQuery.toggleMcpServer(serverName, isEnabled);
        },
        async reconnectServer(serverName) {
            await claudeQuery.reconnectMcpServer(serverName);
        },
        async signIn(serverName) {
            const reply = await (
                claudeQuery satisfies Query as ClaudeMcpSignInQuery
            ).mcpAuthenticate(serverName);
            assertValidShape(reply, claudeMcpSignInReplyShape);
            return {
                authUrl: reply.authUrl || '',
                isCallbackExpected: !!reply.callbackExpected,
            };
        },
        async signOut(serverName) {
            await (claudeQuery satisfies Query as ClaudeMcpSignInQuery).mcpClearAuth(serverName);
        },
        async submitSignInCallbackUrl({serverName, callbackUrl}) {
            await (claudeQuery satisfies Query as ClaudeMcpSignInQuery).mcpSubmitOAuthCallbackUrl(
                serverName,
                callbackUrl,
            );
        },
    };
}

/**
 * Closes a Claude process once none of its MCP servers is still connecting. Connecting can refresh
 * a server's OAuth token, and Slack's OAuth server replaces the refresh token on every refresh: a
 * process killed after Slack answers but before Claude Code saves the answer loses the only valid
 * refresh token, so the next refresh fails with `invalid_grant` and Claude Code signs every session
 * out of Slack.
 */
async function closeClaudeQueryWhenMcpSettles({
    claudeQuery,
    prompt,
}: Readonly<{
    claudeQuery: Query;
    prompt: Readonly<{
        close(): void;
    }>;
}>) {
    try {
        await waitForMcpServersToSettle({
            claudeQuery,
            deadline:
                Date.now() +
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
        });
    } catch {
        /** The process already exited, so it has nothing left to save. */
    } finally {
        prompt.close();
        claudeQuery.close();
    }
}

/** Recursive, so TypeScript needs the return type. */
async function waitForMcpServersToSettle({
    claudeQuery,
    deadline,
}: Readonly<{
    claudeQuery: Query;
    deadline: number;
}>): Promise<void> {
    const servers = await claudeQuery.mcpServerStatus();
    if (Date.now() >= deadline || !servers.some((server) => server.status === 'pending')) {
        return;
    }
    await wait({
        milliseconds: 250,
    });
    await waitForMcpServersToSettle({
        claudeQuery,
        deadline,
    });
}

/**
 * The environment every Claude Code process gets. It turns off claude.ai connectors, so a session
 * loads only the MCP servers the CLI itself is configured with.
 *
 * It also skips Claude Code's guess at whether the account has fast mode. A plan login can't ask
 * the API ahead of time, so Claude Code guesses from one flag in its global config, which any
 * account's refusal turns off for every account. Skipped, it asks for fast mode and learns from the
 * API's answer.
 */
function createClaudeEnv(env: Readonly<Record<string, string>> | undefined) {
    return {
        ...(env || process.env),
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1',
    };
}

/**
 * The Claude Code binary the Agent SDK ships for this machine, found the way the SDK finds it for a
 * query without `pathToClaudeCodeExecutable`. Undefined when none is installed.
 */
export function findClaudeExecutable(sdkUrl = bundledSdkUrl) {
    const sdkRequire = createRequire(sdkUrl);
    function resolveExecutable(variantSuffix: string) {
        return wrapInTry(
            () => {
                return sdkRequire.resolve(
                    `${sdkPackage}-${process.platform}-${process.arch}${variantSuffix}/${process.platform === 'win32' ? 'claude.exe' : 'claude'}`,
                );
            },
            {
                fallbackValue: undefined,
            },
        );
    }
    /** On Linux, npm installs only the package that matches this machine's C library. */
    return resolveExecutable('') || resolveExecutable('-musl');
}

/**
 * Waits while an install such as `npm ci` is replacing the Claude Code binary. Returns once the
 * timeout passes too, since a thread whose process is already running doesn't need the binary.
 */
export async function waitForClaudeExecutable(
    executablePath: string,
    timeout: Readonly<AnyDuration> = {
        minutes: 5,
    },
) {
    await wrapInTry(
        async () => {
            await waitUntil.isTrue(
                async () => {
                    await access(executablePath, constants.X_OK);
                    /** Npm writes the binary in place, so it exists for seconds before it's whole. */
                    return (
                        Date.now() - (await stat(executablePath)).mtimeMs >
                        convertDuration(
                            {
                                seconds: 3,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds
                    );
                },
                {
                    interval: {
                        milliseconds: 500,
                    },
                    timeout,
                },
            );
        },
        {
            fallbackValue: undefined,
        },
    );
}

/** How `claude auth status --json` says the CLI logs in. */
enum ClaudeStatusAuthMethod {
    ClaudeAi = 'claude.ai',
    OauthToken = 'oauth_token',
    ApiKey = 'api_key',
    ApiKeyHelper = 'api_key_helper',
    ThirdParty = 'third_party',
    None = 'none',
}

const claudeStatusAuthBillings: Readonly<Record<ClaudeStatusAuthMethod, AuthBilling | undefined>> =
    {
        [ClaudeStatusAuthMethod.ClaudeAi]: AuthBilling.ClaudePlan,
        [ClaudeStatusAuthMethod.OauthToken]: AuthBilling.ClaudePlan,
        [ClaudeStatusAuthMethod.ApiKey]: AuthBilling.ClaudeApiKey,
        [ClaudeStatusAuthMethod.ApiKeyHelper]: AuthBilling.ClaudeApiKey,
        /** A cloud provider's credentials, such as Bedrock's. */
        [ClaudeStatusAuthMethod.ThirdParty]: undefined,
        [ClaudeStatusAuthMethod.None]: undefined,
    };

const claudeAuthStatusShape = defineShape({
    authMethod: enumShape(ClaudeStatusAuthMethod),
});

/**
 * The MCP servers a Claude Code process started in `cwd` now would load, which a running session
 * only reads when it starts. Leaves out the kinds `setMcpServers` can't take.
 */
async function readConfiguredMcpServers({
    query,
    cwd,
    env,
}: Readonly<{
    query: typeof ClaudeQuery;
    cwd: string;
    env: Readonly<Record<string, string>> | undefined;
}>) {
    const prompt = createMessageQueue();
    const claudeQuery = query({
        prompt,
        options: {
            cwd,
            env: createClaudeEnv(env),
            persistSession: false,
        },
    });
    try {
        return (await claudeQuery.mcpServerStatus()).flatMap((server) => {
            const config = server.config;
            return config && config.type !== 'sdk' && config.type !== 'claudeai-proxy'
                ? [
                      {
                          name: server.name,
                          config,
                      },
                  ]
                : [];
        });
    } finally {
        void closeClaudeQueryWhenMcpSettles({
            claudeQuery,
            prompt,
        });
    }
}

/**
 * The MCP hub's servers, which replace any of the same name in Claude Code's own config, so a
 * session uses the hub's login instead of Claude Code's.
 */
function createClaudeHubServers(agentTools: AgentToolConnection) {
    return mapObjectValues(agentTools.readMcpHubUrls(), (name, url): McpServerConfig => {
        return {
            type: 'http',
            url,
            headers: {
                Authorization: `Bearer ${agentTools.token}`,
            },
        };
    });
}

/** Gives a session Agent Storm's own skills. */
const agentStormPlugins = [
    {
        type: 'local',
        path: claudePluginDir,
    },
] satisfies SdkPluginConfig[];

/**
 * Whether the API refused to continue a conversation that another organization's login produced.
 * Only the wording says so: the error's type and 403 status also cover other refused logins.
 */
export function isConversationRefusal(errorText: string) {
    return errorText.includes('continued in this organization');
}

/** What a session approved for the rest of the session: a whole tool, or one exact command. */
function createApprovalKey(toolName: string, input: Readonly<Record<string, unknown>>) {
    return toolName === 'Bash' && check.isString(input.command)
        ? `Bash:${input.command}`
        : toolName;
}

/**
 * Runs Claude through the Agent SDK. The thread's runtime mode decides which tools ask the user
 * first. Supervised asks before every tool that isn't read-only.
 */
export async function createClaudeProvider(
    sessionStore: ClaudeSessionStore,
    installedSdk?: Readonly<{sdkUrl: string; executablePath: string}> | undefined,
): Promise<ProviderAdapter> {
    const {query, forkSession}: typeof import('@anthropic-ai/claude-agent-sdk') = await import(
        installedSdk?.sdkUrl || bundledSdkUrl
    );
    assert.isFunction(query);
    assert.isFunction(forkSession);
    /**
     * Found once, when loading each SDK. The SDK otherwise looks again on every query, and Node
     * fails that lookup on any error reading a `package.json` along the way, such as running out of
     * file descriptors. The SDK reports that as the binary not being installed.
     */
    const claudeExecutable = installedSdk?.executablePath || findClaudeExecutable();
    return {
        async forkSession(providerSessionId) {
            const {sessionId} = await forkSession(providerSessionId, {
                sessionStore,
            });
            return sessionId;
        },
        async listModels({cwd, env, previousModels}) {
            const prompt = createMessageQueue();
            const claudeQuery = query({
                prompt,
                options: {
                    cwd,
                    env: createClaudeEnv(env),
                    /** Skips connecting MCP servers, which listing models doesn't need. */
                    strictMcpConfig: true,
                },
            });
            try {
                return listClaudeModels(await claudeQuery.supportedModels(), previousModels);
            } finally {
                prompt.close();
                claudeQuery.close();
            }
        },
        async listCommands({cwd}) {
            const prompt = createMessageQueue();
            const claudeQuery = query({
                prompt,
                options: {
                    cwd,
                    env: createClaudeEnv(undefined),
                    plugins: agentStormPlugins,
                    additionalDirectories: await linkAgentsSkillsDirs({
                        cwd,
                        home: homedir(),
                    }),
                },
            });
            try {
                const [
                    commands,
                    {skills},
                    origins,
                ] = await Promise.all([
                    claudeQuery.supportedCommands(),
                    claudeQuery.reloadSkills(),
                    readClaudeCommandOrigins({
                        cwd,
                        configDir: findClaudeConfigDir(),
                        home: homedir(),
                        agentStormSkillsDir,
                    }),
                ]);
                return classifyClaudeCommands({
                    commands,
                    skills,
                    origins,
                });
            } finally {
                void closeClaudeQueryWhenMcpSettles({
                    claudeQuery,
                    prompt,
                });
            }
        },
        openMcpControl({cwd, env, agentTools}) {
            const prompt = createMessageQueue();
            const claudeQuery = query({
                prompt,
                options: {
                    cwd,
                    env: createClaudeEnv(env),
                    mcpServers: createClaudeHubServers(agentTools),
                },
            });
            return Promise.resolve({
                ...createClaudeMcpControl(claudeQuery),
                close() {
                    void closeClaudeQueryWhenMcpSettles({
                        claudeQuery,
                        prompt,
                    });
                },
            });
        },
        async generateTitle({cwd, prompt, env}) {
            const claudeQuery = query({
                prompt,
                options: {
                    cwd,
                    env: createClaudeEnv(env),
                    model: 'haiku',
                    tools: [],
                    maxTurns: 1,
                    persistSession: false,
                    /** Skips the user's hooks and the repo's CLAUDE.md, which a title doesn't need. */
                    settingSources: [],
                    /** Skips connecting MCP servers, which a title doesn't need either. */
                    strictMcpConfig: true,
                },
            });
            for await (const message of claudeQuery) {
                if (message.type === 'result') {
                    return message.subtype === 'success' && !message.is_error ? message.result : '';
                }
            }
            return '';
        },
        async checkSpeedTier({model, speedTier, env}) {
            if (speedTier !== claudeFastSpeedTier) {
                throw new Error(`Claude has no '${speedTier}' speed tier.`);
            }
            const claudeEnv = createClaudeEnv(env);
            const configDir = await mkdtemp(join(tmpdir(), 'agent-storm-speed-check-'));
            try {
                const claudeQuery = query({
                    prompt: 'ok',
                    options: {
                        cwd: configDir,
                        /**
                         * An empty config keeps Claude Code's account-wide fast mode flag out of
                         * the answer, and keeps a refusal from turning off the user's own fast mode
                         * setting. The CLI's own login is kept in its usual config, so only a login
                         * from the environment can run there.
                         */
                        env: providerAuthEnvNames[AiProvider.Claude].some((name) => {
                            return !!(env || process.env)[name];
                        })
                            ? {
                                  ...claudeEnv,
                                  CLAUDE_CONFIG_DIR: configDir,
                              }
                            : claudeEnv,
                        ...(model
                            ? {
                                  model,
                              }
                            : {}),
                        settings: {
                            fastMode: true,
                        },
                        systemPrompt: 'Reply with ok.',
                        tools: [],
                        maxTurns: 1,
                        persistSession: false,
                        settingSources: [],
                        strictMcpConfig: true,
                    },
                });
                for await (const message of claudeQuery) {
                    if (message.type !== 'result') {
                        continue;
                    }
                    if (message.subtype !== 'success') {
                        throw new Error(
                            message.errors.join('\n') || `Claude stopped: ${message.subtype}.`,
                        );
                    } else if (message.is_error) {
                        throw new Error(message.result || 'Claude failed to reply.');
                    }
                    const fastModeCheck = readClaudeFastModeCheck(message);
                    if (!fastModeCheck) {
                        throw new Error("Claude didn't say whether fast mode works.");
                    }
                    return fastModeCheck;
                }
                throw new Error('Claude ended without replying.');
            } finally {
                await rm(configDir, {
                    recursive: true,
                    force: true,
                });
            }
        },
        async readAuthBilling({cwd, env}) {
            /**
             * `claude auth status` reports this gateway token as `oauth_token`, as it does a
             * plan's.
             */
            if ((env || process.env).ANTHROPIC_AUTH_TOKEN) {
                return undefined;
            }
            return await wrapInTry(
                async () => {
                    const {stdout} = await runCommand(
                        'claude',
                        [
                            'auth',
                            'status',
                            '--json',
                        ],
                        {
                            cwd,
                            env: createClaudeEnv(env),
                            timeout: {
                                seconds: 10,
                            },
                        },
                    );
                    return claudeStatusAuthBillings[
                        assertWrapValidShape(JSON.parse(stdout), claudeAuthStatusShape).authMethod
                    ];
                },
                {
                    /** The CLI isn't installed, or isn't logged in, which exits nonzero. */
                    fallbackValue: undefined,
                },
            );
        },
        async start({
            cwd,
            model,
            effort,
            speedTier,
            isUltracodeEnabled,
            runtimeMode,
            providerSessionId,
            sink,
            agentTools,
            env,
            tools,
            processHost,
        }) {
            /** A bot's standalone Claude run denies every tool its allowlist leaves out too. */
            function toPermissionMode(mode: RuntimeMode) {
                return tools?.allowedTools.length ? 'dontAsk' : claudePermissionModes[mode];
            }
            if (claudeExecutable) {
                await waitForClaudeExecutable(claudeExecutable);
            }
            if (providerSessionId) {
                await restoreClaudeTranscript({
                    sessionStore,
                    sessionId: providerSessionId,
                    cwd,
                    configDir: env?.CLAUDE_CONFIG_DIR || findClaudeConfigDir(),
                });
            }
            const state = {
                runtimeMode,
                speedTier,
                /**
                 * The fast mode problem the thread last showed, so each turn that runs at standard
                 * speed for the same reason doesn't repeat it.
                 */
                reportedFastModeProblem: undefined as string | undefined,
                /** The id of the message the stream events currently belong to. */
                streamMessageId: '',
                /** How many content blocks each message's `assistant` messages have carried. */
                blockCounts: new Map<string, number>(),
                toolItems: new Map<string, ClaudeToolDescription>(),
                declinedToolIds: new Set<string>(),
                sessionApprovals: new Set<string>(),
                wasInterrupted: false,
                isStopped: false,
                hasAuthFailed: false,
                isConversationRefused: false,
                /**
                 * Claude Code is signed in with a claude.ai plan, which pays for its tokens. Unset
                 * until Claude says how it signed in.
                 */
                isPlanLogin: undefined as boolean | undefined,
                /** The plan's limits are used up and Claude bills extra usage instead. */
                isUsingOverage: false,
                /** When the plan's limit resets, in epoch seconds, once Claude says it was reached. */
                planLimitResetsAt: undefined as number | undefined,
                /** The plan's limit stopped the current reply. */
                isPlanLimitReached: false,
                /** Live background tasks, which can outlive the reply that started them. */
                backgroundTaskIds: [] as string[],
                /** Background tasks `interrupt` stopped, whose ends start no reply. */
                stoppedTaskIds: [] as string[],
                /** A reply is streaming, rather than the session only waiting on background tasks. */
                isReplying: false,
                /**
                 * The thread isn't known to show as running, so a reply starting must mark it. A
                 * session that took over a process from before a restart can't know.
                 */
                isSettled: true,
                /** Epoch milliseconds of the latest message from Claude Code or the user. */
                lastActivityAt: Date.now(),
                /** Cron and `/loop` tasks scheduled as of the latest reply's end. */
                sessionCronCount: 0,
                /** Settles once every earlier `send` has queued its message. */
                previousSend: Promise.resolve() as Promise<unknown>,
                /**
                 * Servers `loadNewServers` added. Each `setMcpServers` call drops the ones it
                 * doesn't name.
                 */
                addedMcpServers: {} satisfies Record<string, McpServerConfig> as Record<
                    string,
                    McpServerConfig
                >,
            };
            const messages = createMessageQueue();

            const trackSessionCrons: HookCallback = (input) => {
                if (input.hook_event_name === 'Stop') {
                    state.sessionCronCount = input.session_crons?.length ?? 0;
                }
                return Promise.resolve({});
            };

            /**
             * The user's settings can allow tools outright, which would skip `canUseTool`. Asking
             * here sends every tool that isn't read-only through it while Supervised.
             */
            const askBeforeWrites: HookCallback = (input) => {
                return Promise.resolve(
                    state.runtimeMode === RuntimeMode.Supervised &&
                        input.hook_event_name === 'PreToolUse' &&
                        !readOnlyClaudeTools.includes(input.tool_name)
                        ? {
                              hookSpecificOutput: {
                                  hookEventName: 'PreToolUse',
                                  permissionDecision: 'ask',
                              },
                          }
                        : {},
                );
            };

            const canUseTool: CanUseTool = async (toolName, input, {signal, toolUseID, title}) => {
                const approvalKey = createApprovalKey(toolName, input);
                const allowed = {
                    behavior: 'allow',
                    updatedInput: input,
                } as const satisfies PermissionResult;
                if (
                    readOnlyClaudeTools.includes(toolName) ||
                    state.sessionApprovals.has(approvalKey)
                ) {
                    return allowed;
                } else if (state.runtimeMode === RuntimeMode.FullAccess) {
                    /**
                     * `bypassPermissions` still sends tools an MCP server marks always-ask, and
                     * commands that trip Claude Code's own safety checks, here.
                     */
                    return allowed;
                } else {
                    const tool = describeClaudeToolUse({
                        name: toolName,
                        input,
                    });
                    const decision = await sink.requestApproval(
                        {
                            kind: claudeApprovalKinds[tool.kind],
                            title: tool.title || toolName,
                            detail: tool.text,
                            /** Claude writes a plain-words summary of what each command does. */
                            reason:
                                (check.isString(input.description) && input.description) ||
                                title ||
                                '',
                            providerRequestId: toolUseID,
                        },
                        signal,
                    );
                    const results: Readonly<Record<ApprovalDecision, () => PermissionResult>> = {
                        [ApprovalDecision.Approve]() {
                            return {
                                behavior: 'allow',
                                updatedInput: input,
                            };
                        },
                        [ApprovalDecision.ApproveForSession]() {
                            state.sessionApprovals.add(approvalKey);
                            return {
                                behavior: 'allow',
                                updatedInput: input,
                            };
                        },
                        [ApprovalDecision.Decline]() {
                            state.declinedToolIds.add(toolUseID);
                            return {
                                behavior: 'deny',
                                message: 'The user declined this.',
                            };
                        },
                    };
                    return results[decision]();
                }
            };

            const ownMcpServers = {
                ...mapObjectValues(tools?.mcpServers || {}, (name, server): McpServerConfig => {
                    return {
                        type: 'stdio',
                        ...server,
                    };
                }),
                [agentToolServerName]: {
                    type: 'http',
                    url: agentTools.url,
                    headers: {
                        Authorization: `Bearer ${agentTools.token}`,
                    },
                    timeout: convertDuration(agentToolTimeout, {
                        milliseconds: true,
                    }).milliseconds,
                    /** Keeps the tools in the prompt instead of behind tool search. */
                    alwaysLoad: true,
                },
            } satisfies Record<string, McpServerConfig>;

            /** Reads the hub's servers again, so the session picks up ones added or removed since. */
            function readSessionMcpServers() {
                return {
                    ...state.addedMcpServers,
                    ...createClaudeHubServers(agentTools),
                    ...ownMcpServers,
                };
            }

            const agentsSkillsDirs = await linkAgentsSkillsDirs({
                cwd,
                home: homedir(),
            });
            const claudeQuery = query({
                prompt: messages,
                options: {
                    cwd,
                    env: createClaudeEnv(env),
                    ...(model
                        ? {
                              model,
                          }
                        : {}),
                    ...(effort && claudeEfforts[effort]
                        ? {
                              effort: claudeEfforts[effort],
                          }
                        : {}),
                    /**
                     * Not the `resume` option: with `sessionStore` set, the SDK resumes from a
                     * temporary config folder that drops the user's plugins, skills, and
                     * `CLAUDE.md`. `restoreClaudeTranscript` already put the transcript where
                     * Claude Code looks.
                     */
                    ...(providerSessionId
                        ? {
                              extraArgs: {
                                  resume: providerSessionId,
                              },
                          }
                        : {}),
                    /** Overrides `fastMode` in the user's settings. */
                    settings: {
                        fastMode: speedTier === claudeFastSpeedTier,
                        ultracode: isUltracodeEnabled,
                        /**
                         * The SDK deletes `NODE_OPTIONS` from the environment it spawns Claude
                         * with. Settings `env` puts it back for the agent's own commands.
                         */
                        env: filterStringEnv({
                            NODE_OPTIONS: (env || process.env).NODE_OPTIONS,
                        }),
                    },
                    sessionStore,
                    /**
                     * The default `'batched'` flush only writes a turn's entries when it ends, so a
                     * restart mid-turn lost the user's message and everything after it.
                     */
                    sessionStoreFlush: 'eager',
                    includePartialMessages: true,
                    /** Overrides a `defaultMode` in the user's settings. */
                    permissionMode: toPermissionMode(runtimeMode),
                    ...(tools
                        ? {
                              allowedTools: tools.allowedTools,
                          }
                        : {}),
                    additionalDirectories: [
                        ...(tools?.additionalDirectories || []),
                        ...agentsSkillsDirs,
                    ],
                    /** Agent Storm's `ask_user` asks instead, without a cap on how many questions. */
                    disallowedTools: [
                        'AskUserQuestion',
                        ...(tools?.disallowedTools || []),
                    ],
                    /** Lets the thread switch to Full access later without a restart. */
                    allowDangerouslySkipPermissions: true,
                    canUseTool,
                    /**
                     * Only queries that already set `spawnClaudeCodeProcess` get this. Either one
                     * makes the SDK treat Claude Code as the app's own install, which changes some
                     * of its defaults.
                     */
                    ...(claudeExecutable
                        ? {
                              pathToClaudeCodeExecutable: claudeExecutable,
                          }
                        : {}),
                    spawnClaudeCodeProcess(spawnOptions) {
                        return spawnHostedClaudeProcess({
                            processHost,
                            spawnOptions,
                        });
                    },
                    mcpServers: readSessionMcpServers(),
                    plugins: agentStormPlugins,
                    hooks: {
                        PreToolUse: [
                            {
                                hooks: [
                                    askBeforeWrites,
                                ],
                            },
                        ],
                        Stop: [
                            {
                                hooks: [
                                    trackSessionCrons,
                                ],
                            },
                        ],
                    },
                },
            });

            async function handleMessage(message: SDKMessage) {
                /** Before sub-agents' messages are skipped, since their tokens count too. */
                if (message.type === 'assistant') {
                    const usage = readClaudeMessageUsage(message.message);
                    if (usage) {
                        await sink.recordUsage({
                            ...usage,
                            isPlanCovered:
                                !!state.isPlanLogin &&
                                !state.isUsingOverage &&
                                /**
                                 * A plan bills fast mode to usage credits even while it has usage left:
                                 * https://code.claude.com/docs/en/fast-mode#requirements
                                 */
                                usage.speed === UsageSpeed.Standard,
                            authMethod: state.isPlanLogin
                                ? UsageAuthMethod.Plan
                                : UsageAuthMethod.ApiKey,
                        });
                    }
                } else if (message.type === 'system' && message.subtype === 'init') {
                    /** A claude.ai login signs in without an API key. */
                    state.isPlanLogin =
                        message.apiKeySource === 'none' || message.apiKeySource === 'oauth';
                } else if (message.type === 'rate_limit_event') {
                    state.isUsingOverage = !!message.rate_limit_info.isUsingOverage;
                    state.planLimitResetsAt =
                        message.rate_limit_info.status === 'rejected' ||
                        message.rate_limit_info.isUsingOverage
                            ? message.rate_limit_info.resetsAt
                            : undefined;
                    /**
                     * Doesn't call `sink.reportRateLimitsChanged`: these events come so often while
                     * threads run that reading the plan's usage for them gets the login's usage
                     * requests refused with a 429, for up to an hour.
                     */
                }
                if ('parent_tool_use_id' in message && message.parent_tool_use_id) {
                    /** A sub-agent's own steps, which its `Task` tool call already stands for. */
                    return;
                }
                if (message.type === 'system') {
                    if (message.subtype === 'init') {
                        await sink.setProviderSessionId(message.session_id);
                        state.isReplying = true;
                        /** A finished background task starts a reply no user message sent. */
                        if (state.isSettled) {
                            state.isSettled = false;
                            await sink.setStatus(ThreadStatus.Running);
                        }
                    } else if (message.subtype === 'background_tasks_changed') {
                        const activeTasks = message.tasks.filter((task) => !task.ambient);
                        state.backgroundTaskIds = activeTasks
                            /**
                             * A background command, such as a dev server, can run for as long as the
                             * session does, so only agents keep the thread working. Commands still
                             * count toward the indicator an idle thread shows.
                             */
                            .filter((task) => task.task_type !== 'local_bash')
                            .map((task) => task.task_id);
                        await sink.setBackgroundTaskCount(activeTasks.length);
                    } else if (message.subtype === 'task_notification') {
                        /**
                         * Claude Code starts a reply for each background task that ends, but the
                         * task leaves `background_tasks_changed` before that reply's `init`.
                         * Without marking the thread running here, it briefly looks finished in
                         * between.
                         */
                        if (state.stoppedTaskIds.includes(message.task_id)) {
                            state.stoppedTaskIds = state.stoppedTaskIds.filter(
                                (taskId) => taskId !== message.task_id,
                            );
                        } else if (
                            state.isSettled &&
                            !message.ambient &&
                            !message.skip_transcript
                        ) {
                            state.isSettled = false;
                            /** Lets the stall check recover the thread if no reply follows. */
                            state.isReplying = true;
                            await sink.setStatus(ThreadStatus.Running);
                        }
                    } else if (message.subtype === 'mirror_error') {
                        await sink.addErrorNotice(`Saving the transcript failed: ${message.error}`);
                    }
                } else if (message.type === 'stream_event') {
                    await handleStreamEvent(message.event);
                } else if (message.type === 'assistant') {
                    if (message.error === 'authentication_failed') {
                        state.hasAuthFailed = true;
                    } else if (message.error === 'rate_limit') {
                        state.isPlanLimitReached = true;
                    }
                    /** Claude Code sends a failed request's error as an assistant message. */
                    if (message.error) {
                        const errorText = message.message.content
                            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
                            .join('\n');
                        state.isConversationRefused ||= isConversationRefusal(errorText);
                        await sink.addErrorNotice(errorText || `Claude failed: ${message.error}.`);
                    } else {
                        await handleAssistantMessage(message.message);
                    }
                } else if (message.type === 'user') {
                    await handleToolResults(message.message.content);
                } else if (message.type === 'result') {
                    state.isReplying = false;
                    await reportFastModeProblem(message);
                    /**
                     * A failed request, such as one for a model that doesn't exist, ends with a
                     * `success` result flagged `is_error`.
                     */
                    if (
                        (message.subtype === 'success' && !message.is_error) ||
                        state.wasInterrupted
                    ) {
                        /**
                         * The result arrives while background tasks still run. Each one's end
                         * starts another reply, whose result settles the thread.
                         */
                        if (state.wasInterrupted || !state.backgroundTaskIds.length) {
                            state.isSettled = true;
                            await sink.setStatus(ThreadStatus.Idle);
                        }
                    } else {
                        /** An `is_error` success already showed its assistant message's error. */
                        if (message.subtype !== 'success') {
                            await sink.addErrorNotice(
                                message.errors.join('\n') || `Claude stopped: ${message.subtype}.`,
                            );
                        }
                        state.isSettled = true;
                        await sink.setStatus(ThreadStatus.Failed);
                    }
                    state.wasInterrupted = false;
                    if (state.isPlanLimitReached || (state.isPlanLogin && state.isUsingOverage)) {
                        sink.reportPlanLimitReached({
                            resetsAt:
                                state.planLimitResetsAt == undefined
                                    ? undefined
                                    : state.planLimitResetsAt * 1000,
                            didFinishReply: !state.isPlanLimitReached,
                        });
                        state.isPlanLimitReached = false;
                    }
                    if (state.hasAuthFailed) {
                        /**
                         * Claude Code reports a 403 as a failed login too, but the API gives one to
                         * a login it accepts, such as for resuming another organization's
                         * conversation.
                         */
                        if (message.subtype !== 'success' || message.api_error_status !== 403) {
                            sink.reportLoginCheck(true);
                        }
                        /**
                         * Claude Code keeps the credentials it started with, so a revoked token
                         * fails every later turn until a new process reads the user's new login.
                         */
                        if (state.isConversationRefused) {
                            sink.reportConversationRefused();
                        } else {
                            sink.releaseSession();
                        }
                    } else if (message.subtype === 'success' && !message.is_error) {
                        sink.reportLoginCheck(false);
                    }
                }
            }

            /**
             * Claude Code quietly retries a rejected fast request at standard speed and keeps the
             * session there, so the thread would otherwise still look fast.
             */
            async function reportFastModeProblem(
                result: Parameters<typeof readClaudeFastModeCheck>[0],
            ) {
                if (state.speedTier !== claudeFastSpeedTier) {
                    state.reportedFastModeProblem = undefined;
                    return;
                }
                const fastModeCheck = readClaudeFastModeCheck(result);
                if (!fastModeCheck) {
                    return;
                }
                if (
                    fastModeCheck.problem &&
                    fastModeCheck.problem !== state.reportedFastModeProblem
                ) {
                    await sink.addErrorNotice(
                        `${fastModeCheck.problem} Replies run at standard speed.`,
                    );
                }
                state.reportedFastModeProblem = fastModeCheck.problem;
                await sink.reportSpeedTierCheck({
                    ...fastModeCheck,
                    speedTier: claudeFastSpeedTier,
                });
            }

            async function handleStreamEvent(
                event: Extract<SDKMessage, {type: 'stream_event'}>['event'],
            ) {
                if (event.type === 'message_start') {
                    state.streamMessageId = event.message.id;
                } else if (!state.streamMessageId) {
                    /**
                     * A session that reconnects mid-message never sees that message's start, so its
                     * blocks can't get the ids the finished `assistant` message saves them under.
                     * That message still saves them, just without streaming.
                     */
                    return;
                } else if (event.type === 'content_block_start') {
                    const kind =
                        event.content_block.type === 'text'
                            ? ThreadItemKind.AssistantMessage
                            : event.content_block.type === 'thinking'
                              ? ThreadItemKind.Reasoning
                              : undefined;
                    if (kind) {
                        await sink.putItem({
                            providerItemId: `${state.streamMessageId}:${event.index}`,
                            kind,
                            status: ThreadItemStatus.InProgress,
                            title: '',
                            text: '',
                        });
                    }
                } else if (event.type === 'content_block_delta') {
                    const delta =
                        event.delta.type === 'text_delta'
                            ? event.delta.text
                            : event.delta.type === 'thinking_delta'
                              ? event.delta.thinking
                              : '';
                    sink.appendDelta({
                        providerItemId: `${state.streamMessageId}:${event.index}`,
                        delta,
                    });
                }
            }

            async function handleAssistantMessage(
                message: Extract<SDKMessage, {type: 'assistant'}>['message'],
            ) {
                /**
                 * The SDK sends a message's content blocks across several `assistant` messages
                 * sharing the message's id, so counting the blocks seen so far recovers each one's
                 * index in the stream events.
                 */
                const firstIndex = state.blockCounts.get(message.id) ?? 0;
                state.blockCounts.set(message.id, firstIndex + message.content.length);
                await Promise.all(
                    message.content.map(async (block, offset) => {
                        const providerItemId = `${message.id}:${firstIndex + offset}`;
                        if (block.type === 'text') {
                            await sink.putItem({
                                providerItemId,
                                kind: ThreadItemKind.AssistantMessage,
                                status: ThreadItemStatus.Completed,
                                title: '',
                                text: block.text,
                            });
                        } else if (block.type === 'thinking') {
                            await sink.putItem({
                                providerItemId,
                                kind: ThreadItemKind.Reasoning,
                                status: ThreadItemStatus.Completed,
                                title: '',
                                text: block.thinking,
                            });
                        } else if (block.type === 'tool_use') {
                            const tool = describeClaudeToolUse({
                                name: block.name,
                                input: checkValidShape(block.input, toolInputShape)
                                    ? block.input
                                    : {},
                            });
                            state.toolItems.set(block.id, tool);
                            await sink.putItem({
                                ...tool,
                                providerItemId: block.id,
                                status: ThreadItemStatus.InProgress,
                            });
                        }
                    }),
                );
            }

            async function handleToolResults(content: unknown) {
                await Promise.all(
                    (check.isArray(content) ? content : [])
                        .filter((value) => checkValidShape(value, toolResultBlockShape))
                        .map(async (block) => {
                            const toolUseId = block.tool_use_id;
                            if (block.type !== 'tool_result' || !check.isString(toolUseId)) {
                                return;
                            }
                            /** A tool call from before this server restarted is only saved. */
                            const tool =
                                state.toolItems.get(toolUseId) || (await sink.findItem(toolUseId));
                            if (!tool) {
                                return;
                            }
                            state.toolItems.delete(toolUseId);
                            await sink.putItem({
                                ...completeClaudeToolItem({
                                    tool,
                                    output: readClaudeToolResultText(block.content),
                                    isError: block.is_error === true,
                                    isDeclined: state.declinedToolIds.delete(toolUseId),
                                }),
                                providerItemId: toolUseId,
                            });
                        }),
                );
            }

            async function readMessages(sessionSink: ProviderSink) {
                try {
                    for await (const message of claudeQuery) {
                        state.lastActivityAt = Date.now();
                        await handleMessage(message);
                    }
                } catch (error) {
                    /**
                     * An idle process that exits, such as one killed to restart it, cost no work,
                     * and the thread's next message starts a new one.
                     */
                    const wasIdle = state.isSettled && !state.isReplying;
                    if (!state.isStopped && !wasIdle) {
                        await sessionSink.addErrorNotice(
                            `Claude failed: ${extractErrorMessage(error)}`,
                        );
                        await sessionSink.setStatus(ThreadStatus.Failed);
                    }
                } finally {
                    clearInterval(stallCheck);
                    sessionSink.endSession();
                }
            }

            const stallCheck = setInterval(
                () => {
                    /**
                     * An Agent Storm tool that asks the user keeps its call open, with Claude Code
                     * sending nothing, until they answer.
                     */
                    if (sink.isWaitingOnUser()) {
                        state.lastActivityAt = Date.now();
                    }
                    if (
                        (!state.isReplying && !state.backgroundTaskIds.length) ||
                        Date.now() - state.lastActivityAt <
                            convertDuration(stallTimeout, {
                                milliseconds: true,
                            }).milliseconds
                    ) {
                        return;
                    }
                    clearInterval(stallCheck);
                    void sink.reportStall();
                },
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            );
            stallCheck.unref();

            /**
             * Covers a resumed process whose init message already went by. A claude.ai login has a
             * subscription type, but a plan token from `claude setup-token` reports none, only its
             * token source.
             */
            async function readPlanLogin() {
                const isPlanLogin = await wrapInTry(
                    async () => {
                        const accountInfo = await claudeQuery.accountInfo();
                        return (
                            !!accountInfo.subscriptionType ||
                            accountInfo.tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN'
                        );
                    },
                    {
                        fallbackValue: false,
                    },
                );
                state.isPlanLogin ??= isPlanLogin;
            }

            /**
             * A process that outlived an Agent Storm restart keeps the MCP servers it started with,
             * which can predate the hub's, and Claude Code gives up on an MCP server after a few
             * failed reconnects, so it can have given up on the tool server while it was down.
             * Setting servers that already match changes nothing.
             */
            async function syncMcpServers() {
                try {
                    await claudeQuery.setMcpServers(readSessionMcpServers());
                    const servers = await claudeQuery.mcpServerStatus();
                    if (
                        servers.some((server) => {
                            return (
                                server.name === agentToolServerName && server.status === 'failed'
                            );
                        })
                    ) {
                        await claudeQuery.reconnectMcpServer(agentToolServerName);
                    }
                } catch {
                    /** The agent reports the tools as unreachable when it next calls one. */
                }
            }

            void readPlanLogin();
            void syncMcpServers();
            void readMessages(sink);

            return Promise.resolve({
                mcp: {
                    ...createClaudeMcpControl(claudeQuery),
                    async loadNewServers() {
                        const [
                            configured,
                            loaded,
                        ] = await Promise.all([
                            readConfiguredMcpServers({
                                query,
                                cwd,
                                env,
                            }),
                            claudeQuery.mcpServerStatus(),
                        ]);
                        const loadedNames = loaded.map((server) => server.name);
                        const newServers = configured.filter(
                            (server) => !loadedNames.includes(server.name),
                        );
                        state.addedMcpServers = newServers.reduce((servers, server) => {
                            return {
                                ...servers,
                                [server.name]: server.config,
                            };
                        }, state.addedMcpServers);
                        await claudeQuery.setMcpServers(readSessionMcpServers());
                    },
                },
                async send({text, userTextStart}) {
                    /** Skips asking Claude Code for its commands when no word could start a mention. */
                    const content = hasSkillOrRepoSkillMention(text.slice(userTextStart))
                        ? Promise.all([
                              claudeQuery.supportedCommands(),
                              findHiddenRepoSkills({
                                  cwd,
                                  configDir: env?.CLAUDE_CONFIG_DIR || findClaudeConfigDir(),
                                  home: homedir(),
                              }),
                          ]).then(
                              ([
                                  commands,
                                  hiddenRepoSkills,
                              ]) => {
                                  return dispatchClaudeSkillMentions({
                                      text: pointToHiddenRepoSkills({
                                          text,
                                          hiddenRepoSkills,
                                          mentionsFrom: userTextStart,
                                      }),
                                      commandNames: commands.map((command) => command.name),
                                      mentionsFrom: userTextStart,
                                  });
                              },
                          )
                        : text;
                    /**
                     * Looking up the commands takes a moment, so a later message without a mention
                     * waits for it rather than reaching Claude first.
                     */
                    state.isReplying = true;
                    state.lastActivityAt = Date.now();
                    const queued = state.previousSend.then(async () => {
                        messages.push(await content);
                    });
                    state.previousSend = queued.catch(() => undefined);
                    await queued;
                },
                async interrupt() {
                    state.wasInterrupted = true;
                    state.stoppedTaskIds = [
                        ...state.stoppedTaskIds,
                        ...state.backgroundTaskIds,
                    ];
                    /** Interrupting stops only the reply, never a background task. */
                    await Promise.all([
                        claudeQuery.interrupt(),
                        ...state.backgroundTaskIds.map((taskId) => claudeQuery.stopTask(taskId)),
                    ]);
                    /** Without a reply to interrupt, no result arrives to settle the thread. */
                    if (!state.isReplying) {
                        state.wasInterrupted = false;
                        state.isSettled = true;
                        await sink.setStatus(ThreadStatus.Idle);
                    }
                },
                async setRuntimeMode(newRuntimeMode) {
                    state.runtimeMode = newRuntimeMode;
                    await claudeQuery.setPermissionMode(toPermissionMode(newRuntimeMode));
                },
                async setModel(settings) {
                    state.speedTier = settings.speedTier;
                    await claudeQuery.setModel(settings.model || undefined);
                    await claudeQuery.applyFlagSettings({
                        fastMode: settings.speedTier === claudeFastSpeedTier,
                        /** A changed `effortLevel` sent without `ultracode` turns it off. */
                        ultracode: settings.isUltracodeEnabled,
                        /** `null` returns the session to the model's default effort. */
                        effortLevel: (settings.effort && claudeEfforts[settings.effort]) || null,
                    });
                },
                hasScheduledWork() {
                    return state.sessionCronCount > 0;
                },
                stop() {
                    state.isStopped = true;
                    clearInterval(stallCheck);
                    messages.close();
                    claudeQuery.close();
                },
            });
        },
    };
}
