// cspell:word cwds
import {parseCodexRateLimits} from '@agent-storm/plugin-usage/src/server/codex-plan-limits.js';
import {
    UsageAuthMethod,
    type PlanLimits,
    type PlanLimitWindow,
} from '@agent-storm/plugin-usage/src/usage-api.js';
import {check} from '@augment-vir/assert';
import {
    awaitedForEach,
    getObjectTypedValues,
    removeDuplicates,
    wrapInTry,
    type SelectFrom,
} from '@augment-vir/common';
import {runCommand} from 'agent-storm-util';
import {sep} from 'node:path';
import {
    assertValidShape,
    checkValidShape,
    defineShape,
    nullableShape,
    optionalShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {
    ApprovalDecision,
    ApprovalKind,
    AuthBilling,
    ComposerCommandKind,
    ComposerCommandSource,
    RuntimeMode,
    ThreadItemKind,
    ThreadStatus,
} from '../../build-api.js';
import {parseReasoningEffort, parseReasoningEfforts} from '../../util/reasoning-effort.js';
import {agentStormSkillsDir, claudePluginName} from '../agent-storm-skills.js';
import {skillMentionPattern, syncedSkillsFolder} from './claude-commands.js';
import {codexCliUpdater} from './codex-cli-updater.js';
import {codexDecisions, describeCodexItem, readCodexTokenUsage} from './codex-items.js';
import {createCodexMcpConfig, createCodexMcpControl} from './codex-mcp.js';
import {
    codexVariantsByCapability,
    findLegacyCodexModelIds,
    findSmallestCodexModelId,
    parseCodexModelId,
} from './codex-models.js';
import {customProviderUrlEnvName, startCodexRpc, type CodexRpc} from './codex-rpc.js';
import {sortModelsByCapability} from './model-capability.js';
import {
    type ProviderAdapter,
    type ProviderItem,
    type ProviderSession,
    type SessionModelSettings,
} from './provider-session.js';

const threadResponseShape = defineShape({
    thread: {
        id: '',
    },
    /** The model the thread runs, which names the default model when none was picked. */
    model: optionalShape(nullableShape(''), {
        alsoUndefined: true,
    }),
});

const threadReadResponseShape = defineShape({
    thread: {
        status: {
            /** `active` while a turn runs. */
            type: '',
        },
    },
});

const turnResponseShape = defineShape({
    turn: {
        id: '',
    },
});

const itemNotificationShape = defineShape({
    item: {
        id: '',
    },
});

const deltaNotificationShape = defineShape({
    itemId: '',
    delta: '',
});

const turnNotificationShape = defineShape({
    turn: {
        id: '',
        status: '',
        error: optionalShape(
            nullableShape(
                defineShape({
                    message: '',
                    codexErrorInfo: optionalShape(unknownShape(), {
                        alsoUndefined: true,
                    }),
                }),
            ),
            {
                alsoUndefined: true,
            },
        ),
    },
});

const accountResponseShape = defineShape({
    account: nullableShape(
        defineShape({
            /** `chatgpt` for a ChatGPT plan login, `apiKey` for an API key. */
            type: '',
        }),
    ),
});

const codexHttpErrorShape = recordShape({
    keys: '',
    values: {
        httpStatusCode: nullableShape(0),
    },
});

const codexLimitErrorNames = [
    'usageLimitExceeded',
    'rateLimitExceeded',
    'apiKeySpendLimitExceeded',
    'projectSpendLimitExceeded',
    'organizationSpendLimitExceeded',
];

export function isCodexLimitError(info: unknown) {
    return (
        check.isIn(info, codexLimitErrorNames) ||
        (checkValidShape(info, codexHttpErrorShape) &&
            getObjectTypedValues(info).some((detail) => detail.httpStatusCode === 429))
    );
}

function findSpentCodexWindow(windows: ReadonlyArray<PlanLimitWindow>) {
    return windows
        .filter(({usedPercent}) => usedPercent >= 100)
        .toSorted((first, second) => (second.resetsAt ?? 0) - (first.resetsAt ?? 0))[0];
}

export function resolveCodexPlanLimit(
    {windows, problem}: Readonly<SelectFrom<PlanLimits, {windows: true; problem: true}>>,
    previousReset: number | null | undefined,
) {
    if (problem || !windows.length) {
        return previousReset;
    }
    const spent = findSpentCodexWindow(windows);
    if (!spent) {
        return undefined;
    }
    return spent.resetsAt && spent.resetsAt > Date.now() ? spent.resetsAt : previousReset;
}

export function readSpentCodexWindow(params: unknown) {
    return wrapInTry(() => findSpentCodexWindow(parseCodexRateLimits(params).windows), {
        fallbackValue: undefined,
    });
}

/** The turn an item or delta notification belongs to. */
const turnIdParamsShape = defineShape({
    turnId: '',
});

/** The Codex thread a notification is about. */
const threadIdParamsShape = defineShape({
    threadId: '',
});

const approvalRequestShape = defineShape({
    itemId: '',
    command: optionalShape(nullableShape(''), {
        alsoUndefined: true,
    }),
    reason: optionalShape(nullableShape(''), {
        alsoUndefined: true,
    }),
});

/** An MCP elicitation Codex sends to ask before running an MCP tool. */
const mcpToolApprovalRequestShape = defineShape({
    serverName: '',
    _meta: {
        codex_approval_kind: '',
        tool_name: '',
        tool_params: unknownShape(),
    },
});

/** Codex's answer to an MCP tool's approval for each decision. */
const codexMcpToolDecisions: Readonly<Record<ApprovalDecision, Readonly<Record<string, unknown>>>> =
    {
        [ApprovalDecision.Approve]: {
            action: 'accept',
            content: {},
        },
        [ApprovalDecision.ApproveForSession]: {
            action: 'accept',
            content: {},
            _meta: {
                persist: 'session',
            },
        },
        [ApprovalDecision.Decline]: {
            action: 'decline',
        },
    };

const modelListResponseShape = defineShape({
    data: [
        {
            model: '',
            displayName: '',
            description: '',
            hidden: false,
            isDefault: false,
            defaultReasoningEffort: '',
            supportedReasoningEfforts: [
                {
                    reasoningEffort: '',
                },
            ],
            serviceTiers: optionalShape(
                [
                    {
                        id: '',
                        name: '',
                    },
                ],
                {
                    alsoUndefined: true,
                },
            ),
        },
    ],
});

const skillListResponseShape = defineShape({
    data: [
        {
            skills: [
                {
                    name: '',
                    description: '',
                    shortDescription: nullableShape(''),
                    path: '',
                    scope: '',
                    enabled: false,
                    pluginId: nullableShape(''),
                },
            ],
        },
    ],
});

/** Where each of Codex's skill scopes is defined. */
const codexSkillSources: Readonly<Record<string, ComposerCommandSource>> = {
    repo: ComposerCommandSource.Repo,
    user: ComposerCommandSource.Personal,
    system: ComposerCommandSource.BuiltIn,
};

/**
 * Codex's enabled skills as composer commands, each with the `SKILL.md` it runs. When several share
 * a name, the personal one keeps it and the others are qualified with their source, such as
 * `repo:review`, so the composer can tell them apart.
 */
async function listCodexSkills({cwd, rpc}: Readonly<{cwd: string; rpc: Readonly<CodexRpc>}>) {
    const response = await rpc.request('skills/list', {
        cwds: [
            cwd,
        ],
    });
    assertValidShape(response, skillListResponseShape);
    /** Codex lists a skill once per folder it finds a copy in. */
    const skills = removeDuplicates(
        response.data.flatMap((entry) => entry.skills),
        ({path}) => path,
    ).filter(({enabled}) => enabled);
    const skillsByName = Map.groupBy(skills, ({name}) => name);
    return skills.map((skill) => {
        /**
         * Codex qualifies Agent Storm's skills with the name in the `plugin.json` beside their
         * folder, and lists them with the user's.
         */
        const source = skill.name.startsWith(`${claudePluginName}:`)
            ? ComposerCommandSource.AgentStorm
            : skill.pluginId
              ? ComposerCommandSource.Plugin
              : skill.path.includes(`${sep}skills${sep}${syncedSkillsFolder}${sep}`)
                ? ComposerCommandSource.Synced
                : codexSkillSources[skill.scope] || ComposerCommandSource.Other;
        const sameNamed = skillsByName.get(skill.name) || [];
        const plainNamed =
            sameNamed.find(({scope}) => {
                return codexSkillSources[scope] === ComposerCommandSource.Personal;
            }) || sameNamed[0];
        return {
            skillName: skill.name,
            path: skill.path,
            command: {
                name: skill === plainNamed ? skill.name : `${source}:${skill.name}`,
                description: skill.shortDescription || skill.description,
                argumentHint: '',
                kind: ComposerCommandKind.Skill,
                source,
            },
        };
    });
}

/** Codex's visible model list, with the model it marks as its default. */
async function readCodexModels(rpc: Readonly<CodexRpc>) {
    const response = await rpc.request('model/list', {
        limit: 100,
    });
    assertValidShape(response, modelListResponseShape);
    return response.data.filter((model) => !model.hidden);
}

export async function initializeCodexRpc(rpc: Readonly<CodexRpc>) {
    await rpc.request('initialize', {
        clientInfo: {
            name: 'agent-storm',
            title: 'Agent Storm',
            version: '0.0.0',
        },
        capabilities: null,
    });
    rpc.notify('initialized');
    /** Gives the process Agent Storm's own skills. */
    await rpc.request('skills/extraRoots/set', {
        extraRoots: [
            agentStormSkillsDir,
        ],
    });
}

const workspaceWriteSandbox = {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
};

/** The approval and sandbox settings `turn/start` takes for each runtime mode. */
const codexRuntimeModes: Readonly<
    Record<
        RuntimeMode,
        Readonly<{
            approvalPolicy: string;
            approvalsReviewer: string;
            sandboxPolicy: Readonly<Record<string, unknown>>;
        }>
    >
> = {
    [RuntimeMode.Supervised]: {
        /** `untrusted` asks even before running `cat`. */
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: {
            type: 'readOnly',
            networkAccess: false,
        },
    },
    [RuntimeMode.AutoAcceptEdits]: {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: workspaceWriteSandbox,
    },
    [RuntimeMode.Auto]: {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandboxPolicy: workspaceWriteSandbox,
    },
    [RuntimeMode.FullAccess]: {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: {
            type: 'dangerFullAccess',
        },
    },
};

/** The API key Codex logs in with instead of its own login, when the owner set one. */
function findOwnerApiKey(ownerEnv: Readonly<Record<string, string>>) {
    return ownerEnv.CODEX_API_KEY || ownerEnv.OPENAI_API_KEY;
}

/**
 * Logs Codex in with `apiKey`, since `codex app-server` ignores `CODEX_API_KEY` and
 * `OPENAI_API_KEY`.
 */
async function logInWithApiKey(rpc: Readonly<CodexRpc>, apiKey: string | undefined) {
    if (apiKey) {
        await rpc.request('account/login/start', {
            type: 'apiKey',
            apiKey,
        });
    }
}

/** How `codex login status` starts for each login that bills a plan or an API key. */
const codexLoginStatusBillings = [
    {
        prefix: 'Logged in using ChatGPT',
        billing: AuthBilling.CodexPlan,
    },
    {
        prefix: 'API key configured',
        billing: AuthBilling.CodexApiKey,
    },
] as const;

/**
 * Runs Codex through `codex app-server`. The thread's runtime mode sets Codex's sandbox and when it
 * asks, from the next turn on.
 */
export const codexProvider: ProviderAdapter = {
    cliUpdater: codexCliUpdater,
    async listModels({cwd, env}) {
        const apiKey = findOwnerApiKey(env || {});
        const rpc = await startCodexRpc({
            cwd,
            env,
            isAuthEphemeral: !!apiKey,
            onNotification() {},
            onRequest(method) {
                throw new Error(`Agent Storm doesn't support Codex's ${method} request.`);
            },
            onExit() {},
        });
        try {
            await initializeCodexRpc(rpc);
            await logInWithApiKey(rpc, apiKey);
            const visibleModels = await readCodexModels(rpc);
            const legacyModelIds = findLegacyCodexModelIds(
                visibleModels.map((model) => model.model),
            );
            return sortModelsByCapability({
                models: visibleModels.map((model) => {
                    return {
                        id: model.model,
                        name: model.displayName,
                        description: model.description,
                        isDefault: model.isDefault,
                        isLegacy: legacyModelIds.includes(model.model),
                        supportedEfforts: parseReasoningEfforts(
                            model.supportedReasoningEfforts.map((option) => option.reasoningEffort),
                        ),
                        defaultEffort: parseReasoningEffort(model.defaultReasoningEffort),
                        speedTiers: (model.serviceTiers || []).map((tier) => {
                            return {
                                id: tier.id,
                                name: tier.name,
                            };
                        }),
                        supportsUltracode: false,
                    };
                }),
                variantsByCapability: codexVariantsByCapability,
                parseModel(model) {
                    return parseCodexModelId(model.id);
                },
            });
        } finally {
            rpc.stop();
        }
    },
    /** Codex's own slash commands aren't listed: it reads them only from its terminal UI. */
    async listCommands({cwd}) {
        const rpc = await startCodexRpc({
            cwd,
            onNotification() {},
            onRequest(method) {
                throw new Error(`Agent Storm doesn't support Codex's ${method} request.`);
            },
            onExit() {},
        });
        try {
            await initializeCodexRpc(rpc);
            return (
                await listCodexSkills({
                    rpc,
                    cwd,
                })
            ).map(({command}) => command);
        } finally {
            rpc.stop();
        }
    },
    async openMcpControl({cwd, env, agentTools}) {
        const rpc = await startCodexRpc({
            cwd,
            env,
            onNotification() {},
            onRequest(method) {
                throw new Error(`Agent Storm doesn't support Codex's ${method} request.`);
            },
            onExit() {},
        });
        try {
            await initializeCodexRpc(rpc);
            /** Codex lists a thread's servers only with the thread, which gets the hub's servers. */
            const threadResponse = await rpc.request('thread/start', {
                cwd,
                ephemeral: true,
                config: createCodexMcpConfig({
                    agentTools,
                    mcpServers: {},
                }),
            });
            assertValidShape(threadResponse, threadResponseShape);
            return {
                ...createCodexMcpControl({
                    rpc,
                    threadId: threadResponse.thread.id,
                }),
                close() {
                    rpc.stop();
                },
            };
        } catch (error) {
            rpc.stop();
            throw error;
        }
    },
    async generateTitle({cwd, model, prompt, env}) {
        const reply = {
            text: '',
        };
        const turn = Promise.withResolvers<void>();
        const apiKey = findOwnerApiKey(env || {});
        const rpc = await startCodexRpc({
            cwd,
            env,
            isAuthEphemeral: !!apiKey,
            onNotification(method, params) {
                if (
                    method === 'item/agentMessage/delta' &&
                    checkValidShape(params, deltaNotificationShape)
                ) {
                    reply.text += params.delta;
                } else if (method === 'turn/completed') {
                    turn.resolve();
                }
            },
            onRequest(method) {
                throw new Error(`Agent Storm doesn't support Codex's ${method} request.`);
            },
            onExit(reason) {
                turn.reject(new Error(reason));
            },
        });
        try {
            await initializeCodexRpc(rpc);
            await logInWithApiKey(rpc, apiKey);
            const threadResponse = await rpc.request('thread/start', {
                cwd,
                /** A custom provider's relay can't run Codex's own models. */
                model:
                    (env?.[customProviderUrlEnvName]
                        ? undefined
                        : findSmallestCodexModelId(
                              (await readCodexModels(rpc)).map((listed) => listed.model),
                          )) ||
                    model ||
                    null,
                ephemeral: true,
            });
            assertValidShape(threadResponse, threadResponseShape);
            await rpc.request('turn/start', {
                threadId: threadResponse.thread.id,
                approvalPolicy: 'never',
                sandboxPolicy: {
                    type: 'readOnly',
                    networkAccess: false,
                },
                effort: 'low',
                input: [
                    {
                        type: 'text',
                        text: prompt,
                        text_elements: [],
                    },
                ],
            });
            await turn.promise;
            return reply.text;
        } finally {
            rpc.stop();
        }
    },
    async readAuthBilling({cwd, env, ownerEnv}) {
        if (findOwnerApiKey(ownerEnv)) {
            return AuthBilling.CodexApiKey;
        }
        return await wrapInTry(
            async () => {
                /** Codex prints its login status to stderr, and ignores API key variables. */
                const {stderr} = await runCommand(
                    'codex',
                    [
                        'login',
                        'status',
                    ],
                    {
                        cwd,
                        env,
                        timeout: {
                            seconds: 10,
                        },
                    },
                );
                return codexLoginStatusBillings.find(({prefix}) => stderr.startsWith(prefix))
                    ?.billing;
            },
            {
                /** Codex isn't installed, or isn't logged in, which exits nonzero. */
                fallbackValue: undefined,
            },
        );
    },
    async start({
        cwd,
        model,
        effort,
        speedTier,
        runtimeMode,
        providerSessionId,
        sink,
        agentTools,
        env,
        ownerEnv,
        tools,
        processHost,
    }) {
        const state: {
            runtimeMode: RuntimeMode;
            /** Unset until Codex starts a new thread. */
            codexThreadId: string | undefined;
            turnId: string | undefined;
            isStopped: boolean;
            /** The latest description of each item, which a file change's approval shows. */
            items: Map<string, ProviderItem>;
            /** Codex takes these per turn, so a change mid-turn applies from the next message. */
            modelSettings: SessionModelSettings;
            /**
             * The model Codex said the thread runs when it started it, for usage before the first
             * turn this server starts. A process taken over from before a restart said it then, so
             * it gets the model a turn would run now instead.
             */
            startedModel: string;
            /** The model the latest turn ran, once a turn has started. */
            turnModel: string;
            /** Codex is signed in with a ChatGPT plan, which pays for its tokens. */
            isPlanLogin: boolean;
            /** One of the plan's windows is used up, so what Codex still spends isn't covered. */
            spentWindow: ReturnType<typeof readSpentCodexWindow>;
            /**
             * Token usage Codex sent while the session was still reading its model and login,
             * recorded once it has them.
             */
            earlyUsageParams: ReadonlyArray<unknown> | undefined;
        } = {
            runtimeMode,
            modelSettings: {
                model,
                effort,
                speedTier,
                isUltracodeEnabled: false,
            },
            codexThreadId: providerSessionId || undefined,
            turnId: undefined,
            isStopped: false,
            items: new Map(),
            startedModel: '',
            turnModel: '',
            isPlanLogin: false,
            spentWindow: undefined,
            earlyUsageParams: [],
        };
        const notificationHandlers: Readonly<
            Record<string, (params: unknown) => Promise<void> | void>
        > = {
            async 'item/started'(params) {
                await putItem(params, false);
            },
            async 'item/completed'(params) {
                await putItem(params, true);
            },
            async 'turn/started'(params) {
                if (checkValidShape(params, turnNotificationShape)) {
                    state.turnId = params.turn.id;
                    /** A goal starts its next turn itself, with no message from Agent Storm. */
                    await sink.setStatus(ThreadStatus.Running);
                }
            },
            async 'turn/completed'(params) {
                if (!checkValidShape(params, turnNotificationShape)) {
                    return;
                }
                state.turnId = undefined;
                if (params.turn.status === 'failed') {
                    await sink.addErrorNotice(
                        params.turn.error?.message || 'Codex failed the turn.',
                    );
                    await sink.setStatus(ThreadStatus.Failed);
                } else {
                    await sink.setStatus(ThreadStatus.Idle);
                }
                const didFinishReply = params.turn.status === 'completed';
                const resetsAt = state.spentWindow?.resetsAt;
                if (
                    (params.turn.status === 'failed' &&
                        isCodexLimitError(params.turn.error?.codexErrorInfo)) ||
                    (didFinishReply &&
                        state.isPlanLogin &&
                        state.spentWindow &&
                        (resetsAt == undefined || resetsAt > Date.now()))
                ) {
                    sink.reportPlanLimitReached({
                        resetsAt: resetsAt && resetsAt > Date.now() ? resetsAt : undefined,
                        didFinishReply,
                    });
                }
            },
            async 'thread/tokenUsage/updated'(params) {
                /**
                 * Codex taken over from before a restart sends its backlog while the session is
                 * still reading the model and login. Waiting for them here would deadlock: their
                 * responses queue behind this notification.
                 */
                if (state.earlyUsageParams) {
                    state.earlyUsageParams = [
                        ...state.earlyUsageParams,
                        params,
                    ];
                    return;
                }
                await recordTokenUsage(params);
            },
            'account/rateLimits/updated'(params) {
                state.spentWindow = readSpentCodexWindow(params);
                sink.reportRateLimitsChanged();
            },
            'item/agentMessage/delta': appendDelta,
            'item/reasoning/summaryTextDelta': appendDelta,
            'item/commandExecution/outputDelta': appendDelta,
            'item/plan/delta': appendDelta,
        };

        function appendDelta(params: unknown) {
            if (checkValidShape(params, deltaNotificationShape)) {
                sink.appendDelta({
                    providerItemId: params.itemId,
                    delta: params.delta,
                });
            }
        }

        async function reportExit(reason: string) {
            await sink.addErrorNotice(reason);
            await sink.setStatus(ThreadStatus.Failed);
        }

        async function putItem(params: unknown, isCompleted: boolean) {
            if (!checkValidShape(params, itemNotificationShape)) {
                return;
            }
            const item = describeCodexItem({
                item: params.item,
                isCompleted,
            });
            if (item) {
                state.items.set(item.providerItemId, item);
                await sink.putItem(item);
            }
        }

        const requestHandlers: Readonly<Record<string, (params: unknown) => Promise<unknown>>> = {
            async 'item/commandExecution/requestApproval'(params) {
                assertValidShape(params, approvalRequestShape);
                const command =
                    params.command || state.items.get(params.itemId)?.title || 'A command';
                return {
                    decision:
                        codexDecisions[
                            await sink.requestApproval({
                                kind: ApprovalKind.Command,
                                title: command,
                                detail: command,
                                reason: params.reason || '',
                            })
                        ],
                };
            },
            async 'item/fileChange/requestApproval'(params) {
                assertValidShape(params, approvalRequestShape);
                const item = state.items.get(params.itemId);
                return {
                    decision:
                        codexDecisions[
                            await sink.requestApproval({
                                kind: ApprovalKind.FileChange,
                                title: item?.title || 'A file change',
                                detail: item?.kind === ThreadItemKind.FileChange ? item.text : '',
                                reason: params.reason || '',
                            })
                        ],
                };
            },
            async 'mcpServer/elicitation/request'(params) {
                if (
                    !checkValidShape(params, mcpToolApprovalRequestShape) ||
                    params._meta.codex_approval_kind !== 'mcp_tool_call'
                ) {
                    /** Agent Storm shows Codex's MCP tool approvals, not a server's own forms. */
                    return {
                        action: 'cancel',
                    };
                }
                return codexMcpToolDecisions[
                    await sink.requestApproval({
                        kind: ApprovalKind.Permission,
                        title: `${params.serverName}.${params._meta.tool_name}`,
                        detail: JSON.stringify(params._meta.tool_params, undefined, 4),
                        reason: '',
                    })
                ];
            },
        };

        const apiKey = findOwnerApiKey(ownerEnv);
        const rpc = await startCodexRpc({
            cwd,
            env,
            isAuthEphemeral: !!apiKey,
            processHost,
            async onNotification(method, params) {
                /**
                 * A subagent is a Codex thread of its own in this process, and its turns start and
                 * end while this thread's turn is still running.
                 */
                const isSubagentNotification =
                    !!state.codexThreadId &&
                    checkValidShape(params, threadIdParamsShape) &&
                    params.threadId !== state.codexThreadId;
                if (
                    isSubagentNotification &&
                    (method === 'turn/started' || method === 'turn/completed')
                ) {
                    return;
                }
                /** Codex taken over mid-turn only names the turn in what it sends next. */
                if (
                    !isSubagentNotification &&
                    !state.turnId &&
                    method !== 'turn/completed' &&
                    checkValidShape(params, turnIdParamsShape)
                ) {
                    state.turnId = params.turnId;
                }
                await notificationHandlers[method]?.(params);
            },
            async onRequest(method, params) {
                const handler = requestHandlers[method];
                if (!handler) {
                    throw new Error(`Agent Storm doesn't support Codex's ${method} request.`);
                }
                return await handler(params);
            },
            onExit(reason) {
                sink.endSession();
                /** An idle process that exits cost no work, and the next message starts a new one. */
                if (!state.isStopped && state.turnId) {
                    void reportExit(reason);
                }
            },
        });

        try {
            if (!rpc.isNew && providerSessionId) {
                /** Already initialized, with the thread loaded, by the server before a restart. */
                state.isPlanLogin = await readIsPlanLogin();
                state.startedModel = await wrapInTry(
                    async () => {
                        return (await resolveTurnModel()).model;
                    },
                    {
                        fallbackValue: '',
                    },
                );
                await recordEarlyUsage();
                /**
                 * The daemon hands what Codex wrote while no server was attached to the next server
                 * that attaches, and a server restarted again before handling it loses it,
                 * `turn/completed` included.
                 */
                const threadRead = await wrapInTry(
                    async () => {
                        return await rpc.request('thread/read', {
                            threadId: providerSessionId,
                        });
                    },
                    {
                        fallbackValue: undefined,
                    },
                );
                if (
                    checkValidShape(threadRead, threadReadResponseShape) &&
                    threadRead.thread.status.type !== 'active'
                ) {
                    await sink.setStatus(ThreadStatus.Idle);
                }
                return createSession(providerSessionId);
            }
            /**
             * A process the server before a restart started, but didn't save a thread id from, is
             * already initialized, and Codex rejects a second `initialize`.
             */
            if (rpc.isNew) {
                await initializeCodexRpc(rpc);
            }
            await logInWithApiKey(rpc, apiKey);
            state.isPlanLogin = await readIsPlanLogin();
            const threadOptions = {
                cwd,
                model: model || null,
                config: {
                    /**
                     * Codex's default cuts the repo's `AGENTS.md` files off at 32 KiB, silently
                     * dropping the rest of a large repo's instructions.
                     */
                    project_doc_max_bytes: 1024 * 1024,
                    ...createCodexMcpConfig({
                        agentTools,
                        mcpServers: tools?.mcpServers || {},
                    }),
                },
            };
            const threadResponse = await rpc.request(
                providerSessionId ? 'thread/resume' : 'thread/start',
                providerSessionId
                    ? {
                          ...threadOptions,
                          threadId: providerSessionId,
                          /**
                           * Codex otherwise answers with the thread's whole history on one stdout line,
                           * which a long thread grows past the pty daemon's line limit.
                           */
                          excludeTurns: true,
                      }
                    : threadOptions,
            );
            assertValidShape(threadResponse, threadResponseShape);
            state.startedModel = threadResponse.model || '';
            state.codexThreadId = threadResponse.thread.id;
            await recordEarlyUsage();
            await sink.setProviderSessionId(threadResponse.thread.id);
            return createSession(threadResponse.thread.id);
        } catch (error) {
            state.isStopped = true;
            rpc.stop();
            throw error;
        }

        async function recordTokenUsage(params: unknown) {
            const usage = readCodexTokenUsage({
                params,
                model: state.turnModel || state.startedModel,
                speedTier: state.modelSettings.speedTier,
            });
            if (usage) {
                await sink.recordUsage({
                    ...usage,
                    isPlanCovered: state.isPlanLogin && !state.spentWindow,
                    authMethod: state.isPlanLogin ? UsageAuthMethod.Plan : UsageAuthMethod.ApiKey,
                });
            }
        }

        async function recordEarlyUsage() {
            const earlyUsageParams = state.earlyUsageParams || [];
            state.earlyUsageParams = undefined;
            await awaitedForEach(earlyUsageParams, recordTokenUsage);
        }

        async function readIsPlanLogin() {
            return await wrapInTry(
                async () => {
                    const response = await rpc.request('account/read', {
                        refreshToken: false,
                    });
                    return (
                        checkValidShape(response, accountResponseShape) &&
                        response.account?.type === 'chatgpt'
                    );
                },
                {
                    fallbackValue: false,
                },
            );
        }

        /**
         * The thread's model and effort, with an unpicked one filled in from Codex's model list,
         * the same source the model picker labels it from. Left unset, Codex runs `config.toml`'s
         * `model` and `model_reasoning_effort` instead, which need not match what the picker
         * shows.
         */
        async function resolveTurnModel() {
            if (state.modelSettings.model && state.modelSettings.effort) {
                return {
                    model: state.modelSettings.model,
                    effort: state.modelSettings.effort,
                };
            }
            const models = await readCodexModels(rpc);
            const model = models.find((listed) => {
                return state.modelSettings.model
                    ? listed.model === state.modelSettings.model
                    : listed.isDefault;
            });
            return {
                model: state.modelSettings.model || model?.model || '',
                effort:
                    state.modelSettings.effort ||
                    parseReasoningEffort(model?.defaultReasoningEffort),
            };
        }

        function createSession(codexThreadId: string): ProviderSession {
            return {
                mcp: createCodexMcpControl({
                    rpc,
                    threadId: codexThreadId,
                }),
                async send({text, userTextStart}) {
                    const userText = text.slice(userTextStart);
                    const turnModel = await resolveTurnModel();
                    /**
                     * Codex runs a `$name` mention only when one skill has that name, so each
                     * mention also names its skill's file. A qualified name goes back to the
                     * skill's own name, the only one Codex knows.
                     */
                    const mentionedNames = [
                        ...userText.matchAll(skillMentionPattern),
                    ].map((match) => match[2]);
                    const mentionedSkills = mentionedNames.length
                        ? (
                              await listCodexSkills({
                                  rpc,
                                  cwd,
                              })
                          ).filter(({command}) => {
                              return mentionedNames.includes(command.name);
                          })
                        : [];
                    const turnText = userText.replaceAll(
                        skillMentionPattern,
                        (match, space: string, name: string) => {
                            const skill = mentionedSkills.find(({command}) => {
                                return command.name === name;
                            });
                            return skill ? `${space}$${skill.skillName}` : match;
                        },
                    );
                    const turnResponse = await rpc.request('turn/start', {
                        threadId: codexThreadId,
                        cwd,
                        ...codexRuntimeModes[state.runtimeMode],
                        /** A bot's standalone Codex run gets these as `--add-dir`. */
                        ...(tools?.additionalDirectories.length &&
                        codexRuntimeModes[state.runtimeMode].sandboxPolicy === workspaceWriteSandbox
                            ? {
                                  sandboxPolicy: {
                                      ...workspaceWriteSandbox,
                                      writableRoots: tools.additionalDirectories,
                                  },
                              }
                            : {}),
                        serviceTier: state.modelSettings.speedTier || 'default',
                        ...(turnModel.model
                            ? {
                                  model: turnModel.model,
                              }
                            : {}),
                        ...(turnModel.effort
                            ? {
                                  effort: turnModel.effort,
                              }
                            : {}),
                        input: [
                            {
                                type: 'text',
                                text: text.slice(0, userTextStart) + turnText,
                                text_elements: [],
                            },
                            ...mentionedSkills.map((skill) => {
                                return {
                                    type: 'skill',
                                    name: skill.skillName,
                                    path: skill.path,
                                };
                            }),
                        ],
                    });
                    assertValidShape(turnResponse, turnResponseShape);
                    state.turnId = turnResponse.turn.id;
                    state.turnModel = turnModel.model;
                },
                setRuntimeMode(newRuntimeMode) {
                    state.runtimeMode = newRuntimeMode;
                },
                setModel(settings) {
                    state.modelSettings = settings;
                },
                async interrupt() {
                    if (state.turnId) {
                        await rpc.request('turn/interrupt', {
                            threadId: codexThreadId,
                            turnId: state.turnId,
                        });
                    }
                },
                hasScheduledWork() {
                    return false;
                },
                stop() {
                    state.isStopped = true;
                    rpc.stop();
                },
            };
        }
    },
};

/**
 * Throws unless `env` points Codex at a custom provider's relay, so a custom provider's prompt
 * never goes to OpenAI instead.
 */
function assertCustomProviderUrl(env: Readonly<Record<string, string>> | undefined) {
    if (!env?.[customProviderUrlEnvName]) {
        throw new Error('Add an API key for this custom provider to run it.');
    }
}

/** Runs Codex against a custom provider, which the custom provider's auth method picks. */
export const codexCustomProvider: ProviderAdapter = {
    ...codexProvider,
    /** Codex's own adapter already updates the CLI this runs. */
    cliUpdater: undefined,
    /** The picker lists a custom provider's models from the custom provider itself. */
    listModels() {
        return Promise.resolve([]);
    },
    checkSpeedTier: undefined,
    async generateTitle(params) {
        assertCustomProviderUrl(params.env);
        return await codexProvider.generateTitle(params);
    },
    readAuthBilling() {
        return Promise.resolve(AuthBilling.CustomApiKey);
    },
    async start(params) {
        assertCustomProviderUrl(params.env);
        return await codexProvider.start(params);
    },
};
