// cspell:words agy pingdotgg
import {UsageAuthMethod} from '@agent-storm/plugin-usage/src/usage-api.js';
import {check} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    awaitedFind,
    extractErrorMessage,
    getObjectTypedEntries,
    wrapPromiseInTimeout,
    type SelectFrom,
} from '@augment-vir/common';
import {randomUUID} from 'node:crypto';
import {lstat, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {
    assertValidShape,
    checkValidShape,
    defineShape,
    optionalShape,
    unknownShape,
} from 'object-shape-tester';
import {
    ApprovalDecision,
    ApprovalKind,
    AuthBilling,
    RuntimeMode,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadStatus,
} from '../../build-api.js';
import {parseReasoningEffort, parseReasoningEfforts} from '../../util/reasoning-effort.js';
import {agentStormSkillsDir} from '../agent-storm-skills.js';
import {agentToolServerName} from '../agent-tool-server.js';
import {
    antigravityAvailableCommandShape,
    classifyAntigravityCommands,
    dispatchAntigravitySkillMentions,
    readAntigravitySkills,
} from './antigravity-commands.js';
import {
    AntigravityLoginKind,
    antigravityPlanHomesDirName,
    createAntigravityEnv,
    findAntigravityAuthMethodId,
    findAntigravityBuiltinSkillsDirInHome,
    findAntigravityLogin,
    findAntigravityUserLoginHome,
    findSharedAntigravityHome,
    prepareAntigravityHome,
    removeAntigravityConversation,
    type AntigravityLogin,
} from './antigravity-home.js';
import {
    acpPromptResultShape,
    acpToolCallShape,
    createAntigravityPermissionOutcome,
    describeAntigravityToolCall,
    readAntigravityApprovalKind,
    readAntigravityUsage,
} from './antigravity-items.js';
import {hasSkillMention} from './claude-commands.js';
import {startJsonRpcProcess} from './json-rpc-process.js';
import {
    type ProviderAdapter,
    type ProviderSession,
    type SessionModelSettings,
} from './provider-session.js';

/**
 * `agy` reports quota exhaustion only as error message text, such as its `RESOURCE_EXHAUSTED`
 * status.
 */
const quotaErrorPattern =
    /RESOURCE_EXHAUSTED|exhausted your quota|quota (?:exceeded|exhausted)|(?:usage|rate) limit (?:reached|exceeded)/i;

/** One of a session's settings, such as its model or thinking level, with the values it takes. */
const acpConfigOptionShape = defineShape({
    id: '',
    currentValue: unknownShape(),
    options: optionalShape([unknownShape()], {
        alsoUndefined: true,
    }),
});

const acpConfigValueShape = defineShape({
    value: '',
    name: '',
});

/** What `session/new`, `session/resume`, and `session/set_config_option` report back. */
const acpSessionSettingsShape = defineShape({
    configOptions: optionalShape([unknownShape()], {
        alsoUndefined: true,
    }),
    modes: optionalShape(
        defineShape({
            currentModeId: '',
            availableModes: [
                {
                    id: '',
                },
            ],
        }),
        {
            alsoUndefined: true,
        },
    ),
});

const acpNewSessionShape = defineShape({
    sessionId: '',
});

const acpSessionUpdateShape = defineShape({
    sessionId: '',
    update: {
        sessionUpdate: '',
    },
});

const acpTextChunkShape = defineShape({
    content: {
        type: 'text',
        text: '',
    },
});

const acpCommandsUpdateShape = defineShape({
    availableCommands: [
        antigravityAvailableCommandShape,
    ],
});

const acpConfigUpdateShape = defineShape({
    configOptions: [unknownShape()],
});

const acpModeUpdateShape = defineShape({
    currentModeId: '',
});

const acpPermissionRequestShape = defineShape({
    toolCall: unknownShape(),
    options: [
        {
            optionId: '',
            kind: '',
        },
    ],
});

/**
 * Antigravity's session mode for each runtime mode, and whether its permission requests pass
 * unasked.
 */
const antigravityRuntimeModes: Readonly<
    Record<RuntimeMode, Readonly<{modeId: string; isAutoApproved: boolean}>>
> = {
    [RuntimeMode.Supervised]: {
        modeId: 'default',
        isAutoApproved: false,
    },
    [RuntimeMode.AutoAcceptEdits]: {
        modeId: 'accept-edits',
        isAutoApproved: false,
    },
    [RuntimeMode.Auto]: {
        modeId: 'auto',
        isAutoApproved: false,
    },
    [RuntimeMode.FullAccess]: {
        modeId: 'auto',
        isAutoApproved: true,
    },
};

const loginUsageAuthMethods: Readonly<Record<AntigravityLoginKind, UsageAuthMethod>> = {
    [AntigravityLoginKind.UserLogin]: UsageAuthMethod.Plan,
    [AntigravityLoginKind.Plan]: UsageAuthMethod.Plan,
    [AntigravityLoginKind.ApiKey]: UsageAuthMethod.ApiKey,
};

function readConfigOptions(configOptions: ReadonlyArray<unknown> | undefined) {
    return (configOptions || []).filter((option) => {
        return checkValidShape(option, acpConfigOptionShape);
    });
}

/** A setting's current value and the values it takes, or undefined when the session lacks it. */
function findConfigOption({
    configOptions,
    id,
}: Readonly<{
    configOptions: ReadonlyArray<typeof acpConfigOptionShape.runtimeType>;
    id: string;
}>) {
    const option = configOptions.find((listed) => listed.id === id);
    return option
        ? {
              currentValue: check.isString(option.currentValue) ? option.currentValue : '',
              values: (option.options || []).filter((value) => {
                  return checkValidShape(value, acpConfigValueShape);
              }),
          }
        : undefined;
}

/**
 * Antigravity's low-cost model variants, cheapest first. Helium costs the same per token as
 * Hydrogen but writes fewer output tokens.
 */
const smallAntigravityVariants = [
    'helium',
    'hydrogen',
];

/**
 * The cheapest of the login's models `modelIds`, for a small job like a thread title. Undefined
 * when it has none of `smallAntigravityVariants`.
 */
function findSmallAntigravityModel(modelIds: ReadonlyArray<string>) {
    return smallAntigravityVariants
        .map((variant) => {
            return modelIds.find((id) => id.endsWith(`-${variant}`));
        })
        .find((id) => id != undefined);
}

/** Answers every request Agent Storm doesn't handle, declining a permission request. */
function declineRequest(method: string): Promise<unknown> {
    if (method === 'session/request_permission') {
        return Promise.resolve({
            outcome: {
                outcome: 'cancelled',
            },
        });
    }
    return Promise.reject(
        new Error(`Agent Storm doesn't support Antigravity's ${method} request.`),
    );
}

/** Starts `agy acp` in `login`'s home, readying the home first. */
async function startAntigravity({
    login,
    env,
    ...params
}: Readonly<
    SelectFrom<
        Parameters<typeof startJsonRpcProcess>[0],
        {
            cwd: true;
            processHost: true;
            onNotification: true;
            onRequest: true;
            onUnmatchedResponse: true;
            onExit: true;
        }
    > & {
        login: AntigravityLogin;
        /** Unset inherits the server's. */
        env: Readonly<Record<string, string | undefined>> | undefined;
    }
>) {
    await prepareAntigravityHome(login);
    return await startJsonRpcProcess({
        ...params,
        command: 'agy',
        args: [
            'acp',
            '--disable-telemetry',
            '--gemini-dir',
            login.home,
        ],
        label: 'Antigravity',
        includesJsonRpcVersion: true,
        env: createAntigravityEnv({
            env: env || process.env,
            login,
        }),
    });
}

type AntigravityRpc = Awaited<ReturnType<typeof startAntigravity>>;

async function initializeAntigravity({
    rpc,
    login,
}: Readonly<{rpc: Readonly<AntigravityRpc>; login: AntigravityLogin}>) {
    await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
            fs: {
                readTextFile: false,
                writeTextFile: false,
            },
            terminal: false,
        },
        clientInfo: {
            name: 'agent-storm',
            title: 'Agent Storm',
            version: '0.0.0',
        },
    });
    await rpc.request('authenticate', {
        methodId: findAntigravityAuthMethodId(login),
    });
}

/**
 * Runs `use` in a session started only for it, then deletes the conversation, which `agy` otherwise
 * lists with the user's.
 */
async function useThrowawaySession<T>({
    dataDir,
    cwd,
    env,
    onNotification,
    use,
}: Readonly<{
    dataDir: string;
    cwd: string;
    /**
     * Replaces the environment `agy` runs with, and picks its login as a thread's owner environment
     * does. Unset runs in the user's own login.
     */
    env: Record<string, string> | undefined;
    onNotification?: ((method: string, params: unknown) => void) | undefined;
    use(
        params: Readonly<{
            rpc: AntigravityRpc;
            sessionId: string;
            settings: typeof acpSessionSettingsShape.runtimeType;
            /** Rejects once `agy` exits. */
            exit: Promise<never>;
        }>,
    ): Promise<T>;
}>) {
    const login = findAntigravityLogin({
        dataDir,
        ownerEnv: env || {},
    });
    const exit = Promise.withResolvers<never>();
    /** Only raced against `use`'s own work, so an exit after that finishes is no failure. */
    exit.promise.catch(() => undefined);
    const rpc = await startAntigravity({
        login,
        cwd,
        env,
        onNotification(method, params) {
            onNotification?.(method, params);
        },
        onRequest: declineRequest,
        onExit(reason) {
            exit.reject(new Error(reason));
        },
    });
    const session = {
        id: '',
    };
    try {
        await initializeAntigravity({
            rpc,
            login,
        });
        const response = await rpc.request('session/new', {
            cwd,
            mcpServers: [],
        });
        assertValidShape(response, acpNewSessionShape);
        assertValidShape(response, acpSessionSettingsShape);
        session.id = response.sessionId;
        return await use({
            rpc,
            sessionId: response.sessionId,
            settings: response,
            exit: exit.promise,
        });
    } finally {
        if (session.id) {
            await rpc
                .request('session/close', {
                    sessionId: session.id,
                })
                .catch(() => undefined);
        }
        rpc.stop();
        if (session.id) {
            await removeAntigravityConversation({
                home: login.home,
                sessionId: session.id,
            });
        }
    }
}

/**
 * Finds Antigravity's built-in skills folder under `dataDir`, checking the default user login home
 * first and then any signed-in plan login home.
 */
async function findAntigravityBuiltinSkillsDir(dataDir: string) {
    const plansDir = join(dataDir, antigravityPlanHomesDirName);
    const planEntries = await readdir(plansDir).catch(() => []);
    return await awaitedFind(
        [
            findAntigravityUserLoginHome(dataDir),
            ...planEntries.map((planEntry) => join(plansDir, planEntry)),
        ].map(findAntigravityBuiltinSkillsDirInHome),
        async (candidate) => !!(await lstat(candidate).catch(() => undefined)),
    );
}

/**
 * Runs Antigravity through `agy acp`, the Agent Client Protocol, as T3 Code does
 * (`pingdotgg/t3code` `apps/server/src/provider/acp/`). Each login runs in a Gemini home of its own
 * under `dataDir`.
 */
export function createAntigravityProvider({dataDir}: Readonly<{dataDir: string}>): ProviderAdapter {
    return {
        /**
         * A model's thinking levels are listed only while it's the session's model, so each model
         * is picked in turn.
         */
        async listModels({cwd, env}) {
            return await useThrowawaySession({
                dataDir,
                cwd,
                env,
                async use({rpc, sessionId, settings}) {
                    const modelOption = findConfigOption({
                        configOptions: readConfigOptions(settings.configOptions),
                        id: 'model',
                    });
                    return await awaitedBlockingMap(modelOption?.values || [], async (model) => {
                        const isDefault = model.value === modelOption?.currentValue;
                        const modelSettings = isDefault
                            ? settings
                            : await rpc.request('session/set_config_option', {
                                  sessionId,
                                  configId: 'model',
                                  value: model.value,
                              });
                        assertValidShape(modelSettings, acpSessionSettingsShape);
                        const thoughtLevel = findConfigOption({
                            configOptions: readConfigOptions(modelSettings.configOptions),
                            id: 'thought_level',
                        });
                        return {
                            id: model.value,
                            name: model.name,
                            description: '',
                            isDefault,
                            isLegacy: false,
                            supportedEfforts: parseReasoningEfforts(
                                thoughtLevel?.values.map(({value}) => value),
                            ),
                            defaultEffort: parseReasoningEffort(thoughtLevel?.currentValue),
                            speedTiers: [],
                            supportsUltracode: false,
                        };
                    });
                },
            });
        },
        async listCommands({cwd}) {
            const commands = Promise.withResolvers<typeof acpCommandsUpdateShape.runtimeType>();
            const [
                availableCommands,
                skills,
            ] = await Promise.all([
                useThrowawaySession({
                    dataDir,
                    cwd,
                    env: undefined,
                    onNotification(method, params) {
                        if (
                            method === 'session/update' &&
                            checkValidShape(params, acpSessionUpdateShape) &&
                            params.update.sessionUpdate === 'available_commands_update' &&
                            checkValidShape(params.update, acpCommandsUpdateShape)
                        ) {
                            commands.resolve(params.update);
                        }
                    },
                    async use({exit}) {
                        const update = await wrapPromiseInTimeout(
                            {
                                seconds: 10,
                            },
                            Promise.race([
                                commands.promise,
                                exit,
                            ]),
                        );
                        return update.availableCommands;
                    },
                }),
                findAntigravityBuiltinSkillsDir(dataDir).then((builtinSkillsDir) => {
                    return readAntigravitySkills({
                        cwd,
                        home: homedir(),
                        sharedHome: findSharedAntigravityHome(),
                        builtinSkillsDir,
                        agentStormSkillsDir,
                    });
                }),
            ]);
            return classifyAntigravityCommands({
                availableCommands,
                skills,
            });
        },
        async generateTitle({cwd, model, prompt, env}) {
            const reply = {
                text: '',
            };
            return await useThrowawaySession({
                dataDir,
                cwd,
                env,
                onNotification(method, params) {
                    if (
                        method === 'session/update' &&
                        checkValidShape(params, acpSessionUpdateShape) &&
                        params.update.sessionUpdate === 'agent_message_chunk' &&
                        checkValidShape(params.update, acpTextChunkShape)
                    ) {
                        reply.text += params.update.content.text;
                    }
                },
                async use({rpc, sessionId, settings, exit}) {
                    const titleModel =
                        findSmallAntigravityModel(
                            findConfigOption({
                                configOptions: readConfigOptions(settings.configOptions),
                                id: 'model',
                            })?.values.map(({value}) => value) || [],
                        ) || model;
                    if (titleModel) {
                        await rpc.request('session/set_config_option', {
                            sessionId,
                            configId: 'model',
                            value: titleModel,
                        });
                    }
                    /** Not every model has a low thinking level. */
                    await rpc
                        .request('session/set_config_option', {
                            sessionId,
                            configId: 'thought_level',
                            value: 'low',
                        })
                        .catch(() => undefined);
                    await Promise.race([
                        rpc.request('session/prompt', {
                            sessionId,
                            prompt: [
                                {
                                    type: 'text',
                                    text: prompt,
                                },
                            ],
                        }),
                        exit,
                    ]);
                    return reply.text;
                },
            });
        },
        readAuthBilling({ownerEnv}) {
            return Promise.resolve(
                findAntigravityLogin({
                    dataDir,
                    ownerEnv,
                }).kind === AntigravityLoginKind.ApiKey
                    ? AuthBilling.AntigravityApiKey
                    : AuthBilling.AntigravityPlan,
            );
        },
        async start({
            cwd,
            model,
            effort,
            runtimeMode,
            providerSessionId,
            sink,
            agentTools,
            env,
            ownerEnv,
            processHost,
        }) {
            const login = findAntigravityLogin({
                dataDir,
                ownerEnv,
            });
            const state: {
                sessionId: string;
                runtimeMode: RuntimeMode;
                modelSettings: SessionModelSettings;
                configOptions: ReadonlyArray<typeof acpConfigOptionShape.runtimeType>;
                /**
                 * Empty until Antigravity names it, which a process taken over after a restart
                 * hasn't.
                 */
                modeId: string;
                availableModeIds: ReadonlyArray<string>;
                isTurnActive: boolean;
                isStopped: boolean;
                /** The message or thinking being streamed, which ends when anything else arrives. */
                streamingText:
                    | {
                          providerItemId: string;
                          kind: ThreadItemKind;
                          text: string;
                      }
                    | undefined;
                /**
                 * Every update to each tool call so far, merged, since each carries only what
                 * changed.
                 */
                toolCalls: Map<string, typeof acpToolCallShape.runtimeType>;
            } = {
                sessionId: providerSessionId || '',
                runtimeMode,
                modelSettings: {
                    model,
                    effort,
                    speedTier: undefined,
                    isUltracodeEnabled: false,
                },
                configOptions: [],
                modeId: '',
                availableModeIds: [],
                isTurnActive: false,
                isStopped: false,
                streamingText: undefined,
                toolCalls: new Map(),
            };

            function readSettings(
                settings: Readonly<Partial<typeof acpSessionSettingsShape.runtimeType>>,
            ) {
                if (settings.configOptions) {
                    state.configOptions = readConfigOptions(settings.configOptions);
                }
                if (settings.modes) {
                    state.modeId = settings.modes.currentModeId;
                    state.availableModeIds = settings.modes.availableModes.map(({id}) => id);
                }
            }

            async function finishStreamingText() {
                const streamingText = state.streamingText;
                state.streamingText = undefined;
                if (streamingText) {
                    await sink.putItem({
                        ...streamingText,
                        title: '',
                        status: ThreadItemStatus.Completed,
                    });
                }
            }

            async function appendText({
                kind,
                text,
            }: Readonly<{kind: ThreadItemKind; text: string}>) {
                if (state.streamingText?.kind !== kind) {
                    await finishStreamingText();
                    state.streamingText = {
                        providerItemId: randomUUID(),
                        kind,
                        text: '',
                    };
                    await sink.putItem({
                        ...state.streamingText,
                        title: '',
                        status: ThreadItemStatus.InProgress,
                    });
                }
                state.streamingText.text += text;
                sink.appendDelta({
                    providerItemId: state.streamingText.providerItemId,
                    delta: text,
                });
            }

            async function putToolCall(update: unknown) {
                if (!checkValidShape(update, acpToolCallShape)) {
                    return undefined;
                }
                await finishStreamingText();
                const toolCall = {
                    ...state.toolCalls.get(update.toolCallId),
                    ...update,
                };
                state.toolCalls.set(toolCall.toolCallId, toolCall);
                await sink.putItem(describeAntigravityToolCall(toolCall));
                return toolCall;
            }

            const updateHandlers: Readonly<
                Record<string, (update: Readonly<Record<string, unknown>>) => Promise<void> | void>
            > = {
                async agent_message_chunk(update) {
                    if (checkValidShape(update, acpTextChunkShape)) {
                        await appendText({
                            kind: ThreadItemKind.AssistantMessage,
                            text: update.content.text,
                        });
                    }
                },
                async agent_thought_chunk(update) {
                    if (checkValidShape(update, acpTextChunkShape)) {
                        await appendText({
                            kind: ThreadItemKind.Reasoning,
                            text: update.content.text,
                        });
                    }
                },
                async tool_call(update) {
                    await putToolCall(update);
                },
                async tool_call_update(update) {
                    await putToolCall(update);
                },
                config_option_update(update) {
                    if (checkValidShape(update, acpConfigUpdateShape)) {
                        readSettings(update);
                    }
                },
                current_mode_update(update) {
                    if (checkValidShape(update, acpModeUpdateShape)) {
                        state.modeId = update.currentModeId;
                    }
                },
            };

            async function finishTurn(result: unknown) {
                state.isTurnActive = false;
                await finishStreamingText();
                if (!checkValidShape(result, acpPromptResultShape)) {
                    await sink.setStatus(ThreadStatus.Idle);
                    return;
                }
                const usage = readAntigravityUsage({
                    result,
                    model:
                        findConfigOption({
                            configOptions: state.configOptions,
                            id: 'model',
                        })?.currentValue || state.modelSettings.model,
                    dedupeKey: randomUUID(),
                });
                if (usage) {
                    const authMethod = loginUsageAuthMethods[login.kind];
                    await sink.recordUsage({
                        ...usage,
                        isPlanCovered: authMethod === UsageAuthMethod.Plan,
                        authMethod,
                    });
                }
                if (result.stopReason === 'refusal') {
                    await sink.addErrorNotice('Antigravity refused to continue.');
                    await sink.setStatus(ThreadStatus.Failed);
                } else {
                    await sink.setStatus(ThreadStatus.Idle);
                }
            }

            async function failTurn(error: unknown) {
                state.isTurnActive = false;
                await finishStreamingText();
                if (!state.isStopped) {
                    const message = extractErrorMessage(error);
                    await sink.addErrorNotice(message);
                    await sink.setStatus(ThreadStatus.Failed);
                    if (quotaErrorPattern.test(message)) {
                        sink.reportPlanLimitReached({
                            resetsAt: undefined,
                            didFinishReply: false,
                        });
                    }
                }
            }

            async function reportExit(reason: string) {
                await sink.addErrorNotice(reason);
                await sink.setStatus(ThreadStatus.Failed);
            }

            const rpc = await startAntigravity({
                login,
                cwd,
                env,
                processHost,
                async onNotification(method, params) {
                    if (
                        method === 'session/update' &&
                        checkValidShape(params, acpSessionUpdateShape)
                    ) {
                        await updateHandlers[params.update.sessionUpdate]?.(params.update);
                    }
                },
                async onRequest(method, params) {
                    if (method !== 'session/request_permission') {
                        return await declineRequest(method);
                    }
                    assertValidShape(params, acpPermissionRequestShape);
                    /** Merged last, the request's diff is only the part the edit replaces. */
                    const toolCall = await putToolCall(params.toolCall);
                    const item = toolCall ? describeAntigravityToolCall(toolCall) : undefined;
                    const decision = antigravityRuntimeModes[state.runtimeMode].isAutoApproved
                        ? ApprovalDecision.Approve
                        : await sink.requestApproval({
                              kind: toolCall
                                  ? readAntigravityApprovalKind(toolCall)
                                  : ApprovalKind.Permission,
                              title: item?.title || 'A tool',
                              detail: item?.text || '',
                              reason: '',
                          });
                    return createAntigravityPermissionOutcome({
                        options: params.options,
                        decision,
                    });
                },
                async onUnmatchedResponse(response) {
                    /**
                     * The end of a turn the server before a restart started, which the same
                     * daemon-hosted process still answers.
                     */
                    if (checkValidShape(response.result, acpPromptResultShape)) {
                        await finishTurn(response.result);
                    }
                },
                onExit(reason) {
                    sink.endSession();
                    /**
                     * An idle process that exits cost no work, and the next message starts a new
                     * one.
                     */
                    if (!state.isStopped && state.isTurnActive) {
                        void reportExit(reason);
                    }
                },
            });

            async function setConfigOption({
                configId,
                value,
            }: Readonly<{configId: string; value: string}>) {
                const response = await rpc.request('session/set_config_option', {
                    sessionId: state.sessionId,
                    configId,
                    value,
                });
                assertValidShape(response, acpSessionSettingsShape);
                readSettings(response);
            }

            /** An effort the model lacks is left out, rather than failing the session. */
            async function applyModelSettings() {
                const modelOption = findConfigOption({
                    configOptions: state.configOptions,
                    id: 'model',
                });
                if (
                    state.modelSettings.model &&
                    modelOption?.currentValue !== state.modelSettings.model
                ) {
                    await setConfigOption({
                        configId: 'model',
                        value: state.modelSettings.model,
                    });
                }
                const thoughtLevel = findConfigOption({
                    configOptions: state.configOptions,
                    id: 'thought_level',
                });
                const effort = state.modelSettings.effort;
                if (
                    effort &&
                    thoughtLevel?.currentValue !== effort &&
                    thoughtLevel?.values.some(({value}) => value === effort)
                ) {
                    await setConfigOption({
                        configId: 'thought_level',
                        value: effort,
                    });
                }
            }

            async function applyRuntimeMode() {
                const {modeId} = antigravityRuntimeModes[state.runtimeMode];
                /**
                 * A process taken over after a restart hasn't named its modes, so the mode is
                 * tried.
                 */
                if (
                    modeId !== state.modeId &&
                    (!state.availableModeIds.length || state.availableModeIds.includes(modeId))
                ) {
                    await rpc.request('session/set_mode', {
                        sessionId: state.sessionId,
                        modeId,
                    });
                    state.modeId = modeId;
                }
            }

            try {
                /**
                 * Otherwise already initialized, with the session loaded, by the server before a
                 * restart.
                 */
                if (rpc.isNew || !providerSessionId) {
                    await initializeAntigravity({
                        rpc,
                        login,
                    });
                    const sessionParams = {
                        cwd,
                        mcpServers: [
                            ...getObjectTypedEntries(agentTools.readMcpHubUrls()).map(
                                ([
                                    name,
                                    url,
                                ]) => {
                                    return {
                                        type: 'http',
                                        name,
                                        url,
                                        headers: [
                                            {
                                                name: 'Authorization',
                                                value: `Bearer ${agentTools.token}`,
                                            },
                                        ],
                                    };
                                },
                            ),
                            {
                                type: 'http',
                                name: agentToolServerName,
                                url: agentTools.url,
                                headers: [
                                    {
                                        name: 'Authorization',
                                        value: `Bearer ${agentTools.token}`,
                                    },
                                ],
                            },
                        ],
                    };
                    const response = await rpc.request(
                        providerSessionId ? 'session/resume' : 'session/new',
                        providerSessionId
                            ? {
                                  ...sessionParams,
                                  sessionId: providerSessionId,
                              }
                            : sessionParams,
                    );
                    assertValidShape(response, acpSessionSettingsShape);
                    readSettings(response);
                    if (!providerSessionId) {
                        assertValidShape(response, acpNewSessionShape);
                        state.sessionId = response.sessionId;
                        await sink.setProviderSessionId(response.sessionId);
                    }
                }
                await applyModelSettings();
                await applyRuntimeMode();
            } catch (error) {
                state.isStopped = true;
                rpc.stop();
                throw error;
            }

            return {
                async send({text, userTextStart}) {
                    state.isTurnActive = true;
                    const promptText = hasSkillMention(text.slice(userTextStart))
                        ? dispatchAntigravitySkillMentions({
                              text,
                              skills: await readAntigravitySkills({
                                  cwd,
                                  home: homedir(),
                                  sharedHome: findSharedAntigravityHome(),
                                  builtinSkillsDir: findAntigravityBuiltinSkillsDirInHome(
                                      login.home,
                                  ),
                                  agentStormSkillsDir,
                              }),
                              mentionsFrom: userTextStart,
                          })
                        : text;
                    /** Answered only once the turn ends, so not awaited. */
                    void rpc
                        .request('session/prompt', {
                            sessionId: state.sessionId,
                            prompt: [
                                {
                                    type: 'text',
                                    text: promptText,
                                },
                            ],
                        })
                        .then(finishTurn)
                        .catch(failTurn)
                        .catch(() => undefined);
                },
                async setRuntimeMode(newRuntimeMode) {
                    state.runtimeMode = newRuntimeMode;
                    await applyRuntimeMode();
                },
                async setModel(settings) {
                    state.modelSettings = settings;
                    await applyModelSettings();
                },
                interrupt() {
                    rpc.notify('session/cancel', {
                        sessionId: state.sessionId,
                    });
                    return Promise.resolve();
                },
                hasScheduledWork() {
                    return false;
                },
                stop() {
                    state.isStopped = true;
                    rpc.stop();
                },
            } satisfies ProviderSession;
        },
    };
}
