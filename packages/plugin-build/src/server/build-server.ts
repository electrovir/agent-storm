import {
    allowedThreadOrigins,
    type BuildServerExports,
    canAccessActivity,
    canAccessFolder,
    canAccessPane,
    findContainingRepoPath,
    findNewThreadOrigin,
    getMemberAccess,
    type OwnerAudience,
    PaneKind,
    type PluginThreadsTarget,
    type PluginThreadTarget,
    sidebarThreadOrigins,
    toOwnerAudience,
    ViewerFileStatus,
    viewerPaneId,
    voiceActivityId,
} from '@agent-storm/common';
// cspell:words unarchive unarchived unarchives unarchiving unpushed
import {
    definePluginServer,
    type HostedProcessAttachment,
    type PluginCallHandlers,
} from '@agent-storm/core/server';
import {readClaudePlanLimits} from '@agent-storm/plugin-usage/src/server/claude-plan-limits.js';
import {
    type PlanLimits,
    UsageAuthMethod,
    UsageProvider,
} from '@agent-storm/plugin-usage/src/usage-api.js';
import {usageExportsKey} from '@agent-storm/plugin-usage/src/usage-exports.js';
import {assertWrap, check, waitUntil} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    awaitedFilter,
    awaitedForEach,
    createCuid2,
    extractErrorMessage,
    getEnumValues,
    getOrSetFromMap,
    log,
    mapObjectValues,
    type MaybePromise,
    omitObjectKeys,
    type PartialWithUndefined,
    PromiseQueue,
    removeDuplicates,
    retry,
    type SelectFrom,
    wrapInTry,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {doesPathContain} from '@augment-vir/node';
import {
    assertFolderTrusted,
    gitTimeout,
    hasErrorCode,
    isFolderTrusted,
    normalizePath,
    readGitWorktrees,
    runCommand,
    tracePerfSpan,
} from 'agent-storm-util';
import {
    type AnyDuration,
    calculateRelativeDate,
    convertDuration,
    createFullDateInUserTimezone,
    getNowInUtcTimezone,
    toJsDate,
    toLocaleString,
} from 'date-vir';
import {createHash, randomUUID} from 'node:crypto';
import {addAbortListener} from 'node:events';
import {stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {checkValidShape} from 'object-shape-tester';
import {
    aiChatTabLabel,
    AiProvider,
    ApprovalDecision,
    ApprovalKind,
    type ApprovalRequest,
    AuthBilling,
    AuthMethodKind,
    authMethodKinds,
    authScopesByOrigin,
    buildApi,
    BuildOnboardingStep,
    busyThreadStatuses,
    type ChatThreadId,
    type ComposerCommand,
    findMcpTargetKey,
    isTabName,
    type McpTarget,
    PlanResetOutcome,
    providerLabels,
    RuntimeMode,
    selectVisibleCustomProviders,
    type SidebarThreadId,
    sidebarThreadRequestShape,
    sidebarThreadShape,
    type Thread,
    type ThreadItem,
    ThreadItemKind,
    ThreadItemStatus,
    type ThreadOrigin,
    threadRequestShape,
    threadShape,
    ThreadStatus,
    toThreadScope,
    usageProviders,
} from '../build-api.js';
import {
    canFallBackTo,
    filterUsableAuthMethods,
    findLoginAuthMethod,
    isBackgroundAuthPicked,
    isPlanSpent,
    listAuthMethodCandidates,
    readAuthDefaults,
} from '../util/auth-default-settings.js';
import {
    type ModelDefault,
    readModelDefaults,
    resolveThreadModelDefault,
} from '../util/model-default-settings.js';
import {claudePluginName} from './agent-storm-skills.js';
import {startAgentToolServer} from './agent-tool-server.js';
import {agentToolInstructions, agentTools} from './agent-tools.js';
import {
    readAntigravityPlanHomeLimits,
    removeAntigravityPlanHome,
    runAntigravityPlanSignIn,
} from './antigravity-plan-login.js';
import {
    openAuthMethodStore,
    providerAuthEnvNames,
    type StoredAuthMethod,
} from './auth-method-store.js';
import {openBuildDatabase} from './build-database.js';
import {checkChatImage, readChatImage} from './chat-images.js';
import {startClaudeMcpLoginSync} from './claude-mcp-logins.js';
import {
    createClaudePlanHomeEnv,
    removeClaudePlanHome,
    runClaudePlanLogin,
} from './claude-plan-login.js';
import {createClaudeSessionStore, moveInlineImages} from './claude-session-store.js';
import {createCliUpdates} from './cli-updates.js';
import {
    findSharedCodexHome,
    linkCodexPlanHome,
    readCodexPlanHomeLimits,
    redeemCodexPlanHomeResetCredit,
    removeCodexPlanHome,
    runCodexPlanSignIn,
} from './codex-plan-login.js';
import {buildContextHandoff, handoffMessageKinds} from './context-handoff.js';
import {readCustomProviderModelNames, toCustomProviderModels} from './custom-provider-models.js';
import {startCustomProviderRelay} from './custom-provider-relay.js';
import {openCustomProviderStore} from './custom-provider-store.js';
import {readFolderEnv} from './folder-env.js';
import {openListingCache} from './listing-cache.js';
import {applyMcpChange} from './mcp-control.js';
import {startMcpHub} from './mcp-hub.js';
import {createModelListings} from './model-listings.js';
import {readPathEntries} from './path-entries.js';
import {resolvePlanLimit} from './plan-limit.js';
import {assertPluginLaunchOwner, type PluginLaunch} from './plugin-launch.js';
import {createAntigravityProvider} from './providers/antigravity-provider.js';
import {openClaudeSdk} from './providers/claude-sdk.js';
import {codexCustomProvider, codexProvider} from './providers/codex-provider.js';
import {customProviderUrlEnvName} from './providers/codex-rpc.js';
import {
    filterStringEnv,
    type McpControl,
    type ProviderAdapter,
    type ProviderProcessHost,
    type ProviderRequestId,
    type ProviderSession,
    type ProviderSink,
} from './providers/provider-session.js';
import {buildResumeMessage} from './resume-message.js';
import {appendUpload, readUpload, saveUpload} from './save-upload.js';
import {openSpeedTierProblemStore} from './speed-tier-problem-store.js';
import {
    createThreadTitle,
    createThreadTitlePrompt,
    createWorktreeName,
    isPlaceholderWorktreeName,
    parseGeneratedTabName,
    parseGeneratedTitle,
    titleMessageKinds,
} from './thread-names.js';
import {createThreadNotifier} from './thread-notifications.js';
import {
    askUserRequestIdPrefix,
    createThreadStore,
    firstThreadItemOrder,
    interruptedTurnNotice,
    toSidebarAudienceRow,
} from './thread-store.js';
import {trimArchivedThreads} from './trim-archived-threads.js';
import {addShellCommandContext, runUserShellCommand} from './user-shell.js';
import {readViewerFile, resolveViewerPath, revealViewerFile} from './viewer-file.js';
import {createVoiceCalls} from './voice-call.js';
import {findUnthreadedWorktrees} from './worktree-threads.js';

const ok = {
    ok: true,
} as const;

/**
 * Tells the agent whether its provider bills a plan or an API key, as one of `claude-plan`,
 * `claude-api-key`, `codex-plan`, or `codex-api-key` (an `AuthBilling`), such as to keep sensitive
 * data away from a plan that may not handle it. Unset when Agent Storm can't tell: for
 * `ANTHROPIC_AUTH_TOKEN` or a cloud provider's credentials, or when the provider's CLI can't report
 * how it logs in.
 */
const authKindEnvName = 'AGENT_STORM_AUTH_KIND';

/**
 * `true` when the thread's auth method allows restricted data, such as PHI. Unset otherwise,
 * including while the thread's owner logs in with its own credentials.
 */
const restrictedDataEnvName = 'AGENT_STORM_ALLOWS_RESTRICTED_DATA';

/**
 * Tells a thread's agent, and the skills it runs, which Agent Storm thread it is, so they know
 * Agent Storm's tools exist even while a call to them fails.
 */
const threadIdEnvName = 'AGENT_STORM_THREAD_ID';

/** Prefixes a thread's id to name its provider process in the daemon. */
const hostedProcessIdPrefix = 'build:';

/**
 * The prefix from when the plugin's id was `build-v2`. The daemon outlives the server, so processes
 * started then keep this prefix until they stop.
 */
const legacyHostedProcessIdPrefix = 'build-v2:';

function readPrefixedThreadIds({
    processIds,
    prefix,
}: Readonly<{processIds: ReadonlyArray<string>; prefix: string}>) {
    return processIds
        .filter((processId) => processId.startsWith(prefix))
        .map((processId) => processId.slice(prefix.length));
}

type ThreadProvider = Readonly<{
    provider: AiProvider;
    customProviderId?: string | null | undefined;
}>;

function isSameProvider({
    first,
    second,
}: Readonly<{
    first: ThreadProvider;
    second: ThreadProvider;
}>) {
    return (
        first.provider === second.provider &&
        (first.customProviderId || undefined) === (second.customProviderId || undefined)
    );
}

/** Runs Agent Storm's skill that does a new worktree thread's work and opens a PR from it. */
const openWorktreeCommands: Readonly<Record<AiProvider, string>> = {
    [AiProvider.Claude]: `/${claudePluginName}:open-worktree`,
    [AiProvider.Codex]: `$${claudePluginName}:open-worktree`,
    [AiProvider.Antigravity]: '/open-worktree',
    [AiProvider.Custom]: `$${claudePluginName}:open-worktree`,
};

const usageAuthMethods: Readonly<Record<AuthBilling, UsageAuthMethod>> = {
    [AuthBilling.ClaudePlan]: UsageAuthMethod.Plan,
    [AuthBilling.ClaudeApiKey]: UsageAuthMethod.ApiKey,
    [AuthBilling.CodexPlan]: UsageAuthMethod.Plan,
    [AuthBilling.CodexApiKey]: UsageAuthMethod.ApiKey,
    [AuthBilling.AntigravityPlan]: UsageAuthMethod.Plan,
    [AuthBilling.AntigravityApiKey]: UsageAuthMethod.ApiKey,
    [AuthBilling.CustomApiKey]: UsageAuthMethod.ApiKey,
};

/** A kind without a `secretHint` gets its secret only from signing in. */
function assertSecretCanBePasted(kind: AuthMethodKind) {
    if (!authMethodKinds[kind].secretHint) {
        throw new Error(
            `A ${providerLabels[authMethodKinds[kind].provider]} ${authMethodKinds[kind].label} can only be added by signing in.`,
        );
    }
}

/** Wraps `task` so a call that starts while a previous call is still running does nothing. */
function skipWhileRunning(task: () => Promise<void>) {
    /** Mutated in place. */
    const state = {
        isRunning: false,
    };
    return async () => {
        if (state.isRunning) {
            return;
        }
        state.isRunning = true;
        try {
            await task();
        } finally {
            state.isRunning = false;
        }
    };
}

async function isFolderMissing(folder: string) {
    return await stat(folder).then(
        () => false,
        (error: unknown) => {
            return hasErrorCode(error, 'ENOENT');
        },
    );
}

export default definePluginServer({
    api: buildApi,
    async start({emit, dataDir, tempDir, host, waitForPlugin, setStartupStatus}) {
        const prismaClient = await openBuildDatabase({
            dataDir,
            onMigrating() {
                setStartupStatus('Optimizing database…');
            },
        });
        const voiceCalls = createVoiceCalls({
            emit,
            host: {
                listFolders: host.listFolders,
                loadSettings: host.loadSettings,
                findRequestUser: host.findRequestUser,
                runAsOwner: host.runAsOwner,
                async findSidebarThreadTitle(sidebarThreadId) {
                    return (await store.findSidebarThreadTitleDetails(sidebarThreadId))?.title;
                },
            },
        });
        const threadNotifier = createThreadNotifier({
            notify(params) {
                host.notify(params).catch((error: unknown) => {
                    log.warning(`Sending a notification failed: ${extractErrorMessage(error)}`);
                });
            },
            rescind(params) {
                host.rescindNotifications(params).catch((error: unknown) => {
                    log.warning(`Taking back a notification failed: ${extractErrorMessage(error)}`);
                });
            },
        });
        /**
         * Each thread's owner, folder, and origin, which decide whose windows get the thread's
         * events.
         */
        const threadAudiences = new Map<string, OwnerAudience>();
        /** Separate, since a sidebar thread can share its id with a chat of another origin. */
        const sidebarAudiences = new Map<string, OwnerAudience>();
        async function onThreadOpened({
            ownerUserId,
            repoPath,
            origin,
        }: Readonly<{
            ownerUserId?: string | null | undefined;
            repoPath: string;
            origin: ThreadOrigin;
        }>) {
            await host.unhideThreadRepos([
                toOwnerAudience({
                    ownerUserId,
                    repoPath,
                    origin,
                }),
            ]);
        }
        const store = createThreadStore({
            prismaClient,
            onThreadOpened,
            findRequestUser: host.findRequestUser,
            emit(event, data) {
                const thread =
                    event === 'threadChanged' && checkValidShape(data, threadShape)
                        ? data
                        : undefined;
                if (thread) {
                    threadAudiences.set(
                        thread.id,
                        toOwnerAudience({
                            ownerUserId: thread.ownerUserId,
                            repoPath: thread.repoPath,
                            origin: thread.origin,
                        }),
                    );
                }
                const sidebarThread =
                    event === 'sidebarThreadChanged' && checkValidShape(data, sidebarThreadShape)
                        ? data
                        : undefined;
                if (sidebarThread) {
                    sidebarAudiences.set(
                        sidebarThread.id,
                        toOwnerAudience(toSidebarAudienceRow(sidebarThread)),
                    );
                }
                const archivedSidebarThreadId =
                    event === 'sidebarThreadArchived' &&
                    checkValidShape(data, sidebarThreadRequestShape)
                        ? data.sidebarThreadId
                        : undefined;
                const sidebarThreadId = sidebarThread?.id || archivedSidebarThreadId;
                const threadId = thread?.id || ('threadId' in data ? data.threadId : undefined);
                emit(
                    event,
                    data,
                    (sidebarThreadId
                        ? sidebarAudiences.get(sidebarThreadId)
                        : check.isString(threadId) && threadAudiences.get(threadId)) || {},
                );
                if (thread) {
                    /** Stopping a thread after archiving it still changes it. */
                    if (thread.archivedAt == undefined) {
                        void voiceCalls.observeThread(thread);
                        threadNotifier.observeThread(thread);
                    }
                } else if (
                    event === 'threadArchived' &&
                    checkValidShape(data, threadRequestShape)
                ) {
                    threadNotifier.forgetThread(data.threadId);
                } else if (sidebarThread) {
                    if (sidebarThread.archivedAt == undefined) {
                        threadNotifier.observeSidebarThread(sidebarThread);
                    }
                } else if (archivedSidebarThreadId) {
                    threadNotifier.forgetSidebarThread(archivedSidebarThreadId);
                }
            },
        });
        async function refreshThreadAudiences() {
            (await store.listThreadOwners()).forEach(({id, ...row}) => {
                threadAudiences.set(id, toOwnerAudience(row));
            });
            (await store.listSidebarThreadOwners()).forEach(({id, ...row}) => {
                sidebarAudiences.set(id, toOwnerAudience(toSidebarAudienceRow(row)));
            });
        }
        function readHostedProcessIds() {
            return retry(1, () => host.listHostedProcessIds()).catch((error: unknown) => {
                log.warning(
                    `Listing AI Chat processes in the daemon failed. Interrupted work recovery is deferred. ${extractErrorMessage(error)}`,
                );
                return undefined;
            });
        }
        const initialProcessIdsRead = readHostedProcessIds();
        const providerStartup = Promise.all([
            openClaudeSdk({
                dataDir,
                sessionStore: createClaudeSessionStore(prismaClient),
                tempDir,
            }),
            openListingCache(dataDir),
            openSpeedTierProblemStore(dataDir),
        ]);
        /**
         * Node can report a rejection as unhandled while recovery and notification seeding are
         * pending.
         */
        void providerStartup.catch(() => undefined);
        await refreshThreadAudiences();
        store.removePluginLaunchEnv().catch((error: unknown) => {
            log.warning(
                `Removing plugin variables saved with threads failed: ${extractErrorMessage(error)}`,
            );
        });
        const stopFirstAdminListener = host.listenToFirstAdmin((adminUserId) => {
            store
                .adoptOwnerlessThreads(adminUserId)
                .then(refreshThreadAudiences)
                .catch((error: unknown) => {
                    log.warning(
                        `Giving the admin the threads from before accounts existed failed: ${extractErrorMessage(error)}`,
                    );
                });
        });
        /** Threads whose process the daemon still names with the legacy prefix. Mutated in place. */
        const legacyProcessThreadIds = new Set<string>();
        /**
         * Settles the work a restart interrupted against the daemon's surviving processes. When the
         * process list is unavailable, recovery is deferred and `isDeferred` is true.
         */
        async function settleInterruptedThreads(
            hostedProcessIds: ReadonlyArray<string> | undefined,
        ) {
            readPrefixedThreadIds({
                processIds: hostedProcessIds || [],
                prefix: legacyHostedProcessIdPrefix,
            }).forEach((threadId) => legacyProcessThreadIds.add(threadId));
            const liveThreadIds = [
                ...readPrefixedThreadIds({
                    processIds: hostedProcessIds || [],
                    prefix: hostedProcessIdPrefix,
                }),
                ...legacyProcessThreadIds,
            ].map((threadId) => threadId satisfies string as ChatThreadId);
            return {
                isDeferred: !hostedProcessIds,
                liveThreadIds,
                busyThreads: await store.settleInterruptedWork({
                    liveThreadIds: hostedProcessIds ? liveThreadIds : undefined,
                }),
            };
        }
        const settledThreads = await settleInterruptedThreads(await initialProcessIdsRead);
        const stopFolderPrListener = host.listenToFolderPrChanges((folder) => {
            threadNotifier.observeFolder(folder);
        });
        const [
            threads,
            sidebarThreads,
            folders,
        ] = await Promise.all([
            store.listNotificationThreads().catch((error: unknown) => {
                log.warning(
                    `Reading threads for notifications failed: ${extractErrorMessage(error)}`,
                );
                return [];
            }),
            store.listNotificationSidebarThreads().catch((error: unknown) => {
                log.warning(
                    `Reading sidebar threads for notifications failed: ${extractErrorMessage(error)}`,
                );
                return [];
            }),
            Promise.resolve()
                .then(() => host.listFolderPrStatuses())
                .catch((error: unknown) => {
                    log.warning(
                        `Reading folders for notifications failed: ${extractErrorMessage(error)}`,
                    );
                    return [];
                }),
        ]);
        threadNotifier.seed({
            threads,
            sidebarThreads,
            folders,
        });
        const [
            claudeSdk,
            listingCache,
            speedTierProblemStore,
        ] = await providerStartup;
        const providers: Record<AiProvider, ProviderAdapter> = {
            [AiProvider.Claude]: claudeSdk.provider,
            [AiProvider.Codex]: codexProvider,
            [AiProvider.Antigravity]: createAntigravityProvider({
                dataDir,
            }),
            [AiProvider.Custom]: codexCustomProvider,
        };
        const authMethodStore = openAuthMethodStore(dataDir);
        const customProviderStore = openCustomProviderStore(dataDir);
        const customProviderRelay = await startCustomProviderRelay({
            async findCustomProvider(id) {
                return await customProviderStore.find(id);
            },
            portFilePath: join(dataDir, 'custom-provider-relay-port'),
        });

        function emitSpeedTierProblems() {
            emit('speedTierProblemsChanged', {
                speedTierProblems: speedTierProblemStore.list(),
            });
        }

        /**
         * Gives the Usage plugin the saved auth methods' names, colors, and logos, which it shows
         * their usage under.
         */
        async function syncUsageAuthMethods() {
            try {
                const usageExports = await waitForPlugin(usageExportsKey);
                if (!usageExports) {
                    return;
                }
                const [
                    authMethods,
                    customProviders,
                ] = await Promise.all([
                    authMethodStore.list(),
                    customProviderStore.list(),
                ]);
                const customProvidersById = new Map<string, (typeof customProviders)[number]>();
                customProviders.forEach((provider) => {
                    getOrSetFromMap(customProvidersById, provider.id, () => provider);
                });
                await usageExports.syncSavedAuthMethods(
                    authMethods.map(({id, name, kind, color, customProviderId}) => {
                        const customProvider =
                            customProviderId == undefined
                                ? undefined
                                : customProvidersById.get(customProviderId);
                        return {
                            id,
                            name,
                            color: color || undefined,
                            provider: usageProviders[authMethodKinds[kind].provider],
                            authMethod: usageAuthMethods[authMethodKinds[kind].billing],
                            customProviderName: customProvider?.name,
                            customProviderBaseUrl: customProvider?.baseUrl,
                            customProviderColor: customProvider?.color || undefined,
                            customProviderLogoDataUrl: customProvider?.logoDataUrl || undefined,
                        };
                    }),
                );
            } catch (error) {
                log.warning(
                    `Telling the Usage plugin about the auth methods failed: ${extractErrorMessage(error)}`,
                );
            }
        }

        const shutdown = new AbortController();
        const authMethodRefreshTimers = new Map<number, ReturnType<typeof setTimeout>>();

        async function emitAuthMethods() {
            const authMethods = await authMethodStore.list();
            if (shutdown.signal.aborted) {
                return;
            }
            emit('authMethodsChanged', {
                authMethods,
            });
            void syncUsageAuthMethods();
        }

        function emitCustomProviders() {
            emit('customProvidersChanged', {});
            void syncUsageAuthMethods();
        }

        /** The custom provider's name for one of its threads, else the provider's label. */
        async function findProviderLabel({
            provider,
            customProviderId,
        }: Readonly<{provider: AiProvider; customProviderId: string | undefined}>) {
            return (
                (customProviderId && (await customProviderStore.find(customProviderId))?.name) ||
                providerLabels[provider]
            );
        }

        /** So pickers stop showing a fallback once its plan's limit resets. */
        function emitAuthMethodsAt(epochMilliseconds: number) {
            if (shutdown.signal.aborted || authMethodRefreshTimers.has(epochMilliseconds)) {
                return;
            }
            authMethodRefreshTimers.set(
                epochMilliseconds,
                setTimeout(() => {
                    authMethodRefreshTimers.delete(epochMilliseconds);
                    emitAuthMethods().catch(() => {
                        if (!shutdown.signal.aborted) {
                            log.warning('Refreshing saved logins after a plan limit reset failed.');
                        }
                    });
                }, epochMilliseconds - Date.now()),
            );
        }

        void authMethodStore.list().then(
            (authMethods) => {
                authMethods.forEach(({planLimitResetsAt}) => {
                    if (planLimitResetsAt) {
                        emitAuthMethodsAt(planLimitResetsAt);
                    }
                });
            },
            /** The calls that need the list report a file that doesn't parse. */
            () => undefined,
        );

        void syncUsageAuthMethods();

        /** Usage recorded before the Usage plugin stored thread origins gets them from here. */
        async function fillUsageThreadOrigins() {
            try {
                const usageExports = await waitForPlugin(usageExportsKey);
                await usageExports?.fillThreadOrigins(async () => {
                    return await store.listThreadOrigins();
                });
            } catch (error) {
                log.warning(
                    `Telling the Usage plugin about the thread origins failed: ${extractErrorMessage(error)}`,
                );
            }
        }

        void fillUsageThreadOrigins();

        /** The user's own login-shell environment, which saved plan logins run in. */
        async function readUserEnv() {
            return (await readFolderEnv(homedir())) || process.env;
        }

        /** Reads one saved auth method's plan usage. */
        type PlanLimitReader = (authMethod: Readonly<StoredAuthMethod>) => Promise<
            SelectFrom<
                PlanLimits,
                {
                    planName: true;
                    windows: true;
                    resetCreditCount: true;
                    resetCredits: true;
                }
            > & {
                /** What the plan billed beyond its limits this billing period, when it says. */
                overageSpentUsd?: number | undefined;
            }
        >;

        /** Reads the plan usage of each kind of saved auth method that bills a plan. */
        const savedPlanLimitReaders: Readonly<{
            [Kind in AuthMethodKind]: (typeof authMethodKinds)[Kind]['planUsage'] extends undefined
                ? undefined
                : PlanLimitReader;
        }> = {
            [AuthMethodKind.ClaudeApiKey]: undefined,
            async [AuthMethodKind.ClaudePlan]({secret}) {
                return await readClaudePlanLimits({
                    cwd: dataDir,
                    env: createClaudePlanHomeEnv({
                        env: await readUserEnv(),
                        planHome: secret,
                    }),
                });
            },
            [AuthMethodKind.CodexApiKey]: undefined,
            async [AuthMethodKind.CodexPlan]({secret}) {
                return await readCodexPlanHomeLimits({
                    env: await readUserEnv(),
                    planHome: secret,
                });
            },
            [AuthMethodKind.AntigravityApiKey]: undefined,
            [AuthMethodKind.CustomApiKey]: undefined,
            async [AuthMethodKind.AntigravityPlan]({secret}) {
                return await readAntigravityPlanHomeLimits({
                    cwd: dataDir,
                    env: await readUserEnv(),
                    planHome: secret,
                });
            },
        };
        /** Each saved plan login's latest plan usage, by auth method id. Mutated in place. */
        const planLoginLimits = new Map<
            string,
            Readonly<{
                readId: number;
                planLimits: PlanLimits;
            }>
        >();
        const planLoginReadIds = {
            lastStarted: 0,
        };

        /** So a failed or skipped reading after a restart still has the numbers from before it. */
        async function loadSavedPlanLimits() {
            try {
                const usageExports = await waitForPlugin(usageExportsKey);
                usageExports?.listLatestPlanLimits().forEach((planLimits) => {
                    planLoginLimits.set(planLimits.authMethodKey, {
                        readId: 0,
                        planLimits,
                    });
                });
            } catch (error) {
                log.warning(
                    `Loading the saved plan limits from the Usage plugin failed: ${extractErrorMessage(error)}`,
                );
            }
        }

        const savedPlanLimitsLoad = loadSavedPlanLimits();
        /** Each plan login's reading in progress, by auth method id. Mutated in place. */
        const planLoginReads = new Map<string, Promise<PlanLimits>>();
        /**
         * Each plan login's reading waiting out the gap between readings, by auth method id.
         * Mutated in place.
         */
        const planLoginReadTimers = new Map<string, ReturnType<typeof setTimeout>>();

        async function savePlanLimit(
            params: Parameters<typeof authMethodStore.setPlanLimitResetsAt>[0],
        ) {
            const isCurrentLogin = await authMethodStore.setPlanLimitResetsAt(params);
            if (isCurrentLogin) {
                await emitAuthMethods();
                if (params.resetsAt) {
                    emitAuthMethodsAt(params.resetsAt);
                }
            }
            return isCurrentLogin;
        }

        async function readPlanLoginLimitsNow(authMethodId: string) {
            const readId = ++planLoginReadIds.lastStarted;
            const checkedAt = Date.now();
            const authMethod = await authMethodStore.findWithSecret(authMethodId);
            const readPlanLimits = authMethod && savedPlanLimitReaders[authMethod.kind];
            if (!authMethod || !readPlanLimits) {
                throw new Error('Only a saved plan login has plan usage to read.');
            }
            const provider = usageProviders[authMethodKinds[authMethod.kind].provider];
            const latest = planLoginLimits.get(authMethodId)?.planLimits;
            const {planLimits, overageSpentUsd} = await readPlanLimits(authMethod).then(
                ({overageSpentUsd, ...reading}) => {
                    return {
                        planLimits: {
                            ...reading,
                            provider,
                            authMethodKey: authMethodId,
                            resetCreditCount: reading.resetCreditCount ?? latest?.resetCreditCount,
                            resetCredits: reading.resetCredits || latest?.resetCredits,
                            problem: undefined,
                            checkedAt,
                        } satisfies PlanLimits,
                        overageSpentUsd,
                    };
                },
                (error: unknown) => {
                    return {
                        planLimits: {
                            provider,
                            authMethodKey: authMethodId,
                            planName: latest?.planName,
                            windows: latest?.windows || [],
                            resetCreditCount: latest?.resetCreditCount,
                            resetCredits: latest?.resetCredits,
                            problem: extractErrorMessage(error),
                            checkedAt,
                        } satisfies PlanLimits,
                        overageSpentUsd: undefined,
                    };
                },
            );
            /** The saved login was replaced or deleted while its usage was being read. */
            const isSecretUnchanged = (await authMethodStore.listWithSecrets()).some(
                ({id, secret}) => {
                    return id === authMethodId && secret === authMethod.secret;
                },
            );
            if (!isSecretUnchanged) {
                throw new Error('The saved login changed while reading its plan usage.');
            }
            const current = planLoginLimits.get(authMethodId);
            if (current && current.readId > readId) {
                return current.planLimits;
            }
            planLoginLimits.set(authMethodId, {
                readId,
                planLimits,
            });
            emit('authPlanLimitsChanged', {
                authMethodId,
                planLimits,
            });
            waitForPlugin(usageExportsKey)
                .then(async (usageExports) => {
                    await usageExports?.recordSavedPlanLimits({
                        savedAuthMethodId: authMethodId,
                        planLimits,
                        overageSpentUsd,
                    });
                })
                .catch((error: unknown) => {
                    log.warning(
                        `Giving the Usage plugin a plan login's limits failed: ${extractErrorMessage(error)}`,
                    );
                });
            const spendsLogin = authMethodKinds[authMethod.kind].planUsage?.spendsLogin;
            if (spendsLogin) {
                const resetsAt = resolvePlanLimit(
                    {
                        ...planLimits,
                        windows: planLimits.windows.filter(spendsLogin),
                    },
                    authMethod.planLimitResetsAt,
                );
                if (resetsAt !== authMethod.planLimitResetsAt) {
                    await savePlanLimit({
                        authMethod,
                        resetsAt: resetsAt ?? undefined,
                    });
                }
            }
            return planLimits;
        }

        /** How old a plan login's latest reading, failed ones included, gets before a new one. */
        const planLoginMaxAges: Readonly<Record<UsageProvider, AnyDuration>> = {
            /** Claude refuses a login's usage requests with a 429 when they come too often. */
            [UsageProvider.Claude]: {
                minutes: 30,
            },
            [UsageProvider.Codex]: {
                minutes: 4,
            },
            [UsageProvider.Antigravity]: {
                minutes: 4,
            },
            [UsageProvider.Custom]: {
                minutes: 4,
            },
        };

        /**
         * Answers from the plan login's latest reading while it is younger than `maxAge`, or than
         * its provider's `planLoginMaxAges` without one, and none of its windows has reset since.
         * Joins a reading in progress instead of starting another.
         */
        async function readPlanLoginLimits(authMethodId: string, maxAge?: Readonly<AnyDuration>) {
            await savedPlanLimitsLoad;
            const latest = planLoginLimits.get(authMethodId)?.planLimits;
            const now = Date.now();
            if (
                latest &&
                now - latest.checkedAt <
                    convertDuration(maxAge || planLoginMaxAges[latest.provider], {
                        milliseconds: true,
                    }).milliseconds &&
                /** A failed reading keeps its old windows, so only a reset after it counts. */
                !latest.windows.some(
                    ({resetsAt}) => resetsAt && latest.checkedAt < resetsAt && resetsAt <= now,
                )
            ) {
                return latest;
            }
            const reading =
                planLoginReads.get(authMethodId) || readPlanLoginLimitsNow(authMethodId);
            planLoginReads.set(authMethodId, reading);
            try {
                return await reading;
            } finally {
                if (planLoginReads.get(authMethodId) === reading) {
                    planLoginReads.delete(authMethodId);
                }
            }
        }

        const minPlanLoginReadGap = {
            milliseconds: 60_000,
        } as const satisfies AnyDuration;

        /** Reads the plan login's plan usage again soon. Calls close together share one reading. */
        function schedulePlanLoginRead(authMethodId: string) {
            if (planLoginReadTimers.has(authMethodId)) {
                return;
            }
            planLoginReadTimers.set(
                authMethodId,
                setTimeout(
                    async () => {
                        planLoginReadTimers.delete(authMethodId);
                        try {
                            await readPlanLoginLimits(authMethodId, minPlanLoginReadGap);
                        } catch (error) {
                            log.warning(
                                `Reading a saved plan login's usage failed: ${extractErrorMessage(error)}`,
                            );
                        }
                    },
                    Math.max(
                        0,
                        (planLoginLimits.get(authMethodId)?.planLimits.checkedAt || 0) +
                            minPlanLoginReadGap.milliseconds -
                            Date.now(),
                    ),
                ),
            );
        }

        /**
         * Reading the usage of a saved plan login spends nothing of its plan, so each enabled one
         * is kept current without waiting for a thread or window to ask.
         */
        async function readFreePlanLimits() {
            const authMethods = await authMethodStore.list().catch(
                /** The calls that need the list report a file that doesn't parse. */
                () => [],
            );
            await Promise.all(
                authMethods
                    .filter(({kind, isDisabled}) => savedPlanLimitReaders[kind] && !isDisabled)
                    .map(async ({id}) => {
                        await readPlanLoginLimits(id).catch((error: unknown) => {
                            log.warning(
                                `Reading a saved plan login's usage failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }),
            );
        }

        const freePlanReadInterval = setInterval(
            readFreePlanLimits,
            convertDuration(
                {
                    minutes: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );
        void readFreePlanLimits();

        const claudeMcpLoginSync = startClaudeMcpLoginSync({
            async readEnv() {
                return await readUserEnv();
            },
            async listPlanHomes() {
                return (
                    await authMethodStore.listWithSecrets().catch(
                        /** The calls that need the list report a file that doesn't parse. */
                        () => [],
                    )
                )
                    .filter(({kind}) => kind === AuthMethodKind.ClaudePlan)
                    .map(({secret}) => secret);
            },
        });

        function forgetPlanLoginLimits(authMethodId: string) {
            planLoginLimits.delete(authMethodId);
            planLoginReads.delete(authMethodId);
            clearTimeout(planLoginReadTimers.get(authMethodId));
            planLoginReadTimers.delete(authMethodId);
        }

        /** Starts the sign-in of each kind Agent Storm can sign in for. */
        const planSignInStarters: Readonly<
            Record<
                AuthMethodKind,
                | ((env: Readonly<Record<string, string | undefined>>) => Readonly<{
                      signInUrl: Promise<string>;
                      /** The new auth method's secret. */
                      secret: Promise<string>;
                      sendCode(code: string): MaybePromise<void>;
                      /** Also drops a finished sign-in's secret. */
                      stop(): void;
                  }>)
                | undefined
            >
        > = {
            [AuthMethodKind.ClaudeApiKey]: undefined,
            [AuthMethodKind.ClaudePlan](env) {
                return runClaudePlanLogin({
                    env,
                    dataDir,
                });
            },
            [AuthMethodKind.CodexApiKey]: undefined,
            [AuthMethodKind.CodexPlan](env) {
                return runCodexPlanSignIn({
                    env,
                    dataDir,
                });
            },
            [AuthMethodKind.AntigravityApiKey]: undefined,
            [AuthMethodKind.CustomApiKey]: undefined,
            [AuthMethodKind.AntigravityPlan](env) {
                return runAntigravityPlanSignIn({
                    env,
                    dataDir,
                });
            },
        };
        /** Deletes the folder of each kind whose secret is a folder Agent Storm made. */
        const planHomeRemovers: Readonly<
            Record<AuthMethodKind, ((planHome: string) => Promise<void>) | undefined>
        > = {
            [AuthMethodKind.ClaudeApiKey]: undefined,
            async [AuthMethodKind.ClaudePlan](planHome) {
                await removeClaudePlanHome({
                    env: await readUserEnv(),
                    dataDir,
                    planHome,
                });
            },
            [AuthMethodKind.CodexApiKey]: undefined,
            async [AuthMethodKind.CodexPlan](planHome) {
                await removeCodexPlanHome({
                    dataDir,
                    planHome,
                });
            },
            [AuthMethodKind.AntigravityApiKey]: undefined,
            [AuthMethodKind.CustomApiKey]: undefined,
            async [AuthMethodKind.AntigravityPlan](planHome) {
                await removeAntigravityPlanHome({
                    dataDir,
                    planHome,
                });
            },
        };
        /** Readies the folder of each kind whose secret is a folder, before a thread uses it. */
        const planHomePreparers: Readonly<
            Record<AuthMethodKind, ((planHome: string) => Promise<void>) | undefined>
        > = {
            [AuthMethodKind.ClaudeApiKey]: undefined,
            async [AuthMethodKind.ClaudePlan]() {
                /** Claude reads its MCP logins once, as it starts. */
                await claudeMcpLoginSync.syncNow();
            },
            [AuthMethodKind.CodexApiKey]: undefined,
            async [AuthMethodKind.CodexPlan](planHome) {
                await linkCodexPlanHome({
                    sharedHome: findSharedCodexHome(),
                    planHome,
                });
            },
            /** The Antigravity provider readies each home itself, as every session starts. */
            [AuthMethodKind.AntigravityApiKey]: undefined,
            [AuthMethodKind.CustomApiKey]: undefined,
            [AuthMethodKind.AntigravityPlan]: undefined,
        };
        /**
         * Each sign-in that is running or holds a secret not yet added, by sign-in session id.
         * Mutated in place.
         */
        const planSignInRuns = new Map<
            string,
            Readonly<{
                kind: AuthMethodKind;
                run: ReturnType<NonNullable<(typeof planSignInStarters)[AuthMethodKind]>>;
            }>
        >();
        const modelListings = createModelListings({
            listingCache,
            onChange({provider, authMethodId}, models) {
                emit('modelsChanged', {
                    provider,
                    authMethodId: authMethodId || undefined,
                    models,
                });
            },
            listModels({provider, authMethodId}, previousModels) {
                return tracePerfSpan(`${provider} listModels`, async () => {
                    const authMethod = authMethodId
                        ? await authMethodStore.findWithSecret(authMethodId)
                        : undefined;
                    if (authMethodId && !authMethod) {
                        throw new Error('That auth method no longer exists.');
                    } else if (authMethod) {
                        await planHomePreparers[authMethod.kind]?.(authMethod.secret);
                    }
                    return await providers[provider].listModels({
                        cwd: tempDir,
                        env:
                            authMethod &&
                            overlayAuthEnv({
                                baseEnv: filterStringEnv(process.env),
                                provider,
                                authEnv: toAuthEnv(authMethod),
                            }),
                        previousModels,
                    });
                });
            },
        });
        /**
         * The model names each custom provider's `/models` gives, read once per process for each
         * API key and base URL. A failed read is dropped so the next call retries.
         */
        const customModelNameReads = new Map<string, Promise<ReadonlyMap<string, string>>>();
        async function readCustomModelListing({
            customProviderId,
            authMethodId,
        }: Readonly<{
            customProviderId: string;
            authMethodId: string | undefined;
        }>) {
            const [
                customProvider,
                authMethod,
            ] = await Promise.all([
                customProviderStore.find(customProviderId),
                authMethodId ? authMethodStore.findWithSecret(authMethodId) : undefined,
            ]);
            if (!customProvider) {
                throw new Error('That custom provider no longer exists.');
            } else if (!authMethod || authMethod.customProviderId !== customProviderId) {
                return toCustomProviderModels({
                    modelIds: customProvider.modelIds,
                    names: undefined,
                });
            }
            const key = JSON.stringify([
                authMethod.id,
                customProvider.baseUrl,
            ]);
            const nameRead =
                customModelNameReads.get(key) ||
                readCustomProviderModelNames({
                    baseUrl: customProvider.baseUrl,
                    apiKey: authMethod.secret,
                });
            customModelNameReads.set(key, nameRead);
            return toCustomProviderModels({
                modelIds: customProvider.modelIds,
                /** Names only label the ids, so a provider without a usable `/models` still works. */
                names: await nameRead.catch(() => {
                    if (customModelNameReads.get(key) === nameRead) {
                        customModelNameReads.delete(key);
                    }
                    return undefined;
                }),
            });
        }
        const cliUpdateTracker = createCliUpdates({
            providers,
            onChange(cliUpdates) {
                emit('cliUpdatesChanged', {
                    cliUpdates,
                });
            },
            onUpdated: modelListings.relist,
        });
        /**
         * Each provider's commands and skills in each folder, by `provider:cwd`. Kept only briefly,
         * so a skill the user just added shows up. A failed read is dropped so the next call
         * retries.
         */
        const commandLists = new Map<
            string,
            Readonly<{
                /**
                 * Listing commands starts a whole Claude CLI process, which takes seconds, so a call
                 * answers with the last finished list while a newer one is listed.
                 */
                listing: Promise<ComposerCommand[]>;
                /** From `performance.now()`. */
                listedAt: number;
                requestId: number;
            }>
        >();
        const savedCommandListIds = new Map<string, number>();
        const commandListRequests = {
            lastId: 0,
        };
        /** Each thread's running provider, by thread id. */
        const sessions = new Map<ChatThreadId, Promise<ProviderSession>>();
        /** Epoch milliseconds of each session's latest activity, by thread id. */
        const sessionActivity = new Map<string, number>();
        /** Each plugin's reader of the variables for the threads it started, by plugin id. */
        const envReaders = new Map<
            string,
            Parameters<BuildServerExports['registerThreadOwner']>[0]['readEnv']
        >();
        /**
         * The short-lived MCP sessions of targets without a running thread session, kept open while
         * the user signs in to a server, by `findMcpTargetKey`.
         */
        const mcpSignInSessions = new Map<
            string,
            Readonly<{
                control: McpControl & Readonly<{close(): void}>;
                closeTimer: NodeJS.Timeout;
            }>
        >();
        /** Each thread's connection to its provider process in the daemon, by thread id. */
        const hostedAttachments = new Map<string, HostedProcessAttachment>();
        /** Called with whether the thread's next attach started a new process. */
        const attachListeners = new Map<string, (isNew: boolean) => void>();
        /** The turn each thread's latest message started, which its new items belong to. */
        const turnIds = new Map<string, string>();
        /** Requests waiting on the user, by request id. */
        const pendingApprovals = new Map<
            string,
            {
                threadId: ChatThreadId;
                /** Approving the request takes an answer to each. */
                questions: ApprovalRequest['questions'];
                /**
                 * An `ask_user` question, whose answers go to the thread as a new message and which
                 * outlasts the thread's sessions.
                 */
                isAskUser: boolean;
                resolve(
                    resolution: Readonly<{
                        decision: ApprovalDecision;
                        answers: ReadonlyArray<string>;
                    }>,
                ): void;
            }
        >();

        /**
         * Requests a previous run left pending, keyed by thread and the provider's request ID. Each
         * is already tracked in `pendingApprovals`, so an answer can come before the repeat.
         */
        const restoredRequestsByThread = new Map<
            string,
            Map<
                string,
                {
                    requestId: string;
                    resolution: ReturnType<typeof trackPendingRequest>;
                }
            >
        >();

        function trackPendingRequest({
            requestId,
            threadId,
            questions,
            isAskUser,
        }: Readonly<{
            requestId: string;
            threadId: ChatThreadId;
            questions: ApprovalRequest['questions'];
            isAskUser: boolean;
        }>) {
            return new Promise<
                Readonly<{
                    decision: ApprovalDecision;
                    answers: ReadonlyArray<string>;
                }>
            >((resolve) => {
                pendingApprovals.set(requestId, {
                    threadId,
                    questions,
                    isAskUser,
                    resolve,
                });
            });
        }

        /** What Agent Storm's tools left for each thread to do once its current turn ends. */
        const afterTurnActions = new Map<string, ReadonlyArray<() => Promise<void>>>();

        async function runAfterTurnActions(
            threadId: ChatThreadId,
            releaseFinish: (() => void) | undefined,
        ) {
            const actions = afterTurnActions.get(threadId) || [];
            afterTurnActions.delete(threadId);
            try {
                await awaitedForEach(actions, async (action) => {
                    try {
                        await action();
                    } catch (error) {
                        await addNotice({
                            threadId,
                            text: extractErrorMessage(error),
                            isError: true,
                        });
                    }
                });
            } finally {
                releaseFinish?.();
            }
        }

        function readTurnId(threadId: ChatThreadId) {
            return turnIds.get(threadId) || '';
        }

        async function addNotice({
            threadId,
            text,
            isError,
        }: Readonly<{threadId: ChatThreadId; text: string; isError?: boolean | undefined}>) {
            await store.putItem(
                store.notice({
                    threadId,
                    turnId: readTurnId(threadId),
                    text,
                    isError,
                }),
            );
        }

        async function settleApproval(
            requestId: string,
            decision: ApprovalDecision,
            answers: ReadonlyArray<string> = [],
        ) {
            const pending = pendingApprovals.get(requestId);
            if (!pending) {
                throw new Error('That request is no longer waiting for an answer.');
            } else if (
                decision !== ApprovalDecision.Decline &&
                answers.length !== pending.questions.length
            ) {
                throw new Error(
                    `Expected ${pending.questions.length} answers but got ${answers.length}.`,
                );
            }
            pendingApprovals.delete(requestId);
            const remaining = await store.resolveRequest({
                requestId,
                decision,
            });
            if (decision !== ApprovalDecision.Decline && pending.questions.length) {
                const answerText = pending.questions
                    .map((question, index) => {
                        return [
                            `**${question.question}**`,
                            answers[index],
                        ].join('\n');
                    })
                    .join('\n\n');
                if (pending.isAskUser) {
                    await sendMessage({
                        threadId: pending.threadId,
                        text: answerText,
                    });
                } else {
                    await store.putItem({
                        threadId: pending.threadId,
                        turnId: readTurnId(pending.threadId),
                        kind: ThreadItemKind.QuestionAnswer,
                        status: ThreadItemStatus.Completed,
                        title: '',
                        text: answerText,
                    });
                }
            }
            pending.resolve({
                decision,
                answers,
            });
            if (
                !remaining.length &&
                (await store.readThreadStatus(pending.threadId)) === ThreadStatus.NeedsApproval
            ) {
                await store.updateThread(pending.threadId, {
                    status: ThreadStatus.Running,
                });
            }
        }

        /** Declines the thread's pending `ask_user` questions, or every other pending request. */
        async function declineThreadRequests({
            threadId,
            isAskUser,
        }: Readonly<{
            threadId: ChatThreadId;
            isAskUser: boolean;
        }>) {
            await Promise.all(
                [
                    ...pendingApprovals,
                ]
                    .filter(
                        ([
                            ,
                            pending,
                        ]) => pending.threadId === threadId && pending.isAskUser === isAskUser,
                    )
                    .map(async ([requestId]) => {
                        await settleApproval(requestId, ApprovalDecision.Decline);
                    }),
            );
        }

        /**
         * A reconnected Claude CLI repeats the requests it still waits on as its session starts, so
         * one it hasn't repeated by the end of the thread's turn will never be answered.
         */
        async function declineRestoredRequests(threadId: ChatThreadId) {
            const requests = restoredRequestsByThread.get(threadId);
            if (!requests) {
                return;
            }
            restoredRequestsByThread.delete(threadId);
            await Promise.all(
                Array.from(requests.values(), async ({requestId}) => {
                    if (pendingApprovals.has(requestId)) {
                        await settleApproval(requestId, ApprovalDecision.Decline);
                    }
                }),
            );
        }

        /** Shows `request` in the thread and waits for the user's answer. */
        async function openThreadRequest({
            threadId,
            request,
            signal,
        }: Readonly<{
            threadId: ChatThreadId;
            request: Readonly<
                SelectFrom<
                    ApprovalRequest,
                    {kind: true; title: true; detail: true; reason: true; questions: true}
                > &
                    ProviderRequestId
            >;
            signal: AbortSignal | undefined;
        }>) {
            const isUnattended = !signal?.aborted && (await store.isThreadUnattended(threadId));
            if (isUnattended || signal?.aborted) {
                return {
                    decision: ApprovalDecision.Decline,
                    answers: [],
                };
            }
            const providerRequestId = request.providerRequestId || '';
            const requests = restoredRequestsByThread.get(threadId);
            const restored = requests?.get(providerRequestId);
            if (requests?.delete(providerRequestId) && !requests.size) {
                restoredRequestsByThread.delete(threadId);
            }
            const requestId =
                restored?.requestId ||
                (
                    await store.addRequest({
                        ...request,
                        threadId,
                    })
                ).id;
            const resolution =
                restored?.resolution ||
                trackPendingRequest({
                    requestId,
                    threadId,
                    questions: request.questions,
                    isAskUser: false,
                });
            /** A restored request kept its thread's status, which an early answer already moved on. */
            if (!restored && !signal?.aborted) {
                await store.updateThread(threadId, {
                    status: ThreadStatus.NeedsApproval,
                });
            }
            if (!signal) {
                return await resolution;
            }
            const aborted = Promise.withResolvers<void>();
            const abortListener = addAbortListener(signal, () => {
                aborted.resolve();
            });
            try {
                const answer = await Promise.race([
                    resolution,
                    aborted.promise,
                ]);
                if (answer) {
                    return answer;
                } else if (pendingApprovals.has(requestId)) {
                    await settleApproval(requestId, ApprovalDecision.Decline);
                }
                return await resolution;
            } finally {
                abortListener[Symbol.dispose]();
            }
        }

        /**
         * A session's sink. Once the thread moves on to another session (or none), whatever the old
         * one still reports is dropped.
         */
        function createSink(
            threadId: ChatThreadId,
            session: {current?: Promise<ProviderSession>},
            provider: AiProvider,
        ) {
            function isCurrent() {
                return !!session.current && sessions.get(threadId) === session.current;
            }

            async function openRequest(
                request: Readonly<
                    SelectFrom<
                        ApprovalRequest,
                        {kind: true; title: true; detail: true; reason: true; questions: true}
                    > &
                        ProviderRequestId
                >,
                signal: AbortSignal | undefined,
            ) {
                if (!isCurrent()) {
                    return {
                        decision: ApprovalDecision.Decline,
                        answers: [],
                    };
                }
                return await openThreadRequest({
                    threadId,
                    request,
                    signal,
                });
            }

            return {
                async putItem(item) {
                    if (isCurrent()) {
                        sessionActivity.set(threadId, Date.now());
                        await store.putItem({
                            ...item,
                            threadId,
                            turnId: readTurnId(threadId),
                        });
                        if (
                            item.kind === ThreadItemKind.AssistantMessage &&
                            item.status === ThreadItemStatus.Completed
                        ) {
                            void titleUntitledThread(threadId);
                        }
                    }
                },
                appendDelta(params) {
                    if (isCurrent()) {
                        sessionActivity.set(threadId, Date.now());
                        store.appendDelta({
                            ...params,
                            threadId,
                        });
                    }
                },
                async findItem(providerItemId) {
                    return await store.findProviderItem({
                        threadId,
                        providerItemId,
                    });
                },
                async setStatus(status) {
                    if (!isCurrent()) {
                        return;
                    }
                    sessionActivity.set(threadId, Date.now());
                    const isTurnEnding = !busyThreadStatuses[status];
                    if (isTurnEnding && (await store.readThreadStatus(threadId)) === status) {
                        /**
                         * Codex taken over after a restart reports its turn over whether or not one
                         * ran.
                         */
                        return;
                    }
                    if (isTurnEnding) {
                        /** A provider that reconnected mid-turn can miss an item's end. */
                        await store.failUnfinishedItems(threadId);
                        await declineRestoredRequests(threadId);
                    }
                    const releaseFinish =
                        isTurnEnding && afterTurnActions.has(threadId)
                            ? threadNotifier.holdFinish(threadId)
                            : undefined;
                    try {
                        await store.updateThread(threadId, {
                            status,
                            /**
                             * A provider that died mid-task never reports its tasks ending. An idle
                             * thread keeps its count: Claude reports a turn's result while
                             * background commands still run.
                             */
                            ...(status === ThreadStatus.Failed
                                ? {
                                      backgroundTaskCount: 0,
                                  }
                                : {}),
                        });
                    } catch (error) {
                        releaseFinish?.();
                        throw error;
                    }
                    if (isTurnEnding) {
                        void generateThreadTitle({
                            threadId,
                        });
                        /** Not awaited: these actions stop the session that is reporting this. */
                        runAfterTurnActions(threadId, releaseFinish).catch((error: unknown) => {
                            log.warning(
                                `Finishing thread ${threadId}'s turn failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }
                },
                isWaitingOnUser() {
                    return [
                        ...pendingApprovals.values(),
                    ].some((pending) => {
                        return pending.threadId === threadId && !pending.isAskUser;
                    });
                },
                async reportStall() {
                    if (isCurrent()) {
                        await recoverStalledThread(threadId);
                    }
                },
                async setBackgroundTaskCount(backgroundTaskCount) {
                    if (isCurrent()) {
                        sessionActivity.set(threadId, Date.now());
                        await store.updateThread(threadId, {
                            backgroundTaskCount,
                        });
                    }
                },
                async setProviderSessionId(providerSessionId) {
                    if (isCurrent()) {
                        await store.updateThread(threadId, {
                            providerSessionId,
                        });
                    }
                },
                async requestApproval(request, signal) {
                    const {decision} = await openRequest(
                        {
                            ...request,
                            questions: [],
                        },
                        signal,
                    );
                    return decision;
                },
                async recordUsage(usage) {
                    try {
                        const usageExports = await waitForPlugin(usageExportsKey);
                        if (!usageExports) {
                            return;
                        }
                        const thread = await store.findUsageDetails(threadId);
                        const authMethod = await findProcessAuthMethod(thread);
                        await usageExports.recordUsage({
                            ...usage,
                            savedAuthMethodId: authMethod?.id,
                            origin: thread.origin,
                            provider: usageProviders[provider],
                            repoPath: thread.repoPath,
                            folder: thread.cwd,
                            threadId,
                            prUrl: thread.prUrl || undefined,
                            label: thread.sidebarThread?.title || thread.title,
                        });
                    } catch (error) {
                        log.warning(
                            `Logging thread ${threadId}'s usage failed: ${extractErrorMessage(error)}`,
                        );
                    }
                },
                reportRateLimitsChanged() {
                    store
                        .findAuthDetails(threadId)
                        .then(findProcessAuthMethod)
                        .then((authMethod) => {
                            if (authMethod && savedPlanLimitReaders[authMethod.kind]) {
                                schedulePlanLoginRead(authMethod.id);
                            }
                        })
                        .catch((error: unknown) => {
                            log.warning(
                                `Finding thread ${threadId}'s auth method for its new rate limits failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    waitForPlugin(usageExportsKey)
                        .then((usageExports) => {
                            usageExports?.notifyRateLimitsChanged(usageProviders[provider]);
                        })
                        .catch((error: unknown) => {
                            log.warning(
                                `Telling the Usage plugin about new rate limits failed: ${extractErrorMessage(error)}`,
                            );
                        });
                },
                reportPlanLimitReached(params) {
                    if (isCurrent()) {
                        /** Not awaited: this can stop the session that is reporting it. */
                        fallBackFromSpentPlan({
                            ...params,
                            threadId,
                        }).catch((error: unknown) => {
                            log.warning(
                                `Switching thread ${threadId} to its fallback plan failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }
                },
                async addErrorNotice(text) {
                    if (isCurrent()) {
                        await addNotice({
                            threadId,
                            text,
                            isError: true,
                        });
                    }
                },
                reportLoginCheck(isLoginRefused) {
                    /** Not awaited: the session reporting it may be about to stop. */
                    store
                        .findAuthDetails(threadId)
                        .then(findProcessAuthMethod)
                        .then(async (authMethod) => {
                            if (
                                authMethod &&
                                (await authMethodStore.setIsLoginRefused({
                                    authMethod,
                                    isLoginRefused,
                                }))
                            ) {
                                await emitAuthMethods();
                            }
                        })
                        .catch((error: unknown) => {
                            log.warning(
                                `Saving whether thread ${threadId}'s login was refused failed: ${extractErrorMessage(error)}`,
                            );
                        });
                },
                reportConversationRefused() {
                    if (isCurrent()) {
                        /** Not awaited: this stops the session that is reporting it. */
                        returnToConversationLogin(threadId).catch((error: unknown) => {
                            log.warning(
                                `Returning thread ${threadId} to its conversation's login failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }
                },
                async reportSpeedTierCheck({speedTier, ...check}) {
                    try {
                        const authMethod = await resolveAuthMethod(
                            await store.findAuthDetails(threadId),
                        );
                        if (
                            authMethod &&
                            (await speedTierProblemStore.record({
                                provider,
                                authMethodId: authMethod.id,
                                speedTier,
                                check,
                            }))
                        ) {
                            emitSpeedTierProblems();
                        }
                    } catch (error) {
                        log.warning(
                            `Saving thread ${threadId}'s speed tier check failed: ${extractErrorMessage(error)}`,
                        );
                    }
                },
                endSession() {
                    if (isCurrent()) {
                        sessions.delete(threadId);
                    }
                },
                releaseSession() {
                    if (isCurrent()) {
                        /** Not awaited: this stops the session that is reporting it. */
                        releaseSession(threadId).catch((error: unknown) => {
                            log.warning(
                                `Releasing thread ${threadId}'s session failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }
                },
            } satisfies ProviderSink;
        }

        function toHostedProcessId(threadId: ChatThreadId) {
            return [
                legacyProcessThreadIds.has(threadId)
                    ? legacyHostedProcessIdPrefix
                    : hostedProcessIdPrefix,
                threadId,
            ].join('');
        }

        function createProcessHost({
            threadId,
            processAuthKey,
            keptAuthMethodId,
        }: Readonly<{
            threadId: ChatThreadId;
            /** From {@link toProcessAuthKey}, for the credentials the process is given. */
            processAuthKey: string;
            /** Becomes the thread's own auth method once a new process starts on it. */
            keptAuthMethodId: string | undefined;
        }>): ProviderProcessHost {
            return {
                async attach(params) {
                    const attachment = await host.attachHostedProcess({
                        ...params,
                        processId: toHostedProcessId(threadId),
                    });
                    hostedAttachments.set(threadId, attachment);
                    /** An existing process ignores the new spawn's variables and keeps its own. */
                    if (attachment.isNew) {
                        await Promise.all([
                            store.setProcessAuthKey({
                                threadId,
                                processAuthKey,
                            }),
                            keptAuthMethodId &&
                                store.keepAuthMethod({
                                    threadId,
                                    authMethodId: keptAuthMethodId,
                                }),
                        ]).catch((error: unknown) => {
                            log.warning(
                                `Saving thread ${threadId}'s process auth failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }
                    attachListeners.get(threadId)?.(attachment.isNew);
                    attachListeners.delete(threadId);
                    return attachment;
                },
            };
        }

        /** Stops the thread's provider, process included. */
        async function releaseSession(threadId: ChatThreadId) {
            const session = sessions.get(threadId);
            sessions.delete(threadId);
            sessionActivity.delete(threadId);
            hostedAttachments.delete(threadId);
            (await session?.catch(() => undefined))?.stop();
            const processId = toHostedProcessId(threadId);
            try {
                await host.killHostedProcess(processId);
                /**
                 * The daemon keeps a killed process under its id until it exits, and starting the
                 * thread again before then attaches to the dying process instead of a new one.
                 */
                await waitUntil.isFalse(
                    async () => (await host.listHostedProcessIds()).includes(processId),
                    {
                        timeout: {
                            seconds: 10,
                        },
                    },
                );
            } catch (error) {
                log.warning(
                    `Stopping thread ${threadId}'s AI process failed: ${extractErrorMessage(error)}`,
                );
            }
            legacyProcessThreadIds.delete(threadId);
        }

        /** Waits for the plugin while it starts or restarts, as during this server's own start. */
        async function readLaunchEnv({
            launch,
            threadId,
        }: Readonly<{
            launch: PluginLaunch | undefined;
            threadId: ChatThreadId;
        }>) {
            if (!launch) {
                return {
                    env: {},
                    mcpServerEnvs: {},
                };
            }
            const readEnv = await waitUntil.isDefined(
                () => envReaders.get(launch.pluginId),
                {
                    timeout: {
                        seconds: 30,
                    },
                },
                `Turn on the '${launch.pluginId}' plugin, which gives this thread's environment variables.`,
            );
            return await readEnv({
                ownerId: launch.ownerId,
                threadId,
            });
        }

        /**
         * The saved auth method the thread logs in with, or the fallback it switched to while its
         * plan is spent. Undefined when the provider has no saved method.
         */
        async function resolveAuthMethod({
            provider,
            repoPath,
            authMethodId,
            origin,
            customProviderId,
        }: Readonly<
            SelectFrom<
                Thread,
                {
                    provider: true;
                    repoPath: true;
                    authMethodId: true;
                    origin: true;
                    customProviderId: true;
                }
            >
        >) {
            const [
                settings,
                authMethods,
            ] = await Promise.all([
                host.loadSettings(),
                authMethodStore.listWithSecrets(),
            ]);
            return findLoginAuthMethod({
                candidateIds: listAuthMethodCandidates({
                    defaults: readAuthDefaults(settings),
                    folder: repoPath,
                    provider,
                    threadAuthMethodId: authMethodId || undefined,
                    origin,
                }),
                authMethods: filterUsableAuthMethods({
                    authMethods,
                    provider,
                    scope: authScopesByOrigin[origin],
                    customProviderId: customProviderId || undefined,
                }),
            });
        }

        /**
         * The variables that log a provider in with the auth method. Undefined without one. Carries
         * `restrictedDataEnvName` too, so toggling it changes the process auth key and restarts
         * threads using the method.
         */
        function toAuthEnv(authMethod: Awaited<ReturnType<typeof resolveAuthMethod>>) {
            return authMethod
                ? {
                      [authMethodKinds[authMethod.kind].envName]: authMethod.secret,
                      ...(authMethod.allowsRestrictedData
                          ? {
                                [restrictedDataEnvName]: 'true',
                            }
                          : {}),
                      ...(authMethod.customProviderId
                          ? {
                                [customProviderUrlEnvName]: customProviderRelay.buildBaseUrl(
                                    authMethod.customProviderId,
                                ),
                            }
                          : {}),
                  }
                : undefined;
        }

        /**
         * `baseEnv` with the auth method's variables in place of the provider's own auth variables.
         * Unchanged without an auth method.
         */
        function overlayAuthEnv({
            baseEnv,
            provider,
            authEnv,
        }: Readonly<{
            baseEnv: Readonly<Record<string, string>> | undefined;
            provider: AiProvider;
            authEnv: Readonly<Record<string, string>> | undefined;
        }>) {
            return authEnv
                ? {
                      ...omitObjectKeys<Record<string, string>, string>(
                          baseEnv || filterStringEnv(process.env),
                          providerAuthEnvNames[provider],
                      ),
                      ...authEnv,
                  }
                : baseEnv;
        }

        /** Identifies credentials without keeping the secrets themselves in the database. */
        function toProcessAuthKey(authEnv: Readonly<Record<string, string>> | undefined) {
            return createHash('sha256')
                .update(JSON.stringify(authEnv || {}))
                .digest('hex');
        }

        /** The running process can still be on the plan other chats have started skipping. */
        async function findProcessAuthMethod({
            provider,
            processAuthKey,
        }: Readonly<{
            provider: AiProvider;
            processAuthKey: string | null;
        }>) {
            return (await authMethodStore.listWithSecrets()).find((authMethod) => {
                return (
                    authMethodKinds[authMethod.kind].provider === provider &&
                    toProcessAuthKey(toAuthEnv(authMethod)) === processAuthKey
                );
            });
        }

        /**
         * Restarts the thread's provider when its process logs in differently than the thread's
         * auth method now resolves to, as after a default changed or a secret was replaced.
         */
        async function releaseOutdatedAuth(threadId: ChatThreadId) {
            const details = await store.findAuthDetails(threadId);
            if (
                details.processAuthKey ===
                toProcessAuthKey(toAuthEnv(await resolveAuthMethod(details)))
            ) {
                return;
            }
            const hasSession = sessions.has(threadId);
            await releaseSession(threadId);
            if (hasSession) {
                await addNotice({
                    threadId,
                    text: 'Restarted agent for new auth method.',
                });
            }
        }

        async function ensureSession(threadId: ChatThreadId) {
            sessionActivity.set(threadId, Date.now());
            const existing = sessions.get(threadId);
            if (existing) {
                return await existing;
            }
            const details = await store.findSessionDetails(threadId);
            const sessionStartedDuringRead = sessions.get(threadId);
            if (sessionStartedDuringRead) {
                return await sessionStartedDuringRead;
            }
            const session: {current?: Promise<ProviderSession>} = {};
            /** AI Session panes get per-folder variables (such as direnv's) from their shell. */
            session.current = assertFolderTrusted(details.cwd)
                .then(() => {
                    /**
                     * The provider loads the folder's hooks and MCP servers, and the env reads run its
                     * login shell there, so nothing starts before the folder is trusted.
                     */
                    return Promise.all([
                        readFolderEnv(details.cwd),
                        readLaunchEnv({
                            launch: details.pluginLaunch,
                            threadId,
                        }),
                        resolveAuthMethod(details),
                    ]);
                })
                .then(
                    async ([
                        env,
                        launchEnv,
                        authMethod,
                    ]) => {
                        if (authMethod) {
                            await planHomePreparers[authMethod.kind]?.(authMethod.secret);
                        }
                        const authEnv = toAuthEnv(authMethod);
                        /**
                         * A folder's own value would claim an auth kind or restricted data access that
                         * isn't true.
                         */
                        const providerEnv = omitObjectKeys<Record<string, string>, string>(
                            {
                                ...overlayAuthEnv({
                                    baseEnv: env,
                                    provider: details.provider,
                                    authEnv,
                                }),
                                ...launchEnv.env,
                            },
                            [
                                authKindEnvName,
                                restrictedDataEnvName,
                                threadIdEnvName,
                            ],
                        );
                        /** The owner's own credentials outrank the thread's auth method. */
                        const providerOwnerEnv = {
                            ...authEnv,
                            ...launchEnv.env,
                        };
                        const hasOwnerAuth = providerAuthEnvNames[details.provider].some(
                            (name) => name in launchEnv.env,
                        );
                        if (!authMethod && !hasOwnerAuth) {
                            throw new Error(
                                `Add a ${providerLabels[details.provider]} auth method to log in with.`,
                            );
                        }
                        const authBilling =
                            authMethod && !hasOwnerAuth
                                ? authMethodKinds[authMethod.kind].billing
                                : await providers[details.provider].readAuthBilling({
                                      cwd: details.cwd,
                                      env: providerEnv,
                                      ownerEnv: providerOwnerEnv,
                                  });
                        return await tracePerfSpan('start provider session', () => {
                            return providers[details.provider].start({
                                env: {
                                    ...providerEnv,
                                    ...(authBilling
                                        ? {
                                              [authKindEnvName]: authBilling,
                                          }
                                        : {}),
                                    ...(authMethod?.allowsRestrictedData && !hasOwnerAuth
                                        ? {
                                              [restrictedDataEnvName]: 'true',
                                          }
                                        : {}),
                                    [threadIdEnvName]: threadId,
                                },
                                ownerEnv: providerOwnerEnv,
                                tools: details.pluginLaunch?.tools && {
                                    ...details.pluginLaunch.tools,
                                    mcpServers: mapObjectValues(
                                        details.pluginLaunch.tools.mcpServers,
                                        (name, server) => {
                                            return {
                                                ...server,
                                                env: launchEnv.mcpServerEnvs[name] || {},
                                            };
                                        },
                                    ),
                                },
                                cwd: details.cwd,
                                model: details.model,
                                effort: details.effort,
                                speedTier: details.speedTier,
                                isUltracodeEnabled: details.isUltracodeEnabled,
                                runtimeMode: details.runtimeMode,
                                providerSessionId: details.providerSessionId,
                                sink: createSink(threadId, session, details.provider),
                                agentTools: agentToolServer.connect(threadId),
                                processHost: createProcessHost({
                                    threadId,
                                    processAuthKey: toProcessAuthKey(authEnv),
                                    keptAuthMethodId:
                                        authMethod &&
                                        !hasOwnerAuth &&
                                        authMethodKinds[authMethod.kind].keepsThreads &&
                                        authMethod.id !== details.authMethodId
                                            ? authMethod.id
                                            : undefined,
                                }),
                            });
                        });
                    },
                );
            sessions.set(threadId, session.current);
            try {
                return await session.current;
            } catch (error) {
                if (sessions.get(threadId) === session.current) {
                    /** A start that failed after attaching leaves its daemon process running. */
                    await releaseSession(threadId);
                }
                throw error;
            }
        }

        /** Keeps a target's short-lived MCP session open for a while longer, for a sign-in. */
        function holdMcpSignInSession(
            targetKey: string,
            control: McpControl & Readonly<{close(): void}>,
        ) {
            clearTimeout(mcpSignInSessions.get(targetKey)?.closeTimer);
            const closeTimer = setTimeout(
                () => {
                    mcpSignInSessions.delete(targetKey);
                    control.close();
                },
                convertDuration(
                    {
                        minutes: 10,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            );
            closeTimer.unref();
            mcpSignInSessions.set(targetKey, {
                control,
                closeTimer,
            });
        }

        /**
         * Runs `use` on the MCP servers of the target thread's running session. Without one, it
         * uses a short-lived session in the target's folder instead of starting the thread's own,
         * which would skip handing a provider switch's earlier messages to the next one. `isSignIn`
         * keeps that session open a while, since a sign-in's localhost callback reaches only the
         * process that started it.
         */
        async function useMcpControl<Result>({
            target,
            isSignIn,
            use: useHubControl,
        }: Readonly<{
            target: Readonly<McpTarget>;
            isSignIn: boolean;
            use: (control: McpControl, isNewSession: boolean) => Promise<Result>;
        }>) {
            /** Shadows the caller's `use`, so no path can leave out the hub's servers. */
            function use(control: McpControl | undefined, isNewSession: boolean) {
                return useHubControl(mcpHub.wrapMcpControl(control), isNewSession);
            }
            const running =
                'threadId' in target
                    ? (await sessions.get(target.threadId)?.catch(() => undefined))?.mcp
                    : undefined;
            if (running) {
                return await use(running, false);
            }
            const targetKey = findMcpTargetKey(target);
            const held = mcpSignInSessions.get(targetKey)?.control;
            if (held) {
                if (isSignIn) {
                    holdMcpSignInSession(targetKey, held);
                }
                return await use(held, false);
            }
            const providerFolder =
                'threadId' in target ? await store.findProviderFolder(target.threadId) : target;
            const openMcpControl = providers[providerFolder.provider].openMcpControl;
            if (!openMcpControl) {
                /** Only the hub's servers, since the provider can't list its own. */
                return await use(undefined, false);
            }
            await assertFolderTrusted(providerFolder.folder);
            const env = await readFolderEnv(providerFolder.folder);
            const control = await tracePerfSpan('open MCP control', () => {
                return openMcpControl({
                    cwd: providerFolder.folder,
                    env,
                    agentTools: agentToolServer.connect(targetKey),
                });
            });
            if (isSignIn) {
                holdMcpSignInSession(targetKey, control);
                return await use(control, true);
            }
            try {
                return await use(control, true);
            } finally {
                control.close();
            }
        }

        /** Makes `change` to the MCP servers of the target's session, and lists them after. */
        function changeMcpServers({
            target,
            change,
        }: Readonly<{
            target: Readonly<McpTarget>;
            change: ((control: McpControl) => Promise<void>) | undefined;
        }>) {
            return useMcpControl({
                target,
                isSignIn: false,
                use(control, isNewSession) {
                    return applyMcpChange({
                        control,
                        change,
                        isConnectAwaited: isNewSession,
                    });
                },
            });
        }

        /** Starts signing in to an MCP server, and lists the servers after. */
        async function startMcpSignIn({
            target,
            serverName,
            isSignInForced,
        }: Readonly<{
            target: Readonly<McpTarget>;
            serverName: string;
            isSignInForced: boolean;
        }>) {
            return await useMcpControl({
                target,
                isSignIn: true,
                async use(control, isNewSession) {
                    const signIn = await (
                        isSignInForced ? control.signOut(serverName) : Promise.resolve()
                    )
                        .then(() => control.signIn(serverName))
                        .then(
                            (reply) => {
                                return {
                                    ...reply,
                                    error: '',
                                };
                            },
                            (caught: unknown) => {
                                return {
                                    authUrl: '',
                                    isCallbackExpected: false,
                                    error: extractErrorMessage(caught),
                                };
                            },
                        );
                    return {
                        ...(await applyMcpChange({
                            control,
                            change: undefined,
                            isConnectAwaited: isNewSession,
                        })),
                        ...signIn,
                    };
                },
            });
        }

        /** Stops the thread's provider mid-turn, leaving the turn itself open. */
        async function haltTurn(threadId: ChatThreadId) {
            await declineThreadRequests({
                threadId,
                isAskUser: false,
            });
            await releaseSession(threadId);
            await store.failUnfinishedItems(threadId);
        }

        async function stopSession(threadId: ChatThreadId) {
            const updatedAt = await store.readThreadUpdatedAt(threadId);
            afterTurnActions.delete(threadId);
            await haltTurn(threadId);
            /**
             * Declining the last pending request above marks the thread running again. Stopping
             * isn't activity: passing `updatedAt` keeps Prisma's `@updatedAt` from bumping it,
             * which would move an archived thread's repo in the sidebar's activity sort.
             */
            await store.updateThread(threadId, {
                status: ThreadStatus.Idle,
                backgroundTaskCount: 0,
                updatedAt,
            });
        }

        /** A process keeps its old folder until it restarts, and stopping it mid-turn ends the turn. */
        async function stopSessionAfterTurn(threadId: ChatThreadId) {
            if (busyThreadStatuses[await store.readThreadStatus(threadId)]) {
                afterTurnActions.set(threadId, [
                    ...(afterTurnActions.get(threadId) || []),
                    () => stopSession(threadId),
                ]);
            } else {
                await stopSession(threadId);
            }
        }

        async function recoverStalledThread(threadId: ChatThreadId) {
            const releaseFinish = threadNotifier.holdFinish(threadId);
            try {
                await stopSession(threadId);
                await addNotice({
                    threadId,
                    text: 'The AI stopped responding, so Agent Storm restarted it and is continuing the turn.',
                });
                await sendMessage({
                    threadId,
                    text: 'Your process stopped responding, so Agent Storm restarted it. Everything it was still running, background agents included, was stopped. Pick up where you left off.',
                });
            } catch (error) {
                log.warning(
                    `Restarting stalled thread ${threadId} failed: ${extractErrorMessage(error)}`,
                );
            } finally {
                releaseFinish();
            }
        }

        /**
         * The plan limit each thread last got a notice for after a finished reply, by thread id.
         * Mutated in place.
         */
        const switchNoticeLimits = new Map<string, string>();
        /**
         * Marks the plan login the thread's process logs in with spent until `resetsAt`. When the
         * thread's fallback chain has a plan that isn't spent, a reply that failed at the limit
         * restarts on that plan and continues, and one that finished switches at the thread's next
         * turn. The plan it switches to can also be the thread's own pick, whose limit has reset
         * since the process started on a fallback.
         */
        async function fallBackFromSpentPlan({
            threadId,
            resetsAt,
            didFinishReply,
        }: Readonly<
            {
                threadId: ChatThreadId;
            } & Parameters<ProviderSink['reportPlanLimitReached']>[0]
        >) {
            const details = await store.findAuthDetails(threadId);
            const spent = await findProcessAuthMethod(details);
            const spentUntil =
                resetsAt ??
                Date.now() +
                    convertDuration(
                        {
                            hours: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds;
            if (
                !spent ||
                !(await savePlanLimit({
                    authMethod: spent,
                    resetsAt: spentUntil,
                    isEstimate: resetsAt == undefined,
                }))
            ) {
                return;
            }
            const fallback = await resolveAuthMethod(details);
            if (
                !fallback ||
                !canFallBackTo({
                    authMethod: spent,
                    fallback,
                })
            ) {
                return;
            }
            const fallbackText = authMethodKinds[fallback.kind].keepsThreads
                ? `${fallback.name}, where it stays after the limit resets`
                : fallback.name;
            const limitText = [
                `${spent.name}, which hit its limit`,
                resetsAt
                    ? ` until ${toLocaleString(createFullDateInUserTimezone(resetsAt), {
                          weekday: 'short',
                          hour: 'numeric',
                          minute: '2-digit',
                      })}`
                    : '',
            ].join('');
            if (didFinishReply) {
                /**
                 * The provider can report the same limit again before the next message switches,
                 * and a plan usage read can save the limit before the provider reports it.
                 */
                const limitKey = `${spent.id}:${resetsAt ?? ''}`;
                if (switchNoticeLimits.get(threadId) !== limitKey) {
                    switchNoticeLimits.set(threadId, limitKey);
                    await addNotice({
                        threadId,
                        text: `This thread is logged in with ${limitText}. The next message you send while it's idle switches it to ${fallbackText}.`,
                    });
                }
                return;
            }
            await releaseSession(threadId);
            await addNotice({
                threadId,
                text: `This thread was logged in with ${limitText}. It switched to ${fallbackText}.`,
            });
            await sendMessage({
                threadId,
                text: 'Your auth method hit its usage limit, so Agent Storm switched to a fallback. Pick up where you left off.',
            });
        }

        /**
         * Picks the login of the thread's last reply as the thread's own auth method and continues
         * the refused reply on it. The pick keeps the thread there after a default changes or a
         * spent plan resets. Leaves the thread as it is when it can't log in that way, as when that
         * method was deleted or is a spent plan with a fallback.
         */
        async function returnToConversationLogin(threadId: ChatThreadId) {
            await releaseSession(threadId);
            const details = await store.findAuthDetails(threadId);
            const refused = await findProcessAuthMethod(details);
            const usageExports = await waitForPlugin(usageExportsKey);
            const lastAuthMethodKey = await usageExports?.findLastAuthMethodKey(threadId);
            if (!refused || !lastAuthMethodKey) {
                return;
            }
            const authMethod = await resolveAuthMethod({
                ...details,
                authMethodId: lastAuthMethodKey,
            });
            if (
                authMethod?.id !== lastAuthMethodKey ||
                !canFallBackTo({
                    authMethod: refused,
                    fallback: authMethod,
                })
            ) {
                return;
            }
            await store.updateThread(threadId, {
                authMethodId: authMethod.id,
            });
            await addNotice({
                threadId,
                text: `${refused.name} can't continue this conversation, so this thread went back to ${authMethod.name} and stays on it.`,
            });
            await sendMessage({
                threadId,
                text: 'Your auth method could not continue this conversation, so Agent Storm switched back to the one it ran on before. Pick up where you left off.',
            });
        }

        /**
         * A new worktree exists before its thread moves in, while its post-worktree command runs,
         * so `createWorktreeThreads` skips a sweep that overlaps a move.
         */
        const threadWorktreeMoves = {
            inProgress: 0,
            startCount: 0,
        };

        /** As `AgentToolContext.readCheckoutState`. */
        async function readCheckoutState(folder: string) {
            async function readGit(args: ReadonlyArray<string>) {
                const {stdout} = await runCommand('git', args, {
                    cwd: folder,
                    timeout: gitTimeout,
                });
                return stdout.trim();
            }
            /** A bare repo's folder prints `false` here rather than failing. */
            if (
                (await readGit([
                    'rev-parse',
                    '--is-inside-work-tree',
                ]).catch(() => '')) !== 'true'
            ) {
                return undefined;
            }
            const [
                gitDirs,
                branch,
                originHead,
                status,
            ] = await Promise.all([
                readGit([
                    'rev-parse',
                    '--path-format=absolute',
                    '--git-dir',
                    '--git-common-dir',
                ]),
                readGit([
                    'branch',
                    '--show-current',
                ]),
                readGit([
                    'symbolic-ref',
                    '--short',
                    'refs/remotes/origin/HEAD',
                ]).catch(() => ''),
                readGit([
                    'status',
                    '--porcelain',
                ]),
            ]);
            const [
                gitDir,
                commonDir,
            ] = gitDirs.split('\n');
            /**
             * A repo without a remote, or a bare clone that never fetched one, has no
             * `origin/HEAD`.
             */
            const defaultBranch =
                originHead ||
                (await readGit([
                    `--git-dir=${commonDir}`,
                    'symbolic-ref',
                    '--short',
                    'HEAD',
                ]).catch(() => ''));
            const commitCount = defaultBranch
                ? await readGit([
                      'rev-list',
                      '--count',
                      `${defaultBranch}..HEAD`,
                      '--',
                  ]).then(Number, () => undefined)
                : undefined;
            return {
                isLinkedWorktree: gitDir !== commonDir,
                branch,
                isOnDefaultBranch:
                    !!branch &&
                    [
                        `origin/${branch}`,
                        branch,
                    ].includes(defaultBranch),
                hasUncommittedChanges: !!status,
                commitsPastDefaultBranch: commitCount,
            };
        }

        async function moveThreadToNewWorktree({
            threadId,
            sidebarThreadId,
            folder,
            name,
        }: Readonly<{
            threadId: ChatThreadId;
            sidebarThreadId?: SidebarThreadId | null | undefined;
            folder: string;
            name: string;
        }>) {
            threadWorktreeMoves.inProgress++;
            threadWorktreeMoves.startCount++;
            try {
                const {worktreePath} = await host.createWorktree({
                    folder,
                    name,
                    scope: toThreadScope(sidebarThreadId || threadId),
                });
                const normalizedPath = normalizePath(worktreePath);
                if (sidebarThreadId) {
                    await store.updateSidebarThread(sidebarThreadId, {
                        cwd: normalizedPath,
                        worktreeBranch: name,
                    });
                }
                await store.updateThread(threadId, {
                    cwd: normalizedPath,
                    worktreeBranch: name,
                });
                await addNotice({
                    threadId,
                    text: `Moved to a new worktree at ${worktreePath}.`,
                });
                return worktreePath;
            } finally {
                threadWorktreeMoves.inProgress--;
            }
        }

        /** Each thread's title generation from its conversation that is still running. */
        const conversationTitleGenerations = new Map<string, Promise<string | undefined>>();

        type ThreadTitleRequest = Readonly<
            {
                threadId: ChatThreadId;
            } & PartialWithUndefined<{
                firstMessage: string;
                titleDetails: Awaited<ReturnType<typeof store.findTitleDetails>>;
            }>
        >;

        /**
         * Has a model name the chat's sidebar thread while that is unnamed, and otherwise the chat
         * itself (its tab, inside a sidebar thread), unless the user or an agent renamed it.
         * Returns the title. With `firstMessage`, titles a new thread from that alone. Without it,
         * reads the conversation so far, for a thread whose first message didn't show what the work
         * is. A thread keeps its first generated title, since a later one tends to name the latest
         * detour instead of the main work. A chat tab's name follows its own rule instead.
         */
        function generateThreadTitle(request: ThreadTitleRequest) {
            if (request.firstMessage != undefined) {
                return requestThreadTitle(request);
            }
            /**
             * A turn's end starts a title generation alongside its after-turn actions, such as
             * moving to a worktree. Sharing it gives the worktree branch the same title as the
             * thread.
             */
            const running = conversationTitleGenerations.get(request.threadId);
            if (running) {
                return running;
            }
            const generation = requestThreadTitle(request).finally(() => {
                conversationTitleGenerations.delete(request.threadId);
            });
            conversationTitleGenerations.set(request.threadId, generation);
            return generation;
        }

        /**
         * Titles a thread mid-turn, for one whose first message didn't show the work (such as a
         * lone link). Waiting for the turn to end leaves a long turn with the raw message as its
         * title and its worktree on a placeholder branch, which a push during the turn makes
         * permanent.
         */
        async function titleUntitledThread(threadId: ChatThreadId) {
            try {
                const details = await store.findTitleDetails(threadId);
                const needsSidebarTitle =
                    !!details.sidebarThreadId &&
                    !(await store.findSidebarThreadTitleDetails(details.sidebarThreadId))
                        ?.hasCustomTitle;
                if (needsSidebarTitle || (!details.sidebarThreadId && !details.hasCustomTitle)) {
                    await generateThreadTitle({
                        threadId,
                        titleDetails: details,
                    });
                }
            } catch (error) {
                log.warning(
                    `Titling thread ${threadId} mid-turn failed: ${extractErrorMessage(error)}`,
                );
            }
        }

        async function requestThreadTitle({
            threadId,
            firstMessage,
            titleDetails,
        }: ThreadTitleRequest) {
            try {
                const details = titleDetails || (await store.findTitleDetails(threadId));
                const sidebarDetails = details.sidebarThreadId
                    ? await store.findSidebarThreadTitleDetails(details.sidebarThreadId)
                    : undefined;
                const isNamingSidebarThread = !!sidebarDetails && !sidebarDetails.hasCustomTitle;
                const isTabTitle = !!details.sidebarThreadId && !isNamingSidebarThread;
                /**
                 * A chat tab keeps its name once it has a single word, so its tab doesn't change
                 * after every reply.
                 */
                if (
                    isTabTitle &&
                    details.title !== aiChatTabLabel &&
                    !/\s/.test(details.title.trim())
                ) {
                    return;
                }
                /**
                 * The initial chat tab keeps `aiChatTabLabel`; other tabs only keep short custom
                 * names.
                 */
                if (isTabTitle && details.hasCustomTitle) {
                    if (details.title === aiChatTabLabel || isTabName(details.title)) {
                        return details.title;
                    }
                    await store.updateThread(threadId, {
                        hasCustomTitle: false,
                    });
                } else if (!isNamingSidebarThread && details.hasCustomTitle) {
                    await renamePlaceholderBranch({
                        threadId,
                        sidebarThreadId: details.sidebarThreadId,
                        branch: createWorktreeName(details.title),
                    });
                    return details.title;
                }
                const authEnv = toAuthEnv(await resolveAuthMethod(details));
                const reply = await providers[details.provider].generateTitle({
                    cwd: details.cwd,
                    model: details.model,
                    env:
                        authEnv &&
                        overlayAuthEnv({
                            baseEnv: filterStringEnv(process.env),
                            provider: details.provider,
                            authEnv,
                        }),
                    prompt: createThreadTitlePrompt({
                        ...(firstMessage == undefined
                            ? {
                                  thread: isNamingSidebarThread ? sidebarDetails : details,
                                  items: await store.readConversationMessages({
                                      threadId,
                                      kinds: titleMessageKinds,
                                  }),
                              }
                            : {
                                  items: [
                                      {
                                          kind: ThreadItemKind.UserMessage,
                                          text: firstMessage,
                                      },
                                  ],
                              }),
                        isTabTitle,
                    }),
                });
                const generatedTitle = isTabTitle
                    ? parseGeneratedTabName(reply)
                    : parseGeneratedTitle(reply);
                if (!generatedTitle) {
                    return undefined;
                } else if (isNamingSidebarThread) {
                    const title = await store.setSidebarThreadGeneratedTitle({
                        sidebarThreadId: sidebarDetails.id,
                        title: generatedTitle,
                    });
                    await renamePlaceholderBranch({
                        threadId,
                        sidebarThreadId: sidebarDetails.id,
                        branch: createWorktreeName(title),
                    });
                    return title;
                } else {
                    const title = await store.setGeneratedTitle({
                        threadId,
                        title: generatedTitle,
                        isFinal: !isTabTitle,
                    });
                    await renamePlaceholderBranch({
                        threadId,
                        sidebarThreadId: details.sidebarThreadId,
                        branch: createWorktreeName(title),
                    });
                    return title;
                }
            } catch (error) {
                log.warning(`Generating a thread title failed: ${extractErrorMessage(error)}`);
                return undefined;
            }
        }

        /**
         * Renames a worktree branch that was created before the thread had a usable title, and
         * returns whether it did. Leaves a pushed branch alone, since renaming it would split it
         * from its remote branch.
         */
        async function renamePlaceholderBranch({
            threadId,
            sidebarThreadId,
            branch,
        }: Readonly<{
            /** Only needed for a chat outside the sidebar, which has no `sidebarThreadId`. */
            threadId?: ChatThreadId | undefined;
            sidebarThreadId: SidebarThreadId | null | undefined;
            branch: string;
        }>) {
            const targetId = sidebarThreadId || assertWrap.isDefined(threadId);
            try {
                const thread = await store.findWorktreeDetails(targetId);
                if (
                    !thread.worktreeBranch ||
                    !isPlaceholderWorktreeName(thread.worktreeBranch) ||
                    isPlaceholderWorktreeName(branch)
                ) {
                    return false;
                }
                const hasUpstream = await runCommand(
                    'git',
                    [
                        'rev-parse',
                        '--abbrev-ref',
                        `${thread.worktreeBranch}@{upstream}`,
                    ],
                    {
                        cwd: thread.cwd,
                        timeout: gitTimeout,
                    },
                ).then(
                    () => true,
                    () => false,
                );
                if (hasUpstream) {
                    return false;
                }
                await runCommand(
                    'git',
                    [
                        'branch',
                        '-m',
                        thread.worktreeBranch,
                        branch,
                    ],
                    {
                        cwd: thread.cwd,
                        timeout: gitTimeout,
                    },
                );
                if (sidebarThreadId) {
                    await store.updateSidebarThread(sidebarThreadId, {
                        worktreeBranch: branch,
                    });
                    const chatIds = await store.listActiveChatIds({
                        sidebarThreadId,
                    });
                    await Promise.all(
                        chatIds.map((id) => {
                            return store.updateThread(id, {
                                worktreeBranch: branch,
                            });
                        }),
                    );
                } else {
                    await store.updateThread(assertWrap.isDefined(threadId), {
                        worktreeBranch: branch,
                    });
                }
                return true;
            } catch (error) {
                log.warning(
                    `Renaming thread ${targetId}'s branch failed: ${extractErrorMessage(error)}`,
                );
                return false;
            }
        }

        /**
         * Each new thread's start that is still making its worktree or starting its provider, with
         * the deliveries of messages sent during it chained on. Never rejects.
         */
        const pendingStarts = new Map<string, Promise<void>>();

        /**
         * Each thread's withdrawn message, by its order, until the thread's next message tells the
         * agent to disregard it.
         */
        const withdrawnMessageOrders = new Map<string, number>();

        /** Each thread's queue for {@link queueProviderChange}. */
        const providerChanges = new Map<string, PromiseQueue>();

        /**
         * Runs a thread's message deliveries and model changes one at a time. A model change during
         * a delivery would otherwise leave the previous provider's session running, since the
         * delivery reads the thread's provider before its session exists to be stopped.
         */
        async function queueProviderChange<Result>(
            threadId: ChatThreadId,
            change: () => Promise<Result>,
        ) {
            return await getOrSetFromMap(providerChanges, threadId, () => new PromiseQueue()).add(
                change,
            );
        }

        function trackStart(threadId: ChatThreadId, start: Promise<void>) {
            const tracked = start.finally(() => {
                if (pendingStarts.get(threadId) === tracked) {
                    pendingStarts.delete(threadId);
                }
            });
            pendingStarts.set(threadId, tracked);
            return tracked;
        }

        /** Shows the user's message in the thread right away and marks the thread running. */
        async function recordMessage({
            threadId,
            text,
        }: Readonly<{threadId: ChatThreadId; text: string}>) {
            const status = await store.readThreadStatus(threadId);
            const isNewTurn =
                status !== ThreadStatus.Running && status !== ThreadStatus.NeedsApproval;
            /** A message sent mid-turn joins that turn, so a restart can tell what it may have lost. */
            if (isNewTurn) {
                turnIds.set(threadId, randomUUID());
            }
            const item = await store.putItem({
                threadId,
                turnId: readTurnId(threadId),
                kind: ThreadItemKind.UserMessage,
                status: ThreadItemStatus.Completed,
                title: '',
                text,
            });
            await store.updateThread(threadId, {
                status: ThreadStatus.Running,
            });
            return {
                itemId: item.id,
                order: item.order,
                isNewTurn,
            };
        }

        async function sendToProvider({
            threadId,
            text,
            itemId,
            order,
            isNewTurn,
        }: Readonly<{
            threadId: ChatThreadId;
            text: string;
            itemId: string;
            order: number;
            /** Only between turns may the provider restart, since a restart ends the turn. */
            isNewTurn: boolean;
        }>) {
            try {
                if (isNewTurn) {
                    await releaseOutdatedAuth(threadId);
                }
                const isFirstItem = order === firstThreadItemOrder;
                /**
                 * A provider starting without a conversation to resume hasn't seen the thread so
                 * far.
                 */
                const earlierItems =
                    isFirstItem ||
                    sessions.has(threadId) ||
                    (await store.readProviderSessionId(threadId))
                        ? []
                        : await store.readConversationMessages({
                              threadId,
                              kinds: handoffMessageKinds,
                              beforeOrder: order,
                          });
                const withdrawnOrder = withdrawnMessageOrders.get(threadId);
                const isAfterWithdrawal = withdrawnOrder != undefined && withdrawnOrder < order;
                const ownerUserId = threadAudiences.get(threadId)?.ownerUserId;
                /** Ends with `text` itself, after any earlier messages. */
                const handoff = buildContextHandoff({
                    aiPrompt: ownerUserId ? await host.readAiPrompt(ownerUserId) : undefined,
                    items: earlierItems,
                    text: [
                        isAfterWithdrawal
                            ? 'The user withdrew their previous message, which interrupted your reply to it. Disregard that message. Its replacement follows.'
                            : '',
                        addShellCommandContext({
                            commands: isFirstItem
                                ? []
                                : await store.readUnsentShellCommands({
                                      threadId,
                                      beforeOrder: order,
                                  }),
                            text,
                        }),
                    ]
                        .filter((part) => !!part)
                        .join('\n\n'),
                });
                const session = await ensureSession(threadId);
                /** Withdrawn while the thread was still starting, so the agent never got it. */
                if (!(await store.hasItem(itemId))) {
                    if (withdrawnMessageOrders.get(threadId) === order) {
                        withdrawnMessageOrders.delete(threadId);
                    }
                    return;
                }
                if (isAfterWithdrawal && withdrawnMessageOrders.get(threadId) === withdrawnOrder) {
                    withdrawnMessageOrders.delete(threadId);
                }
                await session.send({
                    text: handoff,
                    userTextStart: handoff.length - text.length,
                });
            } catch (error) {
                await addNotice({
                    threadId,
                    text: extractErrorMessage(error),
                    isError: true,
                });
                await store.updateThread(threadId, {
                    status: ThreadStatus.Failed,
                });
            }
        }

        /** Sends a message {@link recordMessage} already recorded to the thread's provider. */
        async function deliverMessage(message: Parameters<typeof sendToProvider>[0]) {
            await queueProviderChange(message.threadId, () => sendToProvider(message));
        }

        /**
         * A message sent while the thread is still starting waits for that start, so it reaches the
         * provider after the first message and in the thread's final folder, without holding up the
         * caller.
         */
        async function sendMessage({
            threadId,
            text,
        }: Readonly<{threadId: ChatThreadId; text: string}>) {
            const recorded = await recordMessage({
                threadId,
                text,
            });
            const pendingStart = pendingStarts.get(threadId);
            if (!pendingStart) {
                await deliverMessage({
                    ...recorded,
                    threadId,
                    text,
                });
                return;
            }
            void trackStart(
                threadId,
                pendingStart
                    .then(async () => {
                        await deliverMessage({
                            ...recorded,
                            threadId,
                            text,
                        });
                    })
                    .catch((error: unknown) => {
                        log.warning(
                            `Delivering a message to thread ${threadId} failed: ${extractErrorMessage(error)}`,
                        );
                    }),
            );
        }

        /**
         * Shows the command in the thread right away and streams its output there while it runs in
         * the background.
         */
        async function runShellCommand({
            threadId,
            command,
        }: Readonly<{
            threadId: ChatThreadId;
            command: string;
        }>) {
            const {status, cwd} = await store.findShellDetails(threadId);
            const providerItemId = `shell-${randomUUID()}`;
            /** A command run between turns would otherwise stretch the last turn's time to its end. */
            const turnId = busyThreadStatuses[status] ? readTurnId(threadId) : '';
            async function putShellItem(
                update: Readonly<SelectFrom<ThreadItem, {status: true; text: true}>>,
            ) {
                await store.putItem({
                    ...update,
                    threadId,
                    turnId,
                    kind: ThreadItemKind.ShellCommand,
                    title: command,
                    providerItemId,
                });
            }
            async function finishShellCommand() {
                const {isSuccess, output} = await runUserShellCommand({
                    command,
                    cwd,
                    env: (await readFolderEnv(cwd)) || process.env,
                    timeout: {
                        minutes: 10,
                    },
                    onOutput(delta) {
                        store.appendDelta({
                            threadId,
                            providerItemId,
                            delta,
                        });
                    },
                });
                await putShellItem({
                    status: isSuccess ? ThreadItemStatus.Completed : ThreadItemStatus.Failed,
                    text: output,
                });
            }
            await putShellItem({
                status: ThreadItemStatus.InProgress,
                text: '',
            });
            void finishShellCommand().catch((error: unknown) => {
                log.warning(
                    `A shell command in thread ${threadId} failed: ${extractErrorMessage(error)}`,
                );
            });
        }

        async function createThread({
            id: requestedId,
            folder: repoPath,
            provider,
            model,
            effort,
            speedTier,
            isUltracodeEnabled,
            runtimeMode,
            text,
            shellCommand,
            title,
            isInWorktree,
            branchName,
            isOpenWorktreeSkillUsed,
            isStartAwaited,
            origin,
            prUrl,
            sidebarThreadId,
            isSidebarThread,
            isPriority,
            authMethodId,
            customProviderId,
            cwd,
            pluginLaunch,
        }: Readonly<
            Parameters<PluginCallHandlers<typeof buildApi>['createThread']>[0] & {
                origin: ThreadOrigin;
                prUrl: string | undefined;
            } & PartialWithUndefined<{
                    /** Runs the thread outside `folder` while it stays grouped under it. */
                    cwd: string;
                    pluginLaunch: PluginLaunch;
                }>
        >) {
            const customTitle = title?.trim();
            const folder = normalizePath(repoPath);
            const access = getMemberAccess(host.findRequestUser());
            const owningRepo = host.findFolderRepoPath(folder) || folder;
            if (
                access &&
                (!canAccessFolder({
                    access,
                    repoPath: owningRepo,
                }) ||
                    !allowedThreadOrigins(access).includes(origin))
            ) {
                throw new Error('You do not have access to start this thread.');
            }
            const resolvedCwd = cwd ? normalizePath(cwd) : folder;
            const ownerUserId = host.findRequestUser()?.id;
            const createdSidebarThread =
                isSidebarThread || (!sidebarThreadId && sidebarThreadOrigins.includes(origin))
                    ? await store.createSidebarThread({
                          id:
                              sidebarThreadId ||
                              (createCuid2() satisfies string as SidebarThreadId),
                          repoPath: owningRepo,
                          cwd: resolvedCwd,
                          title: customTitle || createThreadTitle(text),
                          hasCustomTitle: !!customTitle,
                          isPriority: !!isPriority,
                          ownerUserId,
                      })
                    : undefined;
            const resolvedSidebarThreadId =
                createdSidebarThread?.id || sidebarThreadId || undefined;
            const {id} = await store.createThread({
                id: requestedId || (createCuid2() satisfies string as ChatThreadId),
                /**
                 * The sidebar groups threads by `repoPath`, so a thread started in a worktree (such
                 * as from an AI Chat tab on a worktree folder) belongs to its main checkout.
                 */
                repoPath: owningRepo,
                cwd: resolvedCwd,
                provider,
                model,
                effort,
                speedTier,
                isUltracodeEnabled: !!isUltracodeEnabled,
                runtimeMode,
                title: createdSidebarThread
                    ? aiChatTabLabel
                    : customTitle ||
                      (resolvedSidebarThreadId ? aiChatTabLabel : createThreadTitle(text)),
                /** Counts as named so title generation never renames this first tab. */
                hasCustomTitle: !!createdSidebarThread || !!customTitle,
                origin,
                prUrl,
                sidebarThreadId: resolvedSidebarThreadId,
                isPriority: !resolvedSidebarThreadId && !!isPriority,
                authMethodId,
                customProviderId,
                pluginLaunch,
                ownerUserId,
            });
            /** A plain checkout that can't have worktrees starts the thread in place instead. */
            const isWorktreeMade = isInWorktree && (await host.canCreateWorktree(folder));
            const firstMessage =
                isWorktreeMade && isOpenWorktreeSkillUsed
                    ? `${openWorktreeCommands[provider]} ${text}`
                    : text;
            const recordedMessage = shellCommand
                ? undefined
                : await recordMessage({
                      threadId: id,
                      text: firstMessage,
                  });
            async function startThread() {
                if (isWorktreeMade) {
                    /**
                     * Waits for the generated title so the branch isn't named from raw message
                     * text. Without one, the branch gets a placeholder name that a later title
                     * replaces.
                     */
                    try {
                        if (branchName) {
                            void generateThreadTitle({
                                threadId: id,
                                firstMessage: text,
                            });
                        }
                        const worktreeName =
                            branchName ||
                            createWorktreeName(
                                customTitle ||
                                    (await tracePerfSpan('generate thread title', () => {
                                        return generateThreadTitle({
                                            threadId: id,
                                            firstMessage: text,
                                        });
                                    })) ||
                                    '',
                            );
                        await tracePerfSpan('move to new worktree', () => {
                            return moveThreadToNewWorktree({
                                threadId: id,
                                sidebarThreadId: resolvedSidebarThreadId,
                                folder,
                                name: worktreeName,
                            });
                        });
                    } catch (error) {
                        await addNotice({
                            threadId: id,
                            text: `Making a worktree failed, so this thread stays in ${folder}: ${extractErrorMessage(error)}`,
                            isError: true,
                        });
                    }
                } else {
                    void generateThreadTitle({
                        threadId: id,
                        firstMessage: text,
                    });
                }
                if (shellCommand) {
                    await runShellCommand({
                        threadId: id,
                        command: shellCommand,
                    });
                } else if (recordedMessage) {
                    await tracePerfSpan('deliver first message', () => {
                        return deliverMessage({
                            ...recordedMessage,
                            threadId: id,
                            text: firstMessage,
                        });
                    });
                }
            }
            /**
             * Unless awaited, the caller can select the new thread right away: making a worktree,
             * generating its title, and starting the provider all take seconds.
             */
            const start = trackStart(
                id,
                startThread().catch(async (error: unknown) => {
                    try {
                        await store.updateThread(id, {
                            status: ThreadStatus.Failed,
                        });
                        await addNotice({
                            threadId: id,
                            text: extractErrorMessage(error),
                            isError: true,
                        });
                    } catch (failureError) {
                        log.warning(
                            `Recording thread ${id}'s failed start failed: ${extractErrorMessage(failureError)}`,
                        );
                    }
                }),
            );
            if (isStartAwaited) {
                await start;
            }
            return {
                thread: await store.findThread(id),
                sidebarThread: createdSidebarThread
                    ? await store.findSidebarThread(createdSidebarThread.id)
                    : undefined,
            };
        }

        function normalizePluginThreadsTarget({
            folders,
            origin,
            cwd,
            origins,
        }: PluginThreadsTarget) {
            return folders
                ? {
                      folders: folders.map(normalizePath),
                      origin,
                  }
                : {
                      cwd: normalizePath(cwd),
                      origins,
                  };
        }

        async function findPluginThreads(target: PluginThreadsTarget) {
            return await store.findNewestThreads(normalizePluginThreadsTarget(target));
        }

        async function findPluginThread({cwd, origin}: PluginThreadTarget) {
            const [thread] = await findPluginThreads({
                folders: [
                    cwd,
                ],
                origin,
            });
            return thread;
        }

        /** Moves a plugin's existing thread onto its origin's model setting when that changed. */
        async function switchToOriginModel({
            threadId,
            originDefault,
        }: Readonly<{
            threadId: ChatThreadId;
            originDefault: Readonly<ModelDefault>;
        }>) {
            const thread = await store.findModelDetails(threadId);
            const isSameModel =
                isSameProvider({
                    first: thread,
                    second: originDefault,
                }) &&
                thread.model === originDefault.model &&
                (thread.effort || undefined) === (originDefault.effort || undefined) &&
                (thread.speedTier || undefined) === (originDefault.speedTier || undefined) &&
                thread.isUltracodeEnabled === !!originDefault.isUltracodeEnabled;
            /**
             * `setThreadModel` would stop the running turn to switch providers, so that waits for
             * the next message.
             */
            const isProviderSwitchMidTurn =
                busyThreadStatuses[thread.status] &&
                !isSameProvider({
                    first: thread,
                    second: originDefault,
                });
            if (isSameModel || isProviderSwitchMidTurn) {
                return;
            }
            await calls.setThreadModel({
                threadId,
                provider: originDefault.provider,
                model: originDefault.model,
                effort: originDefault.effort,
                speedTier: originDefault.speedTier,
                isUltracodeEnabled: originDefault.isUltracodeEnabled,
                customProviderId: originDefault.customProviderId,
            });
        }

        /**
         * Each `(cwd, origin)` pair's queue so concurrent plugin sends don't create duplicate
         * threads.
         */
        const pluginThreadSends = new Map<string, PromiseQueue>();

        const pluginExports: BuildServerExports = {
            findPluginThread,
            findPluginThreads,
            async findPluginThreadReferences(target) {
                return await store.findNewestThreads(normalizePluginThreadsTarget(target), {
                    referencesOnly: true,
                });
            },
            async sendToPluginThread({cwd, origin, prUrl, text}) {
                const folder = normalizePath(cwd);
                const queueKey = `${folder}\0${origin}`;
                return await getOrSetFromMap(
                    pluginThreadSends,
                    queueKey,
                    () => new PromiseQueue(),
                ).add(async () => {
                    const [
                        existing,
                        settings,
                    ] = await Promise.all([
                        findPluginThread({
                            cwd: folder,
                            origin,
                        }),
                        host.loadSettings(),
                    ]);
                    const modelDefaults = readModelDefaults(settings);
                    if (existing) {
                        const existingId = existing.id satisfies string as ChatThreadId;
                        const originDefault = modelDefaults.origins?.[origin];
                        if (originDefault) {
                            await switchToOriginModel({
                                threadId: existingId,
                                originDefault,
                            });
                        }
                        await sendMessage({
                            threadId: existingId,
                            text,
                        });
                        return await store.findThread(existingId);
                    }
                    const modelDefault = resolveThreadModelDefault({
                        defaults: modelDefaults,
                        folder: host.findFolderRepoPath(folder) || folder,
                        origin,
                    });
                    return (
                        await createThread({
                            id: undefined,
                            folder,
                            provider: modelDefault.provider,
                            model: modelDefault.model,
                            effort: modelDefault.effort,
                            speedTier: modelDefault.speedTier || undefined,
                            isUltracodeEnabled: modelDefault.isUltracodeEnabled,
                            customProviderId: modelDefault.customProviderId,
                            runtimeMode: RuntimeMode.FullAccess,
                            text,
                            isInWorktree: false,
                            isStartAwaited: false,
                            origin,
                            prUrl,
                        })
                    ).thread;
                });
            },
            async compactThread(pluginThreadId) {
                const threadId = pluginThreadId satisfies string as ChatThreadId;
                if ((await store.findProviderFolder(threadId)).provider === AiProvider.Claude) {
                    await sendMessage({
                        threadId,
                        text: '/compact',
                    });
                }
            },
            async startPluginThread({
                cwd,
                origin,
                text,
                title,
                provider,
                model,
                effort,
                speedTier,
                isUltracodeEnabled,
                authMethodId,
                runtimeMode,
                isInWorktree,
                threadId,
                pluginId,
                ownerId,
                workingDirectory,
                isUnattended,
                tools,
            }) {
                return (
                    await createThread({
                        id: threadId satisfies string | undefined as ChatThreadId | undefined,
                        folder: cwd,
                        cwd: workingDirectory,
                        provider,
                        model,
                        effort,
                        speedTier,
                        isUltracodeEnabled,
                        authMethodId,
                        runtimeMode,
                        text,
                        title,
                        isInWorktree,
                        isStartAwaited: false,
                        origin,
                        prUrl: undefined,
                        pluginLaunch: {
                            pluginId,
                            ownerId,
                            isUnattended: !!isUnattended,
                            tools,
                        },
                    })
                ).thread;
            },
            async continuePluginThread({
                threadId: pluginThreadId,
                text,
                model,
                effort,
                speedTier,
                isUltracodeEnabled,
                authMethodId,
                runtimeMode,
                isUnattended,
            }) {
                const threadId = pluginThreadId satisfies string as ChatThreadId;
                const thread = await store.findPluginContinuationDetails(threadId);
                if (!thread) {
                    return undefined;
                }
                await store.setThreadUnattended({
                    threadId,
                    isUnattended,
                });
                await switchToOriginModel({
                    threadId,
                    originDefault: {
                        provider: thread.provider,
                        model,
                        effort,
                        speedTier,
                        isUltracodeEnabled,
                        customProviderId: thread.customProviderId,
                    },
                });
                const currentAuthMethod = await resolveAuthMethod(
                    await store.findAuthDetails(threadId),
                );
                const isAuthMethodKept =
                    !!currentAuthMethod &&
                    currentAuthMethod.id === thread.authMethodId &&
                    authMethodKinds[currentAuthMethod.kind].keepsThreads;
                if (
                    !isAuthMethodKept &&
                    (thread.authMethodId || undefined) !== (authMethodId || undefined)
                ) {
                    await calls.setThreadAuthMethod({
                        threadId,
                        authMethodId,
                    });
                }
                if (thread.runtimeMode !== runtimeMode) {
                    await calls.setThreadRuntimeMode({
                        threadId,
                        runtimeMode,
                    });
                }
                /** The plugin's new prompt supersedes whatever it asked the user in an earlier turn. */
                await declineThreadRequests({
                    threadId,
                    isAskUser: true,
                });
                await sendMessage({
                    threadId,
                    text,
                });
                return await store.findThread(threadId);
            },
            async sendToOwnedPluginThread({threadId: pluginThreadId, text, pluginId, ownerId}) {
                const threadId = pluginThreadId satisfies string as ChatThreadId;
                const {pluginLaunch} = await store.findSessionDetails(threadId);
                assertPluginLaunchOwner({
                    threadId,
                    pluginLaunch,
                    pluginId,
                    ownerId,
                });
                await calls.sendMessage({
                    threadId,
                    text,
                });
            },
            readPluginThread: store.readPluginThread,
            renamePluginThreadOwner: store.renamePluginThreadOwner,
            async interruptPluginThread(threadId) {
                await calls.interrupt({
                    threadId: threadId satisfies string as ChatThreadId,
                });
            },
            async archivePluginThread(threadId) {
                await calls.archiveThread({
                    threadId: threadId satisfies string as ChatThreadId,
                });
            },
            readOwnedPluginThread: store.readOwnedPluginThread,
            async archiveOwnedPluginThread(params) {
                if (!(await store.readOwnedPluginThread(params))) {
                    return;
                }
                const {sidebarThreadId} = await store.findThread(
                    params.threadId satisfies string as ChatThreadId,
                );
                /** Archiving a sidebar thread's only chat would leave its row empty. */
                if (
                    sidebarThreadId &&
                    (
                        await store.listActiveChatIds({
                            sidebarThreadId,
                        })
                    ).length <= 1
                ) {
                    await calls.archiveSidebarThread({
                        sidebarThreadId,
                    });
                } else {
                    await calls.archiveThread({
                        threadId: params.threadId satisfies string as ChatThreadId,
                    });
                }
            },
            registerThreadOwner({pluginId, readEnv}) {
                envReaders.set(pluginId, readEnv);
                return () => {
                    if (envReaders.get(pluginId) === readEnv) {
                        envReaders.delete(pluginId);
                    }
                };
            },
        };

        /** Shows a file in a Viewer tab beside a thread's chat, and returns its absolute path. */
        async function showThreadFile({
            threadId,
            folder,
            path,
        }: Readonly<
            {threadId: ChatThreadId; path: string} & PartialWithUndefined<{
                /** Resolves a relative `path`. Defaults to the thread's own folder. */
                folder: string;
            }>
        >) {
            const thread = await store.findThread(threadId);
            const viewerFolder = folder || thread.cwd || thread.repoPath;
            assertViewerAccess({
                folder: viewerFolder,
                path,
            });
            const file = await readViewerFile({
                folder: viewerFolder,
                path,
                knownModifiedAtMs: 0,
                host,
            });
            if (file.status !== ViewerFileStatus.Loaded) {
                throw new Error(`Can't show ${file.resolvedPath}: ${file.status}.`);
            }
            emit(
                'showViewerFile',
                {
                    threadId,
                    path: file.resolvedPath,
                },
                {
                    ownerUserId: thread.ownerUserId || undefined,
                },
            );
            return file.resolvedPath;
        }

        function assertViewerAccess(request: Readonly<{folder: string; path: string}>) {
            const access = getMemberAccess(host.findRequestUser());
            if (!access) {
                return;
            }
            const path = resolveViewerPath(request);
            if (
                !canAccessPane({
                    access,
                    paneId: viewerPaneId,
                }) ||
                ![
                    request.folder,
                    ...access.folders,
                ].some((folder) => {
                    return doesPathContain({
                        potentialParentPath: folder,
                        potentialChildPath: path,
                    });
                })
            ) {
                throw new Error('You do not have access to this file.');
            }
        }

        const callHandlers: PluginCallHandlers<typeof buildApi> = {
            listThreads: store.listActiveThreadGroups,
            async listModels({provider, authMethodId, customProviderId}) {
                if (customProviderId) {
                    return {
                        models: await readCustomModelListing({
                            customProviderId,
                            authMethodId,
                        }),
                    };
                }
                return {
                    models: await modelListings.read({
                        provider,
                        authMethodId: authMethodId || '',
                    }),
                };
            },
            async listCliUpdates() {
                return {
                    cliUpdates: await cliUpdateTracker.list(),
                };
            },
            runCliUpdate({provider}) {
                cliUpdateTracker.startUpdate(provider);
                return {
                    ok: true,
                };
            },
            async listCommands({provider, folder}) {
                /**
                 * A worktree root only holds the repo's worktrees and has no `.claude/skills` or
                 * `.agents/skills` of its own, so its repo skills are read from its newest
                 * worktree, the one most likely to be up to date.
                 */
                const commandFolder = host.resolveCheckoutPath(folder);
                /** Listing them starts the provider, which runs the folder's hooks. */
                if (!(await isFolderTrusted(commandFolder))) {
                    return {
                        commands: [],
                    };
                }
                const key = `${provider}:${commandFolder}`;
                const cached = commandLists.get(key);
                const now = performance.now();
                const entry =
                    cached &&
                    now - cached.listedAt <
                        convertDuration(
                            {
                                seconds: 30,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds
                        ? cached
                        : {
                              listing: tracePerfSpan(`${provider} listCommands`, () => {
                                  return providers[provider].listCommands({
                                      cwd: commandFolder,
                                  });
                              }),
                              listedAt: now,
                              requestId: ++commandListRequests.lastId,
                          };
                if (entry !== cached) {
                    commandLists.set(key, entry);
                    void entry.listing.then(
                        (commands) => {
                            if (entry.requestId > (savedCommandListIds.get(key) ?? 0)) {
                                listingCache.saveCommands(key, commands);
                                savedCommandListIds.set(key, entry.requestId);
                            }
                        },
                        () => {
                            if (commandLists.get(key) === entry) {
                                commandLists.delete(key);
                            }
                        },
                    );
                }
                const savedCommands = listingCache.readCommands(key);
                if (savedCommands) {
                    return {
                        commands: savedCommands,
                    };
                }
                try {
                    const commands = await entry.listing;
                    return {
                        commands: listingCache.readCommands(key) || commands,
                    };
                } catch (error) {
                    const fallback = listingCache.readCommands(key);
                    if (!fallback) {
                        throw error;
                    }
                    return {
                        commands: fallback,
                    };
                }
            },
            async listPathEntries({folder, path}) {
                return {
                    entries: await readPathEntries({
                        cwd: folder,
                        folder: path,
                        /**
                         * The request names `folder`, so only a folder the sidebar lists is
                         * trusted.
                         */
                        allowedFolders: [
                            ...(getMemberAccess(host.findRequestUser())?.folders || [
                                (await host.loadSettings()).composerPathRoot || '~',
                            ]),
                            ...(host.findFolderRepoPath(folder) ? [folder] : []),
                        ],
                    }),
                };
            },
            listMcpServers({target, isNewServerLoadEnabled}) {
                return changeMcpServers({
                    target,
                    change: isNewServerLoadEnabled
                        ? async (control) => {
                              await control.loadNewServers?.();
                          }
                        : undefined,
                });
            },
            async setMcpServerEnabled({target, serverName, isEnabled}) {
                return await changeMcpServers({
                    target,
                    async change(control) {
                        await control.setServerEnabled({
                            serverName,
                            isEnabled,
                        });
                    },
                });
            },
            async reconnectMcpServer({target, serverName}) {
                return await changeMcpServers({
                    target,
                    async change(control) {
                        await control.reconnectServer(serverName);
                    },
                });
            },
            signInMcpServer: startMcpSignIn,
            async addMcpServer({target, serverName, serverUrl}) {
                try {
                    await mcpHub.addServer({
                        serverName,
                        serverUrl,
                    });
                } catch (error) {
                    return {
                        ...(await changeMcpServers({
                            target,
                            change: undefined,
                        })),
                        error: `Couldn't add ${serverName}: ${extractErrorMessage(error)}`,
                        authUrl: '',
                        isCallbackExpected: false,
                    };
                }
                return await startMcpSignIn({
                    target,
                    serverName,
                    isSignInForced: false,
                });
            },
            async removeMcpServer({target, serverName}) {
                return await changeMcpServers({
                    target,
                    async change(control) {
                        await mcpHub.removeServer(serverName);
                        await control.loadNewServers?.();
                    },
                });
            },
            async submitMcpSignInCallback({target, serverName, callbackUrl}) {
                return await changeMcpServers({
                    target,
                    async change(control) {
                        await control.submitSignInCallbackUrl({
                            serverName,
                            callbackUrl,
                        });
                    },
                });
            },
            async createThread(request) {
                return await createThread({
                    ...request,
                    origin: findNewThreadOrigin(request),
                    prUrl: undefined,
                });
            },
            async readThread({threadId, ...page}) {
                return await store.readThread(threadId, page);
            },
            async readThreadItems(request) {
                return await store.readThreadItems(request);
            },
            async uploadFile(request) {
                return {
                    path: await saveUpload({
                        ...request,
                        uploadsDir: tempDir,
                    }),
                };
            },
            async appendUpload(request) {
                await appendUpload({
                    ...request,
                    uploadsDir: tempDir,
                });
                return {};
            },
            async readUpload(request) {
                return {
                    dataBase64: await readUpload({
                        ...request,
                        uploadsDir: tempDir,
                    }),
                };
            },
            async readImage({imagePath}) {
                const access = getMemberAccess(host.findRequestUser());
                if (access) {
                    const resolvedPath = resolve(imagePath);
                    if (dirname(resolvedPath) !== resolve(tempDir)) {
                        const repoPath = findContainingRepoPath({
                            path: resolvedPath,
                            findFolderRepoPath: host.findFolderRepoPath,
                        });
                        if (
                            !repoPath ||
                            !canAccessFolder({
                                access,
                                repoPath,
                            })
                        ) {
                            throw new Error('You do not have access to this image.');
                        }
                    }
                }
                return await readChatImage(imagePath);
            },
            async sendMessage(request) {
                /** Replying instead of answering leaves the thread's `ask_user` questions behind. */
                await declineThreadRequests({
                    threadId: request.threadId,
                    isAskUser: true,
                });
                await sendMessage(request);
                return ok;
            },
            async runShellCommand(request) {
                await runShellCommand(request);
                return ok;
            },
            async interrupt({threadId, withdrawRecentMessage}) {
                const withdrawn =
                    withdrawRecentMessage &&
                    busyThreadStatuses[await store.readThreadStatus(threadId)]
                        ? await store.removeRecentUserMessage({
                              threadId,
                              sentAfterMs:
                                  Date.now() -
                                  convertDuration(
                                      {
                                          seconds: 10,
                                      },
                                      {
                                          milliseconds: true,
                                      },
                                  ).milliseconds,
                          })
                        : undefined;
                if (withdrawn) {
                    withdrawnMessageOrders.set(threadId, withdrawn.order);
                }
                await declineThreadRequests({
                    threadId,
                    isAskUser: false,
                });
                const session = sessions.get(threadId);
                if (session) {
                    await (await session).interrupt();
                } else {
                    await store.updateThread(threadId, {
                        status: ThreadStatus.Idle,
                        backgroundTaskCount: 0,
                    });
                }
                return {
                    ...ok,
                    withdrawnText: withdrawn?.text || '',
                };
            },
            async forkThread({threadId}) {
                const details = await store.findForkDetails(threadId);
                /**
                 * Read before the session is copied. A running thread can finish more items during
                 * that copy, and the fork would show replies its agent never saw.
                 */
                const items = await store.readFinishedItems(threadId);
                const sourceSessionId = details.providerSessionId;
                const forkSession = providers[details.provider].forkSession;
                const sidebarThreadId = details.sidebarThreadId || undefined;
                const {id} = await store.createThread({
                    id: createCuid2() satisfies string as ChatThreadId,
                    repoPath: details.repoPath,
                    cwd: details.cwd,
                    provider: details.provider,
                    model: details.model,
                    effort: details.effort,
                    speedTier: details.speedTier,
                    isUltracodeEnabled: details.isUltracodeEnabled,
                    runtimeMode: details.runtimeMode,
                    title: 'Fork',
                    hasCustomTitle: true,
                    origin: findNewThreadOrigin({
                        sidebarThreadId,
                    }),
                    sidebarThreadId,
                    authMethodId: details.authMethodId,
                    customProviderId: details.customProviderId,
                    pluginLaunch: details.pluginLaunch,
                    ownerUserId: host.findRequestUser()?.id,
                    /**
                     * Without a session of its own, the fork's first message hands its provider the
                     * copied messages instead, as for a provider switch.
                     */
                    providerSessionId:
                        sourceSessionId && forkSession
                            ? await wrapInTry(() => forkSession(sourceSessionId), {
                                  fallbackValue: undefined,
                              })
                            : undefined,
                });
                await store.addCopiedItems({
                    threadId: id,
                    items,
                });
                return {
                    thread: await store.findThread(id),
                };
            },
            async restartThread({threadId}) {
                await stopSession(threadId);
                await addNotice({
                    threadId,
                    text: 'Stopped the AI process. The next message starts a new one.',
                });
                return ok;
            },
            async resolveRequest({requestId, decision, answers}) {
                await settleApproval(requestId, decision, answers);
                return ok;
            },
            async moveToWorktree({threadId, folder, branchName}) {
                const thread = await store.findThread(threadId);
                const sidebarThreadId = thread.sidebarThreadId || undefined;
                const worktreeDetails = await store.findWorktreeDetails(
                    sidebarThreadId || threadId,
                );
                if (worktreeDetails.worktreeBranch) {
                    throw new Error('This thread is already in its own worktree.');
                }
                /** All AI Chat tabs in a sidebar thread share its folder and move together. */
                const peerChatIds = sidebarThreadId
                    ? (
                          await store.listActiveChatIds({
                              sidebarThreadId,
                              cwd: worktreeDetails.cwd,
                          })
                      ).filter((id) => id !== threadId)
                    : [];
                const sidebarDetails = sidebarThreadId
                    ? await store.findSidebarThreadTitleDetails(sidebarThreadId)
                    : undefined;
                /**
                 * An untitled thread's current title may still be the first message's raw text.
                 * Without a generated title, the branch gets a placeholder name that a later title
                 * replaces.
                 */
                const name =
                    branchName ||
                    createWorktreeName(
                        (sidebarDetails?.hasCustomTitle
                            ? sidebarDetails.title
                            : await tracePerfSpan('generate thread title', () => {
                                  return generateThreadTitle({
                                      threadId,
                                  });
                              })) || '',
                    );
                await tracePerfSpan('move to new worktree', () => {
                    return moveThreadToNewWorktree({
                        threadId,
                        sidebarThreadId,
                        folder: folder ? normalizePath(folder) : worktreeDetails.cwd,
                        name,
                    });
                });
                const movedThread = await store.findThread(threadId);
                await Promise.all(
                    peerChatIds.map((id) => {
                        return store.updateThread(id, {
                            cwd: movedThread.cwd,
                            worktreeBranch: name,
                        });
                    }),
                );
                await tracePerfSpan('stop session', () => {
                    return Promise.all(
                        [
                            threadId,
                            ...peerChatIds,
                        ].map((id) => stopSessionAfterTurn(id)),
                    );
                });
                return {
                    thread: await store.findThread(threadId),
                };
            },
            async moveToExistingWorktree({threadId, folder}) {
                const thread = await store.findThread(threadId);
                const sidebarThreadId = thread.sidebarThreadId || undefined;
                const worktreePath = normalizePath(folder);
                const [
                    currentCheckout,
                    worktree,
                ] = await Promise.all([
                    readCheckoutState(thread.cwd).catch(() => undefined),
                    readCheckoutState(worktreePath).catch(() => undefined),
                ]);
                if (thread.worktreeBranch || currentCheckout?.isLinkedWorktree) {
                    /** `createWorktreeThreads` could give the worktree it left a new, empty thread. */
                    throw new Error(`This thread is already in a worktree, at ${thread.cwd}.`);
                } else if (
                    dirname(worktreePath) !== thread.repoPath ||
                    !worktree?.isLinkedWorktree ||
                    !worktree.branch
                ) {
                    throw new Error(
                        `${folder} isn't a git worktree on a branch directly inside ${thread.repoPath}.`,
                    );
                }
                if (sidebarThreadId) {
                    await store.updateSidebarThread(sidebarThreadId, {
                        cwd: worktreePath,
                        worktreeBranch: worktree.branch,
                    });
                }
                const peerChatIds = sidebarThreadId
                    ? (
                          await store.listActiveChatIds({
                              sidebarThreadId,
                              cwd: thread.cwd,
                          })
                      ).filter((id) => id !== threadId)
                    : [];
                await awaitedForEach(
                    [
                        threadId,
                        ...peerChatIds,
                    ],
                    async (id) => {
                        /**
                         * Saved before the process restarts, so `createWorktreeThreads` never sees the
                         * worktree without a thread.
                         */
                        await store.updateThread(id, {
                            cwd: worktreePath,
                            worktreeBranch: worktree.branch,
                        });
                        await stopSessionAfterTurn(id);
                    },
                );
                await addNotice({
                    threadId,
                    text: `Moved to the worktree at ${worktreePath}.`,
                });
                return {
                    thread: await store.findThread(threadId),
                };
            },
            async setThreadModel({
                threadId,
                provider,
                model,
                effort,
                speedTier,
                isUltracodeEnabled,
                customProviderId,
            }) {
                /** The provider whose turn the new one has to continue, if any. */
                const interruptedLabel = await queueProviderChange(threadId, async () => {
                    const previous = await store.findModelDetails(threadId);
                    const isNewProvider = !isSameProvider({
                        first: previous,
                        second: {
                            provider,
                            customProviderId,
                        },
                    });
                    const isRunning = busyThreadStatuses[previous.status];
                    /** A thread still making its worktree has yet to send its first message. */
                    const hadSession = sessions.has(threadId);
                    if (isRunning && isNewProvider) {
                        await haltTurn(threadId);
                    } else if (isRunning) {
                        /** Releasing the session would end the turn, so the live session switches. */
                        await (
                            await sessions.get(threadId)?.catch(() => undefined)
                        )?.setModel({
                            model,
                            effort: effort || undefined,
                            speedTier: speedTier || undefined,
                            isUltracodeEnabled: !!isUltracodeEnabled,
                        });
                    } else {
                        /** The next message starts the provider again, resuming on the new model. */
                        await releaseSession(threadId);
                    }
                    const {status} = await store.updateThread(threadId, {
                        provider,
                        model,
                        effort: effort || null,
                        speedTier: speedTier || null,
                        isUltracodeEnabled: !!isUltracodeEnabled,
                        customProviderId: customProviderId || null,
                        ...(isNewProvider
                            ? {
                                  providerSessionId: null,
                                  backgroundTaskCount: 0,
                              }
                            : {}),
                    });
                    if (!isNewProvider) {
                        return undefined;
                    }
                    /** The turn can end on its own just before its provider is stopped. */
                    const isTurnOpen = busyThreadStatuses[status];
                    const [
                        previousLabel,
                        label,
                    ] = await Promise.all([
                        findProviderLabel({
                            provider: previous.provider,
                            customProviderId: previous.customProviderId || undefined,
                        }),
                        findProviderLabel({
                            provider,
                            customProviderId: customProviderId || undefined,
                        }),
                    ]);
                    await addNotice({
                        threadId,
                        text: isTurnOpen
                            ? `Switched from ${previousLabel} to ${label} mid-turn. ${label} continues from this chat's messages.`
                            : `Switched from ${previousLabel} to ${label}. The next message gives ${label} this chat's earlier messages.`,
                    });
                    return isTurnOpen && hadSession ? previousLabel : undefined;
                });
                if (interruptedLabel) {
                    await sendMessage({
                        threadId,
                        text: `Agent Storm switched this thread from ${interruptedLabel} to you mid-turn, which stopped everything ${interruptedLabel} was still running. Its commands and file changes aren't in the earlier messages, so check the current state of the work, then pick up where it left off.`,
                    });
                }
                return {
                    /** Read again, since the new provider can fail to start. */
                    thread: await store.findThread(threadId),
                };
            },
            async setThreadAuthMethod({threadId, authMethodId}) {
                const previousAuthMethod = await resolveAuthMethod(
                    await store.findAuthDetails(threadId),
                );
                const thread = await store.updateThread(threadId, {
                    authMethodId: authMethodId || null,
                });
                const isRunning = busyThreadStatuses[thread.status];
                /**
                 * Releasing the session would end the turn, so a running thread keeps its login
                 * until `releaseOutdatedAuth` restarts it at the next turn.
                 */
                if (!isRunning) {
                    await releaseSession(threadId);
                }
                const resolvedAuthMethod = await resolveAuthMethod(
                    await store.findAuthDetails(threadId),
                );
                if (resolvedAuthMethod?.id !== previousAuthMethod?.id) {
                    await addNotice({
                        threadId,
                        text: `Switched to ${resolvedAuthMethod?.name || 'no auth method'}. The next ${isRunning ? 'turn' : 'message'} logs in with it.`,
                    });
                }
                return {
                    thread,
                };
            },
            async listAuthMethods() {
                return {
                    authMethods: await authMethodStore.list(),
                };
            },
            listSpeedTierProblems() {
                return {
                    speedTierProblems: speedTierProblemStore.list(),
                };
            },
            async checkSpeedTier({provider, authMethodId, model, speedTier, threadId}) {
                const checkSpeedTier = providers[provider].checkSpeedTier;
                if (!checkSpeedTier) {
                    return {
                        problem: '',
                    };
                }
                const authMethod = await authMethodStore.findWithSecret(authMethodId);
                if (!authMethod) {
                    throw new Error('That auth method no longer exists.');
                }
                const check = await checkSpeedTier({
                    model,
                    speedTier,
                    env: overlayAuthEnv({
                        baseEnv: filterStringEnv(process.env),
                        provider,
                        authEnv: toAuthEnv(authMethod),
                    }),
                }).catch(async (error: unknown) => {
                    if (threadId) {
                        await addNotice({
                            threadId,
                            text: `Checking whether this account can use ${speedTier} speed failed: ${extractErrorMessage(error)}`,
                            isError: true,
                        });
                    }
                    throw error;
                });
                if (check.problem && threadId) {
                    await addNotice({
                        threadId,
                        text: `${check.problem} The thread stays at its current speed.`,
                        isError: true,
                    });
                }
                if (
                    await speedTierProblemStore.record({
                        provider,
                        authMethodId,
                        speedTier,
                        check,
                    })
                ) {
                    emitSpeedTierProblems();
                }
                return {
                    problem: check.problem || '',
                };
            },
            async addAuthMethod({
                name,
                kind,
                secret,
                color,
                fallbackAuthMethodId,
                scopes,
                customProviderId,
                allowsRestrictedData,
            }) {
                if (!name.trim() || !secret.trim()) {
                    throw new Error('An auth method needs a name and a secret.');
                }
                assertSecretCanBePasted(kind);
                if (customProviderId && !(await customProviderStore.find(customProviderId))) {
                    throw new Error('That custom provider no longer exists.');
                }
                const authMethod = await authMethodStore.add({
                    name: name.trim(),
                    kind,
                    secret: secret.trim(),
                    color: color || undefined,
                    fallbackAuthMethodId: fallbackAuthMethodId || undefined,
                    scopes,
                    customProviderId: customProviderId || undefined,
                    allowsRestrictedData: allowsRestrictedData || undefined,
                });
                await emitAuthMethods();
                return {
                    authMethod,
                };
            },
            async updateAuthMethod({
                id,
                name,
                secret,
                planSignInSessionId,
                color,
                fallbackAuthMethodId,
                scopes,
                isDisabled,
                allowsRestrictedData,
            }) {
                if (!name.trim()) {
                    throw new Error('An auth method needs a name.');
                }
                const kind = (await authMethodStore.list()).find(
                    (authMethod) => authMethod.id === id,
                )?.kind;
                if (secret?.trim() && kind) {
                    assertSecretCanBePasted(kind);
                }
                const signIn = planSignInSessionId
                    ? planSignInRuns.get(planSignInSessionId)
                    : undefined;
                if (planSignInSessionId && !signIn) {
                    throw new Error('This sign-in already ended. Start it again.');
                } else if (signIn && signIn.kind !== kind) {
                    throw new Error(
                        `That sign-in is for a ${providerLabels[authMethodKinds[signIn.kind].provider]} ${authMethodKinds[signIn.kind].label}, not this auth method.`,
                    );
                }
                const newSecret = signIn ? await signIn.run.secret : secret?.trim();
                /** Its old login's folder, which nothing uses once the new login replaces it. */
                const replacedMethod = signIn
                    ? await authMethodStore.findWithSecret(id)
                    : undefined;
                await authMethodStore.update({
                    id,
                    name: name.trim(),
                    secret: newSecret || undefined,
                    color: color || undefined,
                    fallbackAuthMethodId: fallbackAuthMethodId || undefined,
                    scopes: scopes || undefined,
                    isDisabled: isDisabled ?? undefined,
                    allowsRestrictedData: allowsRestrictedData ?? undefined,
                });
                if (planSignInSessionId) {
                    planSignInRuns.delete(planSignInSessionId);
                }
                if (isDisabled || newSecret) {
                    forgetPlanLoginLimits(id);
                }
                if (newSecret && (await speedTierProblemStore.forgetAuthMethod(id))) {
                    emitSpeedTierProblems();
                }
                if (replacedMethod) {
                    await planHomeRemovers[replacedMethod.kind]?.(replacedMethod.secret);
                }
                await emitAuthMethods();
                return {
                    ok: true,
                };
            },
            async deleteAuthMethod({id}) {
                const deleted = await authMethodStore.remove(id);
                modelListings.forget(id);
                forgetPlanLoginLimits(id);
                if (await speedTierProblemStore.forgetAuthMethod(id)) {
                    emitSpeedTierProblems();
                }
                if (deleted) {
                    await planHomeRemovers[deleted.kind]?.(deleted.secret);
                }
                await emitAuthMethods();
                return {
                    ok: true,
                };
            },
            async listCustomProviders() {
                return {
                    customProviders: selectVisibleCustomProviders({
                        customProviders: await customProviderStore.list(),
                        user: host.findRequestUser(),
                    }),
                };
            },
            async addCustomProvider(request) {
                const customProvider = await customProviderStore.add(request);
                emitCustomProviders();
                return {
                    customProvider,
                };
            },
            async updateCustomProvider(customProvider) {
                await customProviderStore.update(customProvider);
                emitCustomProviders();
                return {
                    ok: true,
                };
            },
            async deleteCustomProvider({id}) {
                await customProviderStore.remove(id);
                await awaitedForEach(await authMethodStore.list(), async (authMethod) => {
                    if (authMethod.customProviderId === id) {
                        await calls.deleteAuthMethod({
                            id: authMethod.id,
                        });
                    }
                });
                emitCustomProviders();
                return {
                    ok: true,
                };
            },
            async readAuthPlanLimits({authMethodId}) {
                return await readPlanLoginLimits(authMethodId);
            },
            async readAuthPlanLimitHistory({authMethodId, since}) {
                const usageExports = await waitForPlugin(usageExportsKey);
                return {
                    points:
                        (await usageExports?.readPlanLimitHistory({
                            authMethodKey: authMethodId,
                            since,
                        })) || [],
                };
            },
            async redeemAuthPlanResetCredit({authMethodId, creditId}) {
                const authMethod = await authMethodStore.findWithSecret(authMethodId);
                if (authMethod?.kind !== AuthMethodKind.CodexPlan) {
                    throw new Error('Only a saved Codex plan login has free resets to use.');
                }
                const outcome = await redeemCodexPlanHomeResetCredit({
                    env: await readUserEnv(),
                    planHome: authMethod.secret,
                    creditId,
                });
                if (outcome === PlanResetOutcome.Reset && isPlanSpent(authMethod)) {
                    try {
                        await savePlanLimit({
                            authMethod,
                            resetsAt: undefined,
                        });
                    } catch {
                        log.warning(
                            'Failed to update the saved login after resetting its plan limits.',
                        );
                    }
                }
                try {
                    await readPlanLoginLimitsNow(authMethodId);
                } catch {
                    log.warning('Failed to refresh plan usage after a reset request.');
                }
                return {
                    outcome,
                };
            },
            async startPlanSignIn({kind}) {
                const startRun = planSignInStarters[kind];
                if (!startRun) {
                    throw new Error(
                        `Agent Storm can't sign in for a ${providerLabels[authMethodKinds[kind].provider]} ${authMethodKinds[kind].label}.`,
                    );
                }
                const sessionId = randomUUID();
                const run = startRun(await readUserEnv());
                planSignInRuns.set(sessionId, {
                    kind,
                    run,
                });
                run.secret.then(
                    () => {
                        emit('planSignInDone', {
                            sessionId,
                            errorMessage: '',
                        });
                        /** Drops the secret if the user closes the page without adding or canceling it. */
                        setTimeout(
                            () => {
                                planSignInRuns.get(sessionId)?.run.stop();
                                planSignInRuns.delete(sessionId);
                            },
                            convertDuration(
                                {
                                    hours: 1,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds,
                        ).unref();
                    },
                    (error: unknown) => {
                        /** A canceled run is already gone, and nobody waits on it. */
                        if (planSignInRuns.has(sessionId)) {
                            planSignInRuns.delete(sessionId);
                            emit('planSignInDone', {
                                sessionId,
                                errorMessage: extractErrorMessage(error),
                            });
                        }
                    },
                );
                return {
                    sessionId,
                    signInUrl: await run.signInUrl,
                };
            },
            async sendPlanSignInCode({sessionId, code}) {
                const signIn = planSignInRuns.get(sessionId);
                if (!signIn) {
                    throw new Error('This sign-in already ended. Start it again.');
                }
                await signIn.run.sendCode(code);
                return {
                    ok: true,
                };
            },
            async addPlanSignIn({
                sessionId,
                name,
                color,
                fallbackAuthMethodId,
                scopes,
                allowsRestrictedData,
            }) {
                const signIn = planSignInRuns.get(sessionId);
                if (!signIn) {
                    throw new Error('This sign-in already ended. Start it again.');
                } else if (!name.trim()) {
                    throw new Error('An auth method needs a name.');
                }
                const authMethod = await authMethodStore.add({
                    name: name.trim(),
                    kind: signIn.kind,
                    secret: await signIn.run.secret,
                    color: color || undefined,
                    fallbackAuthMethodId: fallbackAuthMethodId || undefined,
                    scopes,
                    allowsRestrictedData: allowsRestrictedData || undefined,
                });
                planSignInRuns.delete(sessionId);
                await emitAuthMethods();
                return {
                    authMethod,
                };
            },
            cancelPlanSignIn({sessionId}) {
                const signIn = planSignInRuns.get(sessionId);
                planSignInRuns.delete(sessionId);
                signIn?.run.stop();
                return {
                    ok: true,
                };
            },
            async setThreadRuntimeMode({threadId, runtimeMode}) {
                const thread = await store.updateThread(threadId, {
                    runtimeMode,
                });
                await (
                    await sessions.get(threadId)?.catch(() => undefined)
                )?.setRuntimeMode(runtimeMode);
                return {
                    thread,
                };
            },
            async renameThread({threadId, title}) {
                await store.updateThread(threadId, {
                    title,
                    hasCustomTitle: true,
                });
                return {
                    thread: await store.findThread(threadId),
                };
            },
            async renameSidebarThread({sidebarThreadId, title}) {
                await store.updateSidebarThread(sidebarThreadId, {
                    title,
                    hasCustomTitle: true,
                });
                await renamePlaceholderBranch({
                    sidebarThreadId,
                    branch: createWorktreeName(title),
                });
                return {
                    sidebarThread: await store.findSidebarThread(sidebarThreadId),
                };
            },
            async setSidebarThreadPriority({sidebarThreadId, isPriority}) {
                return {
                    sidebarThread: await store.setSidebarThreadPriority(
                        sidebarThreadId,
                        isPriority,
                    ),
                };
            },
            async markThreadRead({threadId}) {
                await store.markThreadRead(threadId);
                return ok;
            },
            async markThreadUnread({threadId}) {
                return {
                    thread: await store.markThreadUnread(threadId),
                };
            },
            async readWorktreeChanges({threadId}) {
                const thread = await store.findWorktreeDetails(threadId);
                const branch = assertWrap.isTruthy(
                    thread.worktreeBranch,
                    `Thread ${threadId} has no worktree branch.`,
                );
                async function readGit(args: ReadonlyArray<string>) {
                    const {stdout} = await runCommand('git', args, {
                        cwd: thread.cwd,
                        timeout: gitTimeout,
                    });
                    return stdout.trim();
                }
                const [
                    status,
                    branchCommitCount,
                    unpushedCommitCount,
                ] = await Promise.all([
                    readGit([
                        'status',
                        '--porcelain',
                    ]),
                    /** `--exclude` applies to the next `--branches` or `--remotes` only. */
                    readGit([
                        'rev-list',
                        '--count',
                        'HEAD',
                        '--not',
                        `--exclude=${branch}`,
                        '--branches',
                        `--exclude=*/${branch}`,
                        '--remotes',
                    ]),
                    readGit([
                        'rev-list',
                        '--count',
                        'HEAD',
                        '--not',
                        '--remotes',
                    ]),
                ]);
                return {
                    hasUncommittedChanges: !!status,
                    branchCommitCount: Number(branchCommitCount),
                    unpushedCommitCount: Number(unpushedCommitCount),
                };
            },
            async archiveThread({threadId}) {
                await store.archiveThread(threadId);
                await tracePerfSpan('stop session', () => stopSession(threadId));
                return ok;
            },
            async archiveSidebarThread({sidebarThreadId, deleteWorktree}) {
                const thread = await store.findWorktreeDetails(sidebarThreadId);
                /**
                 * Archived before stopping, so the sidebar drops the thread right away instead of
                 * after the agent process exits, which can take seconds while the PTY daemon is
                 * busy.
                 */
                const archivedChatIds = await store.archiveSidebarThread(sidebarThreadId);
                await tracePerfSpan('stop sessions', async () => {
                    /**
                     * One chat failing to stop mustn't leave the thread's shells and worktree
                     * behind.
                     */
                    const stops = await Promise.allSettled(
                        archivedChatIds.map((chatId) => stopSession(chatId)),
                    );
                    stops.forEach((stop, index) => {
                        if (stop.status === 'rejected') {
                            log.warning(
                                `Stopping chat ${archivedChatIds[index]} of archived thread ${sidebarThreadId} failed: ${extractErrorMessage(stop.reason)}`,
                            );
                        }
                    });
                });
                await tracePerfSpan('kill shells', async () => {
                    try {
                        const sessions = await host.getFolderSessions(thread.cwd);
                        await Promise.all(
                            getEnumValues(PaneKind).flatMap((kind) => {
                                return sessions[kind]
                                    .filter((session) => {
                                        return session.scope === toThreadScope(sidebarThreadId);
                                    })
                                    .map((session) => {
                                        return host.killPaneSession({
                                            folder: thread.cwd,
                                            kind,
                                            sessionId: session.id,
                                        });
                                    });
                            }),
                        );
                    } catch (error) {
                        log.warning(
                            `Killing the shells of archived thread ${sidebarThreadId} failed: ${extractErrorMessage(error)}`,
                        );
                    }
                });
                if (deleteWorktree && thread.worktreeBranch) {
                    const isWorktreeShared = await store.hasSidebarThreadInFolder(thread.cwd);
                    /**
                     * Not awaited: removing a worktree kills its panes and runs `git worktree
                     * remove`, which takes seconds, and the caller only needs the thread archived.
                     */
                    if (!isWorktreeShared) {
                        host.deleteWorktree({
                            worktreePath: thread.cwd,
                        }).catch((error: unknown) => {
                            log.warning(
                                `Deleting the worktree of archived thread ${sidebarThreadId} failed: ${extractErrorMessage(error)}`,
                            );
                        });
                    }
                }
                return ok;
            },
            listArchivedThreads(request) {
                return store.listArchivedThreads(request);
            },
            async unarchiveSidebarThread({sidebarThreadId}) {
                const archived = await store.findArchivedSidebarThread(sidebarThreadId);
                /**
                 * Done before unarchiving, since the deleted-worktree sweep would archive the
                 * thread again while its folder is still missing.
                 */
                const worktreePath =
                    archived.worktreeBranch && (await isFolderMissing(archived.cwd))
                        ? (
                              await host.createWorktree({
                                  folder: archived.repoPath,
                                  name: archived.worktreeBranch,
                                  scope: toThreadScope(sidebarThreadId),
                              })
                          ).worktreePath
                        : undefined;
                const result = await store.unarchiveSidebarThread({
                    sidebarThreadId,
                    cwd: worktreePath ? normalizePath(worktreePath) : undefined,
                });
                if (worktreePath && result.chats[0]) {
                    await addNotice({
                        threadId: result.chats[0].id,
                        text: `Unarchived into a new worktree of branch ${archived.worktreeBranch} at ${worktreePath}.`,
                    });
                }
                /** The thread's saved layout may have lost a chat's tab while it was archived. */
                result.chats.forEach((chat) => {
                    emit(
                        'showChatTab',
                        {
                            threadId: chat.id,
                            sidebarThreadId,
                        },
                        {
                            ownerUserId: host.findRequestUser()?.id,
                        },
                    );
                });
                return result;
            },
            async startVoiceCall({sdpOffer}) {
                if (
                    !canAccessActivity({
                        access: getMemberAccess(host.findRequestUser()),
                        activityId: voiceActivityId,
                    })
                ) {
                    throw new Error('You do not have access to Voice.');
                }
                return await voiceCalls.startCall({
                    sdpOffer,
                    calls,
                });
            },
            endVoiceCall({callId}) {
                voiceCalls.endCall(callId);
                return ok;
            },
            async readViewerFile(request) {
                assertViewerAccess(request);
                return await readViewerFile({
                    ...request,
                    host,
                });
            },
            async revealViewerFile(request) {
                assertViewerAccess(request);
                await revealViewerFile(request);
                return ok;
            },
            async showThreadFile(request) {
                await showThreadFile(request);
                return ok;
            },
        };

        /**
         * Rejects calls naming threads the request's account can't see. Some calls stop a session
         * before reading its thread, so they need this check up front. Timeline reads check their
         * primary thread when they load its metadata, before querying its items or approvals.
         * `build-api.test.ts` fails when a request gains a thread-id field that isn't listed here.
         */
        const calls = mapObjectValues(callHandlers, (callName, handler) => {
            const checksThreadOnRead = callName === 'readThread' || callName === 'readThreadItems';
            return async (
                request: Readonly<
                    PartialWithUndefined<{
                        threadId: ChatThreadId | null;
                        sidebarThreadId: SidebarThreadId | null;
                        target: Readonly<McpTarget>;
                        requestId: string;
                    }>
                >,
            ) => {
                await awaitedForEach(
                    [
                        checksThreadOnRead ? undefined : request.threadId,
                        request.sidebarThreadId,
                        request.target && 'threadId' in request.target
                            ? request.target.threadId
                            : undefined,
                        request.requestId && pendingApprovals.get(request.requestId)?.threadId,
                    ],
                    async (threadId) => {
                        if (threadId) {
                            await store.assertThreadVisible(threadId);
                        }
                    },
                );
                return await (
                    handler satisfies (request: never) => unknown as (request: unknown) => unknown
                )(request);
            };
        }) satisfies Record<keyof typeof callHandlers, unknown> as typeof callHandlers;

        const mcpHub = await startMcpHub({
            dataDir,
        });
        const agentToolServer = await startAgentToolServer({
            mcpHub,
            tools: agentTools,
            context: {
                calls,
                findThread: store.findThread,
                findSidebarThreadIfExists: store.findSidebarThreadIfExists.bind(store),
                findSessionDetails: store.findSessionDetails.bind(store),
                isThreadActive: store.isThreadActive,
                assertThreadVisible: store.assertThreadVisible,
                runAsOwner: host.runAsOwner,
                setThreadKeywords(params) {
                    return store.setThreadKeywords(params);
                },
                listFolders: host.listFolders,
                loadSettings: host.loadSettings,
                loadFolderSettings: host.loadFolderSettings,
                canCreateWorktree: host.canCreateWorktree,
                setWatchMode: host.setWatchMode,
                moveRepo: host.moveRepo,
                async findAuthMethodName(thread) {
                    return (await resolveAuthMethod(thread))?.name || '';
                },
                async askQuestions({threadId, questions}) {
                    if (await store.isThreadUnattended(threadId)) {
                        return false;
                    }
                    const {id} = await store.addRequest({
                        threadId,
                        kind: ApprovalKind.Question,
                        title: 'Question',
                        detail: '',
                        reason: '',
                        questions: [
                            ...questions,
                        ],
                        providerRequestId: `${askUserRequestIdPrefix}${randomUUID()}`,
                    });
                    /** Nothing awaits the answers: settling the request sends them as a message. */
                    void trackPendingRequest({
                        requestId: id,
                        threadId,
                        questions: [
                            ...questions,
                        ],
                        isAskUser: true,
                    });
                    return true;
                },
                async showImages({threadId, imagePaths, caption}) {
                    await Promise.all(imagePaths.map(checkChatImage));
                    await store.putItem({
                        threadId,
                        turnId: readTurnId(threadId),
                        kind: ThreadItemKind.AssistantMessage,
                        status: ThreadItemStatus.Completed,
                        title: '',
                        text: caption,
                        imagePaths,
                    });
                },
                showFile: showThreadFile,
                showChatTab({threadId, sidebarThreadId}) {
                    emit(
                        'showChatTab',
                        {
                            threadId,
                            sidebarThreadId,
                        },
                        {
                            ownerUserId: host.findRequestUser()?.id,
                        },
                    );
                },
                readCheckoutState,
                async isBranchNameTaken({folder, name}) {
                    const [
                        hasBranch,
                        worktrees,
                    ] = await Promise.all([
                        runCommand(
                            'git',
                            [
                                'rev-parse',
                                '--verify',
                                '--quiet',
                                `refs/heads/${name}`,
                            ],
                            {
                                cwd: folder,
                                timeout: gitTimeout,
                            },
                        ).then(
                            () => true,
                            () => false,
                        ),
                        readGitWorktrees(folder),
                    ]);
                    return hasBranch || worktrees.some(({path}) => basename(path) === name);
                },
                renamePlaceholderBranch,
                async createBranch({folder, branch}) {
                    await runCommand(
                        'git',
                        [
                            'switch',
                            '--create',
                            branch,
                        ],
                        {
                            cwd: folder,
                            timeout: gitTimeout,
                        },
                    );
                },
                async resetBranch({folder, baseFolder}) {
                    const {stdout} = await runCommand(
                        'git',
                        [
                            'rev-parse',
                            'HEAD',
                        ],
                        {
                            cwd: baseFolder,
                            timeout: gitTimeout,
                        },
                    );
                    await runCommand(
                        'git',
                        [
                            'reset',
                            '--keep',
                            stdout.trim(),
                        ],
                        {
                            cwd: folder,
                            timeout: gitTimeout,
                        },
                    );
                },
                runAfterTurn(threadId, action) {
                    afterTurnActions.set(threadId, [
                        ...(afterTurnActions.get(threadId) || []),
                        action,
                    ]);
                },
            },
            instructions: agentToolInstructions,
            dataDir,
        });

        /**
         * Archives every thread whose worktree folder is gone, however it was deleted (the sidebar,
         * a merged PR's cleanup, or plain `git worktree remove`), and returns their ids. Covers
         * every thread outside the sidebar too (such as a review or watch thread in a deleted
         * review copy) whose folder is gone.
         */
        async function archiveThreadsWithDeletedFolders() {
            try {
                const {sidebarThreads, standaloneThreads} =
                    await store.listThreadsForDeletedFolderCheck();
                const allFolders = removeDuplicates([
                    ...sidebarThreads.map(({cwd}) => cwd),
                    ...standaloneThreads.map(({cwd}) => cwd),
                ]);
                const missingFolders = new Set(await awaitedFilter(allFolders, isFolderMissing));
                const orphanedSidebarIds = sidebarThreads
                    .filter(({cwd}) => missingFolders.has(cwd))
                    .map(({id}) => id);
                const orphanedStandaloneIds = standaloneThreads
                    .filter(({cwd}) => missingFolders.has(cwd))
                    .map(({id}) => id);
                const orphanedSidebarChatIds = await awaitedBlockingMap(
                    orphanedSidebarIds,
                    async (sidebarThreadId) => {
                        /** Read first, since archiving hides them. */
                        const chatIds = await store.listActiveChatIds({
                            sidebarThreadId,
                        });
                        await calls.archiveSidebarThread({
                            sidebarThreadId,
                        });
                        return chatIds;
                    },
                );
                await awaitedForEach(orphanedStandaloneIds, async (threadId) => {
                    await calls.archiveThread({
                        threadId,
                    });
                });
                return [
                    ...orphanedSidebarChatIds.flat(),
                    ...orphanedStandaloneIds,
                ];
            } catch (error) {
                log.warning(
                    `Archiving threads with deleted folders failed: ${extractErrorMessage(error)}`,
                );
                return [];
            }
        }

        /**
         * Stops the processes of threads that have sat idle a while, each of which holds hundreds
         * of megabytes. The thread's next message resumes its conversation in a new process.
         */
        async function releaseIdleSessions() {
            const activeSince =
                Date.now() -
                convertDuration(
                    {
                        minutes: 30,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds;
            function isIdle(threadId: ChatThreadId) {
                return (sessionActivity.get(threadId) ?? 0) < activeSince;
            }
            function isCurrentIdleSession(
                threadId: ChatThreadId,
                session: Promise<ProviderSession>,
            ) {
                return (
                    !shutdown.signal.aborted &&
                    sessions.get(threadId) === session &&
                    isIdle(threadId)
                );
            }
            async function releaseIfIdle(
                threadId: ChatThreadId,
                session: Promise<ProviderSession>,
            ) {
                const started = await session.catch(() => undefined);
                if (
                    !started ||
                    !isCurrentIdleSession(threadId, session) ||
                    started.hasScheduledWork()
                ) {
                    return;
                }
                /** A background command, such as a dev server, dies with the process. */
                const hasWork = await store.hasRunningWork(threadId);
                if (hasWork || !isCurrentIdleSession(threadId, session)) {
                    return;
                }
                await releaseSession(threadId);
            }
            const releases = await Promise.allSettled(
                [
                    ...sessions,
                ]
                    .filter(([threadId]) => isIdle(threadId))
                    .map(
                        ([
                            threadId,
                            session,
                        ]) => releaseIfIdle(threadId, session),
                    ),
            );
            const failure = releases.find((release) => release.status === 'rejected');
            if (failure) {
                log.warning(
                    `Stopping idle AI processes failed: ${extractErrorMessage(failure.reason)}`,
                );
            }
        }

        /**
         * Gives every worktree without a thread one, so a worktree made outside the app (such as by
         * a bot's `git worktree add`) can be opened, archived, and deleted from the sidebar like
         * any other. A worktree whose thread was archived keeps it instead of getting a new one.
         */
        async function createWorktreeThreads() {
            try {
                const moveStartCount = threadWorktreeMoves.startCount;
                const worktrees = await findUnthreadedWorktrees({
                    folders: host.listWorktreeFolders(),
                    findFoldersWithSidebarThreads: store.findFoldersWithSidebarThreads,
                });
                if (
                    !worktrees.length ||
                    threadWorktreeMoves.inProgress ||
                    threadWorktreeMoves.startCount !== moveStartCount
                ) {
                    return;
                }
                await awaitedForEach(worktrees, async (worktree) => {
                    const folder = normalizePath(worktree.path);
                    const repoPath = host.findFolderRepoPath(folder) || folder;
                    await store.createSidebarThread({
                        id: createCuid2() satisfies string as SidebarThreadId,
                        repoPath,
                        cwd: folder,
                        worktreeBranch: worktree.branch,
                        title: worktree.name,
                    });
                });
            } catch (error) {
                log.warning(`Creating threads for worktrees failed: ${extractErrorMessage(error)}`);
            }
        }

        const archivedOnStartThreadIds = new Set(await archiveThreadsWithDeletedFolders());
        await host.unhideThreadRepos(await store.listActiveRepoAudiences());
        await createWorktreeThreads();

        const updateClaudeSdk = skipWhileRunning(async () => {
            const updated = await claudeSdk.update().catch((error: unknown) => {
                log.warning(`Updating the Claude SDK failed: ${extractErrorMessage(error)}`);
                return undefined;
            });
            if (updated) {
                providers[AiProvider.Claude] = updated;
                await modelListings.relist(AiProvider.Claude);
            }
        });
        void updateClaudeSdk();
        const modelRefreshInterval = setInterval(
            skipWhileRunning(async () => {
                await Promise.all([
                    updateClaudeSdk(),
                    modelListings.relist(),
                ]);
            }),
            convertDuration(
                {
                    minutes: 30,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );

        const idleSessionSweep = setInterval(
            skipWhileRunning(releaseIdleSessions),
            convertDuration(
                {
                    minutes: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );

        const deletedWorktreeSweep = setInterval(
            skipWhileRunning(async () => {
                await archiveThreadsWithDeletedFolders();
                await createWorktreeThreads();
            }),
            convertDuration(
                {
                    minutes: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );

        const trimOldArchivedThreads = skipWhileRunning(async () => {
            try {
                await moveInlineImages(prismaClient);
                await trimArchivedThreads({
                    prismaClient,
                    archivedBefore: toJsDate(
                        calculateRelativeDate(getNowInUtcTimezone(), {
                            days: -3,
                        }),
                    ),
                    isThreadInUse(threadId) {
                        return sessions.has(threadId satisfies string as ChatThreadId);
                    },
                });
            } catch (error) {
                log.warning(`Trimming archived threads failed: ${extractErrorMessage(error)}`);
            }
        });

        /** Not awaited: the first trim of a long history takes a while. */
        void trimOldArchivedThreads();
        const archivedThreadTrimSweep = setInterval(
            () => {
                void trimOldArchivedThreads();
            },
            convertDuration(
                {
                    hours: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );

        /** Like a restored AI terminal pane, a thread a restart cut off is told to continue. */
        async function resumeThread({
            threadId,
            turnMessages,
        }: Readonly<{threadId: ChatThreadId; turnMessages: ReadonlyArray<string>}>) {
            await sendMessage({
                threadId,
                text: buildResumeMessage([...turnMessages]),
            });
        }

        /**
         * Takes over a busy thread's provider process, which kept working in the daemon while this
         * server restarted. When the process turns out to be gone, the turn is resumed instead.
         */
        async function reattachThread({
            threadId,
            turnId,
            turnMessages,
        }: Readonly<{
            threadId: ChatThreadId;
            turnId: string;
            turnMessages: ReadonlyArray<string>;
        }>) {
            turnIds.set(threadId, turnId);
            const isNew = new Promise<boolean>((resolve) => {
                attachListeners.set(threadId, resolve);
            });
            try {
                await ensureSession(threadId);
                if (
                    !(await wrapPromiseInTimeout(
                        {
                            seconds: 30,
                        },
                        isNew,
                    ))
                ) {
                    return;
                }
            } catch (error) {
                log.warning(`Reattaching thread ${threadId} failed: ${extractErrorMessage(error)}`);
            }
            attachListeners.delete(threadId);
            await stopSession(threadId);
            await addNotice({
                threadId,
                text: interruptedTurnNotice,
            });
            await resumeThread({
                threadId,
                turnMessages,
            });
        }

        function recoverThreads({
            liveThreadIds,
            busyThreads,
        }: Readonly<Awaited<ReturnType<typeof settleInterruptedThreads>>>) {
            const busyThreadIds = new Set(busyThreads.map(({threadId}) => threadId));
            /**
             * An idle thread's process can still be working, as when a background command ends and
             * starts a reply, so it needs a listener too.
             */
            liveThreadIds
                .filter((threadId) => {
                    return !archivedOnStartThreadIds.has(threadId) && !busyThreadIds.has(threadId);
                })
                .forEach((threadId) => {
                    ensureSession(threadId).catch((error: unknown) => {
                        log.warning(
                            `Reattaching thread ${threadId} failed: ${extractErrorMessage(error)}`,
                        );
                    });
                });
            busyThreads.forEach((thread) => {
                if (archivedOnStartThreadIds.has(thread.threadId)) {
                    return;
                }
                (thread.isLive ? reattachThread(thread) : resumeThread(thread)).catch(
                    (error: unknown) => {
                        log.warning(
                            `Resuming thread ${thread.threadId} failed: ${extractErrorMessage(error)}`,
                        );
                    },
                );
            });
        }

        (await store.listProviderRequests()).forEach((request) => {
            const isAskUser = request.providerRequestId.startsWith(askUserRequestIdPrefix);
            const resolution = trackPendingRequest({
                requestId: request.id,
                threadId: request.threadId,
                questions: request.questions,
                isAskUser,
            });
            /** No provider repeats an `ask_user` question: answering it only sends a message. */
            if (!isAskUser) {
                getOrSetFromMap(restoredRequestsByThread, request.threadId, () => new Map()).set(
                    request.providerRequestId,
                    {
                        requestId: request.id,
                        resolution,
                    },
                );
            }
        });

        /**
         * A thread's first message after a restart waits on a login shell reading its folder's
         * environment, which takes seconds, so the latest threads' folders are read ahead. Only a
         * few: the shell reads share a small pool, and a message to any other folder would queue
         * behind them.
         */
        store
            .listRecentSidebarThreadFolders(3)
            .then(async (folders) => {
                await Promise.all(folders.map(async (cwd) => await readFolderEnv(cwd)));
            })
            .catch((error: unknown) => {
                log.warning(
                    `Reading recent folders' environments failed: ${extractErrorMessage(error)}`,
                );
            });

        recoverThreads(settledThreads);

        /**
         * Only a process list that failed at start defers recovery. The list is read again until it
         * succeeds, so threads left running aren't stuck until the next restart.
         */
        const deferredRecovery: {
            timer: ReturnType<typeof setTimeout> | undefined;
        } = {
            timer: undefined,
        };

        function retryDeferredRecovery() {
            deferredRecovery.timer = setTimeout(
                async () => {
                    try {
                        const retried = await settleInterruptedThreads(
                            await readHostedProcessIds(),
                        );
                        if (shutdown.signal.aborted) {
                            return;
                        } else if (retried.isDeferred) {
                            retryDeferredRecovery();
                            return;
                        }
                        /** A thread started since already has its session. */
                        recoverThreads({
                            ...retried,
                            busyThreads: retried.busyThreads.filter(({threadId}) => {
                                return !sessions.has(threadId);
                            }),
                        });
                    } catch (error) {
                        log.warning(
                            `Recovering interrupted work failed: ${extractErrorMessage(error)}`,
                        );
                        if (!shutdown.signal.aborted) {
                            retryDeferredRecovery();
                        }
                    }
                },
                convertDuration(
                    {
                        seconds: 30,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            );
        }

        if (settledThreads.isDeferred) {
            retryDeferredRecovery();
        }

        return {
            calls,
            exports: pluginExports,
            folderHooks: {
                async moveRepoThreads({from, to}) {
                    const {sidebarThreads, threads} = await store.listRepoThreads(from);
                    if (
                        [
                            ...sidebarThreads,
                            ...threads,
                        ].some(({cwd, deactivatedAt}) => !deactivatedAt && cwd !== from)
                    ) {
                        throw new Error(
                            `${from} has threads in its worktrees, which can't move without their files.`,
                        );
                    }
                    /**
                     * Passing `updatedAt` keeps Prisma's `@updatedAt` from counting the move as
                     * activity. An archived thread can still point at a worktree, which keeps its
                     * path.
                     */
                    await awaitedForEach(sidebarThreads, async ({id, cwd, updatedAt}) => {
                        await store.updateSidebarThread(id, {
                            repoPath: to,
                            cwd: cwd === from ? to : cwd,
                            updatedAt,
                        });
                    });
                    await awaitedForEach(threads, async ({id, cwd, updatedAt}) => {
                        await store.updateThread(id, {
                            repoPath: to,
                            cwd: cwd === from ? to : cwd,
                            updatedAt,
                        });
                    });
                    await awaitedForEach(threads, async ({id, deactivatedAt}) => {
                        if (!deactivatedAt) {
                            await stopSessionAfterTurn(id);
                        }
                    });
                },
                async archiveRepoThreads(repoPath) {
                    const {sidebarThreads, standaloneThreads} =
                        await store.listActiveRepoThreads(repoPath);
                    await Promise.all([
                        ...sidebarThreads.map(async ({id}) => {
                            await calls.archiveSidebarThread({
                                sidebarThreadId: id,
                            });
                        }),
                        ...standaloneThreads.map(async ({id}) => {
                            await calls.archiveThread({
                                threadId: id,
                            });
                        }),
                    ]);
                    const remaining = await store.listActiveRepoThreads(repoPath);
                    if (
                        (sidebarThreads.length || standaloneThreads.length) &&
                        (remaining.sidebarThreads.length || remaining.standaloneThreads.length)
                    ) {
                        throw new Error(
                            'A thread opened while archiving. The folder is still visible.',
                        );
                    }
                },
            },
            onboardingSteps: {
                [BuildOnboardingStep.AuthMethods]: {
                    async isDone() {
                        return !!(await authMethodStore.listIds()).length;
                    },
                },
                [BuildOnboardingStep.BackgroundAuth]: {
                    async isDone() {
                        const [
                            settings,
                            authMethodIds,
                        ] = await Promise.all([
                            host.loadSettings(),
                            authMethodStore.listIds(),
                        ]);
                        return isBackgroundAuthPicked({
                            settings,
                            authMethodIds,
                        });
                    },
                },
            } satisfies Record<BuildOnboardingStep, unknown>,
            async stop() {
                shutdown.abort();
                clearTimeout(deferredRecovery.timer);
                authMethodRefreshTimers.forEach((timer) => clearTimeout(timer));
                authMethodRefreshTimers.clear();
                clearInterval(deletedWorktreeSweep);
                clearInterval(archivedThreadTrimSweep);
                clearInterval(idleSessionSweep);
                clearInterval(modelRefreshInterval);
                stopFolderPrListener();
                stopFirstAdminListener();
                /**
                 * Providers keep running in the daemon, so nothing stopping below may reach them: a
                 * decline answered on the way out would stop the turn this restart should spare.
                 */
                hostedAttachments.forEach((attachment) => attachment.detach());
                hostedAttachments.clear();
                [...pendingApprovals.values()].forEach((pending) => {
                    pending.resolve({
                        decision: ApprovalDecision.Decline,
                        answers: [],
                    });
                });
                pendingApprovals.clear();
                await Promise.all(
                    [...sessions.values()].map(async (session) => {
                        (await session.catch(() => undefined))?.stop();
                    }),
                );
                sessions.clear();
                mcpSignInSessions.forEach((held) => {
                    clearTimeout(held.closeTimer);
                    held.control.close();
                });
                mcpSignInSessions.clear();
                const runningSignIns = [
                    ...planSignInRuns.values(),
                ];
                planSignInRuns.clear();
                runningSignIns.forEach((signIn) => signIn.run.stop());
                clearInterval(freePlanReadInterval);
                claudeMcpLoginSync.stop();
                planLoginReadTimers.forEach((timer) => clearTimeout(timer));
                planLoginReadTimers.clear();
                voiceCalls.stop();
                await agentToolServer.stop();
                mcpHub.stop();
                await customProviderRelay.stop();
                await prismaClient.$disconnect();
            },
        };
    },
});
