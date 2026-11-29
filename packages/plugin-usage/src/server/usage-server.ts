import {definePluginServer, type PluginCallHandlers} from '@agent-storm/core/server';
import {
    arrayToObject,
    extractErrorMessage,
    getEnumValues,
    getObjectTypedValues,
    log,
    mapObjectValues,
    type PartialWithUndefined,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {type AnyDuration, convertDuration} from 'date-vir';
import {
    type PlanLimits,
    type PlanLimitWindow,
    usageApi,
    UsageAuthMethod,
    UsageProvider,
} from '../usage-api.js';
import {type UsageRecordInput, type UsageServerExports} from '../usage-exports.js';
import {readClaudePlanLimits} from './claude-plan-limits.js';
import {readCodexPlanLimits} from './codex-plan-limits.js';
import {loadModelPrices, type ModelPriceHistory} from './model-prices.js';
import {openUsageDatabase} from './usage-database.js';
import {createUsageStore, toLoginAuthMethodKey} from './usage-store.js';

function toMilliseconds(duration: Readonly<AnyDuration>) {
    return convertDuration(duration, {
        milliseconds: true,
    }).milliseconds;
}

const planLimitReaders: Readonly<
    Record<
        UsageProvider,
        (cwd: string) => Promise<
            Readonly<{
                planName: string | undefined;
                windows: PlanLimitWindow[];
                /** What the plan billed beyond its limits this billing period, when it says. */
                overageSpentUsd?: number | undefined;
            }>
        >
    >
> = {
    [UsageProvider.Claude]: readClaudePlanLimits,
    [UsageProvider.Codex]: readCodexPlanLimits,
};

/** The auth method key of `provider`'s own login's plan. */
function toLoginPlanKey(provider: UsageProvider) {
    return toLoginAuthMethodKey({
        provider,
        authMethod: UsageAuthMethod.Plan,
    });
}

export default definePluginServer({
    api: usageApi,
    async start({emit, dataDir}) {
        const prismaClient = await openUsageDatabase(dataDir);
        const store = createUsageStore(prismaClient);
        await store.deleteOldPlanLimits();
        await store.ensureStartingAuthMethods();
        const latestPlanLimits = await store.readLatestPlanLimits();

        const state: {
            prices: ModelPriceHistory;
            /**
             * Each plan's latest plan limits, by auth method key: each provider login's, which this
             * plugin reads, and each Agent Storm plan token's, which the Build plugin reads. Starts
             * with the readings saved before a restart.
             */
            planLimits: Record<string, PlanLimits>;
            /** Each provider login's reading in progress. */
            planReads: PartialWithUndefined<Record<UsageProvider, Promise<void>>>;
            /** Each provider login's reading waiting out the gap between readings. */
            planReadTimers: PartialWithUndefined<
                Record<UsageProvider, ReturnType<typeof setTimeout>>
            >;
            usageEventTimer: ReturnType<typeof setTimeout> | undefined;
            isStopped: boolean;
        } = {
            prices: {},
            planLimits: {
                ...arrayToObject(
                    getEnumValues(UsageProvider),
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
            planReads: {},
            planReadTimers: {},
            usageEventTimer: undefined,
            isStopped: false,
        };

        function emitPlanLimits() {
            if (!state.isStopped) {
                emit('planLimitsChanged', listPlanLimits());
            }
        }

        function listPlanLimits() {
            return {
                planLimits: getObjectTypedValues(state.planLimits),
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

        async function readPlanLimitsNow(provider: UsageProvider) {
            const checkedAt = Date.now();
            const authMethodKey = toLoginPlanKey(provider);
            try {
                const {planName, windows, overageSpentUsd} = await wrapPromiseInTimeout(
                    {
                        seconds: 60,
                    },
                    planLimitReaders[provider](dataDir),
                );
                await store.recordPlanLimits({
                    provider,
                    authMethodKey,
                    windows,
                    recordedAt: checkedAt,
                });
                if (
                    overageSpentUsd != undefined &&
                    (await store.recordOverageSpend({
                        provider,
                        spentUsd: overageSpentUsd,
                        recordedAt: checkedAt,
                    }))
                ) {
                    announceUsage();
                }
                state.planLimits[authMethodKey] = {
                    provider,
                    authMethodKey,
                    planName,
                    windows,
                    problem: undefined,
                    checkedAt,
                };
            } catch (error) {
                state.planLimits[authMethodKey] = {
                    provider,
                    authMethodKey,
                    planName: undefined,
                    windows: [],
                    ...state.planLimits[authMethodKey],
                    problem: extractErrorMessage(error),
                    checkedAt,
                };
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
            if (state.planReadTimers[provider] || state.isStopped) {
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
            await Promise.all(getEnumValues(UsageProvider).map(readPlanLimits));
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
            readPlanLimits() {
                return listPlanLimits();
            },
            async refreshPlanLimits() {
                await readAllPlanLimits();
                return listPlanLimits();
            },
            async readPlanLimitHistory({since}) {
                return {
                    points: await store.readPlanLimitHistory(since),
                };
            },
            async readUsage({sinceDay}) {
                return await store.readUsage(sinceDay, state.prices);
            },
            async setHiddenAuthMethods({authMethodKeys}) {
                await store.setHiddenAuthMethods(authMethodKeys);
                announceAuthMethods();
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
                async syncSavedAuthMethods(authMethods) {
                    await store.syncSavedAuthMethods(authMethods);
                    const loginKeys = getEnumValues(UsageProvider).map(toLoginPlanKey);
                    state.planLimits = arrayToObject(
                        getObjectTypedValues(state.planLimits).filter(({authMethodKey}) => {
                            return (
                                loginKeys.includes(authMethodKey) ||
                                authMethods.some(({id}) => id === authMethodKey)
                            );
                        }),
                        (planLimits) => {
                            return {
                                key: planLimits.authMethodKey,
                                value: planLimits,
                            };
                        },
                        {
                            useRequired: true,
                        },
                    );
                    announceAuthMethods();
                    emitPlanLimits();
                },
                async recordSavedPlanLimits({savedAuthMethodId, planLimits}) {
                    if (!planLimits.problem) {
                        await store.recordPlanLimits({
                            provider: planLimits.provider,
                            authMethodKey: savedAuthMethodId,
                            windows: planLimits.windows,
                            recordedAt: planLimits.checkedAt,
                        });
                    }
                    state.planLimits[savedAuthMethodId] = {
                        ...planLimits,
                        authMethodKey: savedAuthMethodId,
                    };
                    emitPlanLimits();
                },
                async readThreadsCost(params) {
                    return await store.readThreadsCost(params);
                },
            } satisfies UsageServerExports,
            async stop() {
                state.isStopped = true;
                intervals.forEach((interval) => clearInterval(interval));
                clearTimeout(state.usageEventTimer);
                getEnumValues(UsageProvider).forEach((provider) => {
                    clearTimeout(state.planReadTimers[provider]);
                });
                await prismaClient.$disconnect();
            },
        };
    },
});
