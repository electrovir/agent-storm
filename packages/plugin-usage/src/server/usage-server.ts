import {
    canAccessFolder,
    createKeyedSingleFlight,
    getMemberAccess,
    type PluginCallRequest,
} from '@agent-storm/common';
import {definePluginServer, type PluginCallHandlers} from '@agent-storm/core/server';
import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    extractErrorMessage,
    getEnumValues,
    getObjectTypedValues,
    getOrSetFromMap,
    log,
    mapObjectValues,
    type PartialWithUndefined,
    PromiseQueue,
    type SelectFrom,
} from '@augment-vir/common';
import {type AnyDuration, convertDuration} from 'date-vir';
import {randomUUID} from 'node:crypto';
import {
    type AuthMethodInfo,
    type PlanLimits,
    type PlanLimitWindow,
    type PlanResetCredit,
    usageApi,
    UsageAuthMethod,
    UsageProvider,
} from '../usage-api.js';
import {type UsageRecordInput, type UsageServerExports} from '../usage-exports.js';
import {readCodexPlanLimits} from './codex-plan-limits.js';
import {loadModelPrices, type ModelPriceHistory} from './model-prices.js';
import {isPlanHistoryStale} from './plan-history-revision.js';
import {openUsageDatabase} from './usage-database.js';
import {createUsageStore, toLoginAuthMethodKey} from './usage-store.js';

function toMilliseconds(duration: Readonly<AnyDuration>) {
    return convertDuration(duration, {
        milliseconds: true,
    }).milliseconds;
}

/**
 * How to read the plan of each provider's own login. Unset for Claude: the Build plugin reads each
 * saved Claude plan login's plan instead, through its own login.
 */
const planLimitReaders: Readonly<
    Record<
        UsageProvider,
        | ((cwd: string) => Promise<
              Readonly<
                  {
                      planName: string | undefined;
                      windows: PlanLimitWindow[];
                  } & PartialWithUndefined<{
                      /** What the plan billed beyond its limits this billing period, when it says. */
                      overageSpentUsd: number;
                      /** Free resets of the plan's limits it has left, when it says. */
                      resetCreditCount: number;
                      /** The plan's free resets, when it lists them. */
                      resetCredits: PlanResetCredit[];
                  }>
              >
          >)
        | undefined
    >
> = {
    [UsageProvider.Claude]: undefined,
    [UsageProvider.Codex]: readCodexPlanLimits,
    [UsageProvider.Antigravity]: undefined,
    [UsageProvider.Custom]: undefined,
};

const loginReadProviders = getEnumValues(UsageProvider).filter((provider) => {
    return planLimitReaders[provider];
});

/** The auth method key of `provider`'s own login's plan. */
function toLoginPlanKey(provider: UsageProvider) {
    return toLoginAuthMethodKey({
        provider,
        authMethod: UsageAuthMethod.Plan,
    });
}

export default definePluginServer({
    api: usageApi,
    async start({emit, dataDir, host}) {
        const prismaClient = await openUsageDatabase(dataDir);
        const store = createUsageStore(prismaClient);
        await store.ensureStartingAuthMethods(loginReadProviders);
        const latestPlanLimits = await store.readLatestPlanLimits();
        const savedResetCredits = await store.readResetCredits();

        const state: {
            prices: ModelPriceHistory;
            /**
             * Each plan's latest plan limits, by auth method key: each provider login's, which this
             * plugin reads, and each Agent Storm plan login's, which the Build plugin reads. Starts
             * with the readings saved before a restart.
             */
            planLimits: Record<string, PlanLimits>;
            planHistoryRevision: string;
            visiblePlanLimitKeys: ReadonlySet<string> | undefined;
            cachedVisiblePlanLimits: PlanLimits[] | undefined;
            /**
             * Each Agent Storm auth method's color and its custom provider's color and logo, by
             * auth method key, as the Build plugin last synced them. Kept out of the database since
             * only existing auth methods have them.
             */
            syncedLooks: Readonly<
                Partial<
                    Record<
                        string,
                        Readonly<
                            SelectFrom<
                                AuthMethodInfo,
                                {
                                    color: true;
                                    customProviderColor: true;
                                    customProviderLogoDataUrl: true;
                                }
                            >
                        >
                    >
                >
            >;
            /** Each provider login's reading in progress. */
            planReads: PartialWithUndefined<Record<UsageProvider, Promise<void>>>;
            /** Each provider login's reading waiting out the gap between readings. */
            planReadTimers: PartialWithUndefined<
                Record<UsageProvider, ReturnType<typeof setTimeout>>
            >;
            usageEventTimer: ReturnType<typeof setTimeout> | undefined;
            isStopped: boolean;
        } = {
            prices: await store.readModelPriceHistory().catch((error: unknown) => {
                log.warning(
                    `Usage failed to read saved model prices: ${extractErrorMessage(error)}`,
                );
                return {};
            }),
            planLimits: mapObjectValues(
                {
                    ...arrayToObject(
                        loginReadProviders,
                        (provider) => {
                            return {
                                key: toLoginPlanKey(provider),
                                value: {
                                    provider,
                                    authMethodKey: toLoginPlanKey(provider),
                                    planName: undefined,
                                    windows: [],
                                    problem: undefined,
                                    checkedAt: 0,
                                },
                            };
                        },
                        {
                            useRequired: true,
                        },
                    ),
                    ...mapObjectValues(latestPlanLimits, (authMethodKey, latest) => {
                        return {
                            provider: latest.provider,
                            authMethodKey,
                            planName: undefined,
                            windows: latest.windows,
                            problem: undefined,
                            checkedAt: latest.recordedAt,
                        };
                    }),
                },
                (authMethodKey, planLimits) => {
                    return {
                        ...planLimits,
                        resetCreditCount: savedResetCredits[authMethodKey],
                    };
                },
            ),
            planHistoryRevision: randomUUID(),
            visiblePlanLimitKeys: undefined,
            cachedVisiblePlanLimits: undefined,
            syncedLooks: {},
            planReads: {},
            planReadTimers: {},
            usageEventTimer: undefined,
            isStopped: false,
        };
        const savedPlanLimitWrites = new Map<string, PromiseQueue>();
        const authMethodSync: {
            queue: PromiseQueue;
            lastSynced: Parameters<UsageServerExports['syncSavedAuthMethods']>[0] | undefined;
            needsRepricing: boolean;
        } = {
            queue: new PromiseQueue(),
            lastSynced: undefined,
            needsRepricing: false,
        };
        const usageReads = new PromiseQueue();
        /**
         * Each `sinceDay`'s read that hasn't started yet, which later callers share. Every open
         * window reloads on each usage event, and while agents run those come faster than a long
         * range reads, so unshared reads pile up without end.
         */
        const waitingUsageReads = new Map<string, ReturnType<typeof store.readUsage>>();

        function readUsage(sinceDay: string) {
            const waitingRead = waitingUsageReads.get(sinceDay);
            if (waitingRead) {
                return waitingRead;
            }
            const read = usageReads.add(async () => {
                waitingUsageReads.delete(sinceDay);
                return await store.readUsage(sinceDay, state.prices);
            });
            /** `add` starts the read right away when nothing else is queued. */
            if (usageReads.size > 1) {
                waitingUsageReads.set(sinceDay, read);
            }
            return read;
        }

        function emitPlanLimits() {
            if (!state.isStopped) {
                emit('planLimitsChanged', {});
            }
        }

        function listPlanLimits() {
            state.cachedVisiblePlanLimits ||= getObjectTypedValues(state.planLimits).filter(
                ({authMethodKey}) => {
                    return state.visiblePlanLimitKeys?.has(authMethodKey) ?? true;
                },
            );
            return state.cachedVisiblePlanLimits;
        }

        function setLatestPlanLimits(planLimits: Readonly<PlanLimits>) {
            state.planLimits[planLimits.authMethodKey] = planLimits;
            state.cachedVisiblePlanLimits = undefined;
        }

        const planHistoryReads = createKeyedSingleFlight<
            string,
            Awaited<ReturnType<typeof store.readPlanLimitHistory>>
        >();

        async function readUsagePlans({
            planHistorySince,
            knownPlanHistoryRevision,
        }: Readonly<PluginCallRequest<typeof usageApi, 'readUsagePlans'>>) {
            const planHistoryRevision = state.planHistoryRevision;
            const planHistory = isPlanHistoryStale({
                knownRevision: knownPlanHistoryRevision,
                currentRevision: planHistoryRevision,
            })
                ? await planHistoryReads.run(`${planHistoryRevision}:${planHistorySince}`, () => {
                      return store.readPlanLimitHistory(planHistorySince);
                  })
                : undefined;
            return {
                planLimits: listPlanLimits(),
                planHistoryRevision,
                ...(planHistory && {
                    planHistory,
                }),
            };
        }

        /** Tells open windows about new usage, at most once every few seconds. */
        function announceUsage() {
            if (state.usageEventTimer || state.isStopped) {
                return;
            }
            state.usageEventTimer = setTimeout(
                () => {
                    state.usageEventTimer = undefined;
                    emit('usageRecorded', {});
                },
                toMilliseconds({
                    seconds: 3,
                }),
            );
        }

        function announceAuthMethods() {
            if (!state.isStopped) {
                emit('authMethodsChanged', {});
            }
        }

        async function recordUsages(records: ReadonlyArray<UsageRecordInput>) {
            if (!records.length) {
                return;
            }
            if (await store.recordUsages(records, state.prices)) {
                announceAuthMethods();
            }
            announceUsage();
        }

        async function savePlanReading({
            provider,
            authMethodKey,
            windows,
            resetCreditCount,
            overageSpentUsd,
            recordedAt,
        }: Readonly<{
            provider: UsageProvider;
            authMethodKey: string;
            windows: Parameters<typeof store.recordPlanLimits>[0]['windows'];
            resetCreditCount: number | null | undefined;
            overageSpentUsd: number | undefined;
            recordedAt: number;
        }>) {
            await store.recordPlanLimits({
                provider,
                authMethodKey,
                windows,
                recordedAt,
            });
            state.planHistoryRevision = randomUUID();
            if (resetCreditCount != undefined) {
                await store.recordResetCredits({
                    provider,
                    authMethodKey,
                    availableCount: resetCreditCount,
                    recordedAt,
                });
            }
            if (
                overageSpentUsd != undefined &&
                (await store.recordOverageSpend({
                    provider,
                    authMethodKey,
                    spentUsd: overageSpentUsd,
                    recordedAt,
                }))
            ) {
                announceUsage();
            }
        }

        async function readPlanLimitsNow(provider: UsageProvider) {
            const checkedAt = Date.now();
            const authMethodKey = toLoginPlanKey(provider);
            try {
                const {planName, windows, overageSpentUsd, resetCreditCount, resetCredits} =
                    await assertWrap.isDefined(planLimitReaders[provider])(dataDir);
                await savePlanReading({
                    provider,
                    authMethodKey,
                    windows,
                    resetCreditCount,
                    overageSpentUsd,
                    recordedAt: checkedAt,
                });
                setLatestPlanLimits({
                    provider,
                    authMethodKey,
                    planName,
                    windows,
                    resetCreditCount:
                        resetCreditCount ?? state.planLimits[authMethodKey]?.resetCreditCount,
                    resetCredits: resetCredits || state.planLimits[authMethodKey]?.resetCredits,
                    problem: undefined,
                    checkedAt,
                });
            } catch (error) {
                setLatestPlanLimits({
                    provider,
                    authMethodKey,
                    planName: undefined,
                    windows: [],
                    ...state.planLimits[authMethodKey],
                    problem: extractErrorMessage(error),
                    checkedAt,
                });
            }
            emitPlanLimits();
        }

        /** Joins the provider login's reading in progress, if any, instead of starting another. */
        async function readPlanLimits(provider: UsageProvider) {
            const reading = state.planReads[provider] || readPlanLimitsNow(provider);
            state.planReads[provider] = reading;
            try {
                await reading;
            } finally {
                state.planReads[provider] = undefined;
            }
        }

        const minPlanReadGap = toMilliseconds({
            minutes: 1,
        });

        function notifyRateLimitsChanged(provider: UsageProvider) {
            if (!planLimitReaders[provider] || state.planReadTimers[provider] || state.isStopped) {
                return;
            }
            state.planReadTimers[provider] = setTimeout(
                async () => {
                    state.planReadTimers[provider] = undefined;
                    await readPlanLimits(provider);
                },
                Math.max(
                    0,
                    (state.planLimits[toLoginPlanKey(provider)]?.checkedAt || 0) +
                        minPlanReadGap -
                        Date.now(),
                ),
            );
        }

        async function readAllPlanLimits() {
            await Promise.all(loginReadProviders.map(readPlanLimits));
        }

        async function refreshPrices() {
            try {
                state.prices = await store.recordModelPrices({
                    prices: await loadModelPrices(dataDir),
                    checkedAt: Date.now(),
                });
                await store.estimateMissingCosts(state.prices);
                announceUsage();
            } catch (error) {
                log.warning(`Usage failed to load model prices: ${extractErrorMessage(error)}`);
            }
        }

        const intervals = [
            setInterval(
                readAllPlanLimits,
                toMilliseconds({
                    minutes: 5,
                }),
            ),
            setInterval(
                refreshPrices,
                toMilliseconds({
                    hours: 6,
                }),
            ),
        ];

        void refreshPrices();
        void readAllPlanLimits();

        const calls: PluginCallHandlers<typeof usageApi> = {
            async readUsage({sinceDay, ...planRequest}) {
                const [
                    usage,
                    plans,
                ] = await Promise.all([
                    readUsage(sinceDay),
                    readUsagePlans(planRequest),
                ]);
                const access = getMemberAccess(host.findRequestUser());
                return {
                    ...usage,
                    ...plans,
                    groups: usage.groups.filter(({repoPath}) => {
                        return canAccessFolder({
                            access,
                            repoPath,
                        });
                    }),
                    authMethods: usage.authMethods.map((authMethod) => {
                        return {
                            ...authMethod,
                            ...state.syncedLooks[authMethod.key],
                        };
                    }),
                };
            },
            readUsagePlans,
            async setHiddenAuthMethods({authMethodKeys}) {
                if (await store.setHiddenAuthMethods(authMethodKeys)) {
                    announceAuthMethods();
                }
                return {};
            },
        };

        return {
            calls,
            exports: {
                async recordUsage(record) {
                    await recordUsages([
                        record,
                    ]);
                },
                notifyRateLimitsChanged,
                syncSavedAuthMethods(authMethods) {
                    return authMethodSync.queue.add(async () => {
                        if (
                            state.isStopped ||
                            check.deepEquals(authMethodSync.lastSynced, authMethods)
                        ) {
                            return;
                        }
                        authMethodSync.lastSynced = undefined;
                        const didBaseUrlChange = await store.syncSavedAuthMethods(authMethods);
                        authMethodSync.needsRepricing ||= didBaseUrlChange;
                        if (authMethodSync.needsRepricing) {
                            await store.estimateMissingCosts(state.prices);
                            authMethodSync.needsRepricing = false;
                            announceUsage();
                        }
                        state.visiblePlanLimitKeys = new Set([
                            ...loginReadProviders.map(toLoginPlanKey),
                            ...authMethods.map(({id}) => id),
                        ]);
                        state.cachedVisiblePlanLimits = undefined;
                        state.syncedLooks = arrayToObject(
                            authMethods,
                            ({id, color, customProviderColor, customProviderLogoDataUrl}) => {
                                return {
                                    key: id,
                                    value: {
                                        color,
                                        customProviderColor,
                                        customProviderLogoDataUrl,
                                    },
                                };
                            },
                        );
                        announceAuthMethods();
                        emitPlanLimits();
                        authMethodSync.lastSynced = authMethods;
                    });
                },
                async recordSavedPlanLimits({savedAuthMethodId, planLimits, overageSpentUsd}) {
                    if (state.isStopped) {
                        return;
                    }
                    const queue = getOrSetFromMap(
                        savedPlanLimitWrites,
                        savedAuthMethodId,
                        () => new PromiseQueue(),
                    );
                    try {
                        await queue.add(async () => {
                            if (!planLimits.problem) {
                                await savePlanReading({
                                    provider: planLimits.provider,
                                    authMethodKey: savedAuthMethodId,
                                    windows: planLimits.windows,
                                    resetCreditCount: planLimits.resetCreditCount,
                                    overageSpentUsd,
                                    recordedAt: planLimits.checkedAt,
                                });
                            }
                            const latest = state.planLimits[savedAuthMethodId];
                            if (!latest || latest.checkedAt <= planLimits.checkedAt) {
                                setLatestPlanLimits({
                                    ...planLimits,
                                    authMethodKey: savedAuthMethodId,
                                });
                            }
                            emitPlanLimits();
                        });
                    } finally {
                        if (!queue.size && savedPlanLimitWrites.get(savedAuthMethodId) === queue) {
                            savedPlanLimitWrites.delete(savedAuthMethodId);
                        }
                    }
                },
                async fillThreadOrigins(readThreads) {
                    await store.fillThreadOrigins(readThreads);
                },
                async readThreadsCost(params) {
                    return await store.readThreadsCost(params);
                },
                async findLastAuthMethodKey(threadId) {
                    return await store.findLastAuthMethodKey(threadId);
                },
                listLatestPlanLimits() {
                    return getObjectTypedValues(state.planLimits);
                },
                async readPlanLimitHistory({authMethodKey, since}) {
                    return await store.readPlanLimitHistory(since, authMethodKey);
                },
            } satisfies UsageServerExports,
            async stop() {
                state.isStopped = true;
                intervals.forEach((interval) => clearInterval(interval));
                clearTimeout(state.usageEventTimer);
                getEnumValues(UsageProvider).forEach((provider) => {
                    clearTimeout(state.planReadTimers[provider]);
                });
                await Promise.all([
                    authMethodSync.queue.waitUntilEmpty(),
                    ...[...savedPlanLimitWrites.values()].map((queue) => queue.waitUntilEmpty()),
                ]);
                await prismaClient.$disconnect();
            },
        };
    },
});
