import {ThreadOrigin} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    awaitedForEach,
    createCuid2,
    getObjectTypedEntries,
    getObjectTypedValues,
    getOrSetFromMap,
    groupArrayBy,
    mapObjectValues,
    omitObjectKeys,
    pickObjectKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {getNowInUtcTimezone, toUtcIsoString} from 'date-vir';
import {
    assertValidShape,
    defineShape,
    enumShape,
    intersectShape,
    nullableShape,
    pickShape,
} from 'object-shape-tester';
import {
    type AuthMethodInfo,
    type DailyUsage,
    formatLoginLabel,
    isLoginAuthMethodKey,
    loginAuthMethodKeyPrefix,
    type ModelUsage,
    type PlanLimitPoint,
    planLimitPointShape,
    type PlanLimitWindow,
    planLimitWindowShape,
    toLocalDay,
    UsageAuthMethod,
    type UsageGroup,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
    type UsageTotals,
} from '../usage-api.js';
import {type UsageRecordInput, type UsageServerExports} from '../usage-exports.js';
import {Prisma, type PrismaClient} from './generated/client.js';
import {
    estimateCost,
    findModelPriceChange,
    findPriceChanges,
    listPricePeriods,
    type ModelPriceHistory,
    type ModelPrices,
} from './model-prices.js';

const latestPlanLimitRowsShape = defineShape([
    intersectShape(
        planLimitPointShape,
        pickShape(planLimitWindowShape, {
            resetsAt: true,
        }),
    ),
]);

const threadCostRowsShape = defineShape([
    {
        requestIndex: 0n,
        costUsd: 0,
        unpricedCount: 0n,
    },
]);

const unpricedUsageGroupsShape = defineShape([
    {
        model: '',
        speed: enumShape(UsageSpeed),
        authMethodKey: '',
        customProviderBaseUrl: nullableShape(''),
    },
]);

const savedAuthMethodMetadataRowsShape = defineShape([
    {
        key: '',
        name: nullableShape(''),
        customProviderName: nullableShape(''),
        customProviderBaseUrl: nullableShape(''),
    },
]);

type ThreadCostRequest = Parameters<UsageServerExports['readThreadsCost']>[0];

/** Keeps the compound query below SQLite's SELECT and bind limits. */
const maxThreadCostBatchSize = 100;

type SummedRow = Readonly<{
    isPlanCovered: boolean;
    _sum: Readonly<{
        inputTokens: number | null;
        outputTokens: number | null;
        cacheReadTokens: number | null;
        cacheWriteTokens: number | null;
        costUsd: number | null;
    }>;
    _count: Readonly<{
        _all: number;
        costUsd: number;
    }>;
}>;

const summedFields = {
    _sum: {
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
        costUsd: true,
    },
    _count: {
        _all: true,
        costUsd: true,
    },
} as const;

const usageGroupFields = [
    'origin',
    'provider',
    'repoPath',
    'folder',
    'threadId',
    'prUrl',
] as const;

function addRowToTotals(totals: Readonly<UsageTotals> | undefined, row: SummedRow): UsageTotals {
    return {
        inputTokens: (totals?.inputTokens || 0) + (row._sum.inputTokens || 0),
        outputTokens: (totals?.outputTokens || 0) + (row._sum.outputTokens || 0),
        cacheReadTokens: (totals?.cacheReadTokens || 0) + (row._sum.cacheReadTokens || 0),
        cacheWriteTokens: (totals?.cacheWriteTokens || 0) + (row._sum.cacheWriteTokens || 0),
        costUsd: (totals?.costUsd || 0) + (row._sum.costUsd || 0),
        realCostUsd: (totals?.realCostUsd || 0) + (row.isPlanCovered ? 0 : row._sum.costUsd || 0),
        hasUnpricedTokens: !!totals?.hasUnpricedTokens || row._count._all > row._count.costUsd,
    };
}

/** Highest real cost first, then highest cost. */
function compareByCost(
    {totals: first}: Readonly<{totals: UsageTotals}>,
    {totals: second}: Readonly<{totals: UsageTotals}>,
) {
    return second.realCostUsd - first.realCostUsd || second.costUsd - first.costUsd;
}

/** The `AuthMethodInfo` key standing for a provider's own login. */
export function toLoginAuthMethodKey({
    provider,
    authMethod,
}: Readonly<{provider: UsageProvider; authMethod: UsageAuthMethod}>) {
    return `${loginAuthMethodKeyPrefix}${provider}:${authMethod}`;
}

type KnownAuthMethodEntry = Readonly<
    SelectFrom<AuthMethodInfo, {key: true; provider: true; authMethod: true}> & {
        /** Unset for a provider's own login. */
        name: string | undefined;
    }
>;

function toCustomProviderBaseUrls(
    rows: ReadonlyArray<
        Readonly<{
            key: string;
            customProviderBaseUrl: string | null;
        }>
    >,
) {
    return new Map(
        rows.map(({key, customProviderBaseUrl}) => {
            return [
                key,
                customProviderBaseUrl || undefined,
            ];
        }),
    );
}

/** Reads and writes the usage database. */
export function createUsageStore(prismaClient: PrismaClient) {
    const threadCostBatch: {
        pending:
            | Readonly<{
                  requests: ThreadCostRequest[];
                  reading: Promise<typeof threadCostRowsShape.runtimeType>;
              }>
            | undefined;
    } = {
        pending: undefined,
    };

    /** Groups reads waiting to start, without sharing the results of a query already running. */
    function startThreadCostBatch() {
        const requests: ThreadCostRequest[] = [];
        const reading = Promise.resolve().then(async () => {
            if (threadCostBatch.pending?.requests === requests) {
                threadCostBatch.pending = undefined;
            }
            const queries = requests.map(({threadIds, since}, index) => {
                const selectedThreadIds = check.isLengthExactly(threadIds, 1)
                    ? Prisma.sql`${threadIds[0]}`
                    : Prisma.sql`SELECT "value" FROM json_each(${JSON.stringify(threadIds)})`;
                return Prisma.sql`
                    SELECT
                        CAST(${index} AS INTEGER) AS "requestIndex",
                        COALESCE(SUM("costUsd"), 0.0) AS "costUsd",
                        COUNT(*) - COUNT("costUsd") AS "unpricedCount"
                    FROM "UsageRecord"
                    WHERE "threadId" IN (${selectedThreadIds})
                        AND "occurredAt" >= ${since}
                `;
            });
            const rows = await prismaClient.$queryRaw`
                ${Prisma.join(queries, ' UNION ALL ')}
                ORDER BY "requestIndex"
            `;
            assertValidShape(rows, threadCostRowsShape);
            return rows;
        });
        return {
            requests,
            reading,
        };
    }

    async function readModelPriceHistory(): Promise<ModelPriceHistory> {
        const changes = await prismaClient.modelPriceChange.findMany({
            orderBy: {
                effectiveAt: 'asc',
            },
            select: {
                model: true,
                effectiveAt: true,
                input: true,
                output: true,
                cacheRead: true,
                cacheWrite: true,
            },
        });
        return mapObjectValues(
            groupArrayBy(changes, (change) => change.model),
            (model, modelChanges) => {
                return modelChanges.map(({effectiveAt, input, output, cacheRead, cacheWrite}) => {
                    return {
                        effectiveAt,
                        price: {
                            input,
                            output,
                            cacheRead,
                            cacheWrite,
                        },
                    };
                });
            },
        );
    }

    /** The keys known to have a `KnownAuthMethod` row. Mutated in place. */
    const knownAuthMethodKeys = new Set<string>();

    /** Adds a row for each entry without one. Returns whether any was added. */
    async function ensureKnownAuthMethods(entries: ReadonlyArray<KnownAuthMethodEntry>) {
        const newEntries = getObjectTypedValues(
            groupArrayBy(
                entries.filter((entry) => !knownAuthMethodKeys.has(entry.key)),
                (entry) => entry.key,
            ),
        ).flatMap((sameKey) => sameKey.slice(0, 1));
        await prismaClient.$transaction(
            newEntries.map((entry) => {
                return prismaClient.knownAuthMethod.upsert({
                    where: {
                        key: entry.key,
                    },
                    create: {
                        key: entry.key,
                        name: entry.name || null,
                        provider: entry.provider,
                        authMethod: entry.authMethod,
                    },
                    update: {},
                    select: {
                        id: true,
                    },
                });
            }),
        );
        newEntries.forEach((entry) => knownAuthMethodKeys.add(entry.key));
        return newEntries.length > 0;
    }

    function readAuthMethodRows({
        knownAuthMethod,
    }: Readonly<SelectFrom<Prisma.TransactionClient, {knownAuthMethod: true}>> = prismaClient) {
        return knownAuthMethod.findMany({
            orderBy: {
                createdAt: 'asc',
            },
            select: {
                key: true,
                name: true,
                provider: true,
                authMethod: true,
                customProviderName: true,
                customProviderBaseUrl: true,
                isHidden: true,
            },
        });
    }

    function toAuthMethodInfo(
        row: Readonly<Awaited<ReturnType<typeof readAuthMethodRows>>[number]>,
    ) {
        const provider = assertWrap.isEnumValue(row.provider, UsageProvider);
        const authMethod = assertWrap.isEnumValue(row.authMethod, UsageAuthMethod);
        return {
            key: row.key,
            label:
                row.name ||
                formatLoginLabel({
                    providerName: usageProviderLabels[provider],
                    authMethod,
                }),
            provider,
            authMethod,
            customProviderName: row.customProviderName || undefined,
            isHidden: row.isHidden,
        } satisfies AuthMethodInfo;
    }

    /** Each custom provider auth method's base URL, by its key. */
    async function readCustomProviderBaseUrls(authMethodKey?: string | undefined) {
        const rows = await prismaClient.knownAuthMethod.findMany({
            where: {
                ...(authMethodKey != undefined && {
                    key: authMethodKey,
                }),
                customProviderBaseUrl: {
                    not: null,
                },
            },
            select: {
                key: true,
                customProviderBaseUrl: true,
            },
        });
        return toCustomProviderBaseUrls(rows);
    }

    return {
        /**
         * Adds a row for each auth method that spent tokens, and for the plan of each provider
         * login in `loginReadProviders`, which always has plan limits to show.
         */
        async ensureStartingAuthMethods(loginReadProviders: ReadonlyArray<UsageProvider>) {
            const recorded = await prismaClient.usageRecord.groupBy({
                by: [
                    'authMethodKey',
                    'provider',
                    'authMethod',
                ],
            });
            await ensureKnownAuthMethods([
                ...recorded.map((row) => {
                    return {
                        key: row.authMethodKey,
                        name: isLoginAuthMethodKey(row.authMethodKey) ? undefined : '',
                        provider: assertWrap.isEnumValue(row.provider, UsageProvider),
                        authMethod: assertWrap.isEnumValue(row.authMethod, UsageAuthMethod),
                    };
                }),
                ...loginReadProviders.map((provider) => {
                    return {
                        key: toLoginAuthMethodKey({
                            provider,
                            authMethod: UsageAuthMethod.Plan,
                        }),
                        name: undefined,
                        provider,
                        authMethod: UsageAuthMethod.Plan,
                    };
                }),
            ]);
        },
        async readAuthMethods() {
            return (await readAuthMethodRows()).map(toAuthMethodInfo);
        },
        /**
         * Returns whether a custom provider's base URL changed, which can price records saved
         * without one.
         */
        async syncSavedAuthMethods(
            authMethods: Parameters<UsageServerExports['syncSavedAuthMethods']>[0],
        ) {
            if (!authMethods.length) {
                return false;
            }
            const didBaseUrlChange = await prismaClient.$transaction(async (transaction) => {
                const lastById = new Map(
                    authMethods.map((authMethod) => {
                        return [
                            authMethod.id,
                            authMethod,
                        ];
                    }),
                );
                const rows = await transaction.$queryRaw`
                    SELECT "key", "name", "customProviderName", "customProviderBaseUrl"
                    FROM "KnownAuthMethod"
                    WHERE "key" IN (
                        SELECT "value" FROM json_each(${JSON.stringify(Array.from(lastById.keys()))})
                    )
                `;
                assertValidShape(rows, savedAuthMethodMetadataRowsShape);
                const rowsByKey = new Map(
                    rows.map((row) => {
                        return [
                            row.key,
                            row,
                        ];
                    }),
                );
                function isBaseUrlChanged({
                    id,
                    customProviderBaseUrl,
                }: Readonly<{
                    id: string;
                    customProviderBaseUrl?: string | undefined;
                }>) {
                    return (
                        (rowsByKey.get(id)?.customProviderBaseUrl || undefined) !==
                        (customProviderBaseUrl || undefined)
                    );
                }
                const changed = [...lastById.values()].filter((authMethod) => {
                    const row = rowsByKey.get(authMethod.id);
                    return (
                        row?.name !== authMethod.name ||
                        (row.customProviderName || undefined) !==
                            (authMethod.customProviderName || undefined) ||
                        isBaseUrlChanged(authMethod)
                    );
                });
                await awaitedForEach(
                    changed,
                    async ({
                        id,
                        name,
                        provider,
                        authMethod,
                        customProviderName,
                        customProviderBaseUrl,
                    }) => {
                        await transaction.knownAuthMethod.upsert({
                            where: {
                                key: id,
                            },
                            create: {
                                key: id,
                                name,
                                provider,
                                authMethod,
                                customProviderName: customProviderName || null,
                                customProviderBaseUrl: customProviderBaseUrl || null,
                            },
                            update: {
                                name,
                                customProviderName: customProviderName || null,
                                customProviderBaseUrl: customProviderBaseUrl || null,
                            },
                            select: {
                                id: true,
                            },
                        });
                    },
                );
                return changed.some(isBaseUrlChanged);
            });
            authMethods.forEach(({id}) => knownAuthMethodKeys.add(id));
            return didBaseUrlChange;
        },
        async setHiddenAuthMethods(authMethodKeys: ReadonlyArray<string>) {
            const keys = [
                ...authMethodKeys,
            ];
            const changes = await prismaClient.$transaction([
                prismaClient.knownAuthMethod.updateMany({
                    where: {
                        isHidden: false,
                        key: {
                            in: keys,
                        },
                    },
                    data: {
                        isHidden: true,
                    },
                }),
                prismaClient.knownAuthMethod.updateMany({
                    where: {
                        isHidden: true,
                        key: {
                            notIn: keys,
                        },
                    },
                    data: {
                        isHidden: false,
                    },
                }),
            ]);
            return changes.some(({count}) => count > 0);
        },
        /** Returns whether a record spent tokens through an auth method not seen before. */
        async recordUsages(
            records: ReadonlyArray<UsageRecordInput>,
            history: Readonly<ModelPriceHistory>,
        ) {
            const keyedRecords = records.map((record) => {
                return {
                    record,
                    authMethodKey: record.savedAuthMethodId || toLoginAuthMethodKey(record),
                };
            });
            const hasNewAuthMethod = await ensureKnownAuthMethods(
                keyedRecords.map(({record, authMethodKey}) => {
                    return {
                        key: authMethodKey,
                        /** Named once Agent Storm syncs its auth methods. */
                        name: record.savedAuthMethodId ? '' : undefined,
                        provider: record.provider,
                        authMethod: record.authMethod,
                    };
                }),
            );
            const customProviderBaseUrls = await readCustomProviderBaseUrls(
                check.isLengthExactly(keyedRecords, 1) ? keyedRecords[0].authMethodKey : undefined,
            );
            await prismaClient.$transaction(
                keyedRecords.map(({record, authMethodKey}) => {
                    const occurredAt = record.occurredAt ?? Date.now();
                    const price = findModelPriceChange({
                        history,
                        model: record.model,
                        customProviderBaseUrl: customProviderBaseUrls.get(authMethodKey),
                        occurredAt,
                    })?.price;
                    const estimatedCost =
                        record.costUsd == undefined && price
                            ? estimateCost({
                                  ...record,
                                  occurredAt,
                                  price,
                              })
                            : undefined;
                    const data = {
                        occurredAt,
                        day: toLocalDay(occurredAt),
                        origin: record.origin,
                        provider: record.provider,
                        model: record.model,
                        speed: record.speed,
                        inputTokens: record.inputTokens,
                        outputTokens: record.outputTokens,
                        cacheReadTokens: record.cacheReadTokens,
                        cacheWriteTokens: record.cacheWriteTokens,
                        reasoningTokens: record.reasoningTokens ?? 0,
                        costUsd: record.costUsd ?? estimatedCost ?? null,
                        isCostEstimated: estimatedCost != undefined,
                        authMethod: record.authMethod,
                        authMethodKey,
                        repoPath: record.repoPath,
                        folder: record.folder,
                        threadId: record.threadId || null,
                        prUrl: record.prUrl || null,
                        label: record.label || null,
                    };
                    return prismaClient.usageRecord.upsert({
                        where: {
                            dedupeKey: record.dedupeKey,
                        },
                        create: {
                            ...data,
                            dedupeKey: record.dedupeKey,
                            /** Not in `update`, so a re-recorded record keeps an overage conversion. */
                            isPlanCovered: !!record.isPlanCovered,
                        },
                        update: data,
                        select: {
                            id: true,
                        },
                    });
                }),
            );
            return hasNewAuthMethod;
        },
        async fillThreadOrigins(
            readThreads: () => Promise<ReadonlyArray<Readonly<{id: string; origin: ThreadOrigin}>>>,
        ) {
            const hasFillableRecord = await prismaClient.usageRecord.findFirst({
                where: {
                    origin: null,
                    threadId: {
                        not: null,
                    },
                },
                select: {
                    id: true,
                },
            });
            if (!hasFillableRecord) {
                return;
            }
            const threads = await readThreads();
            /**
             * One update per origin: a single update that looks up each row's thread scans the
             * whole thread list again for every row.
             */
            await awaitedForEach(
                getObjectTypedEntries(groupArrayBy(threads, ({origin}) => origin)),
                async ([
                    origin,
                    originThreads,
                ]) => {
                    await prismaClient.usageRecord.updateMany({
                        where: {
                            origin: null,
                            threadId: {
                                in: originThreads.map(({id}) => id),
                            },
                        },
                        data: {
                            origin,
                        },
                    });
                },
            );
        },
        async readThreadsCost(request: ThreadCostRequest) {
            if (!request.threadIds.length) {
                return {
                    costUsd: 0,
                    hasUnpricedTokens: false,
                };
            }
            const batch = (threadCostBatch.pending ||= startThreadCostBatch());
            const index = batch.requests.push(request) - 1;
            if (batch.requests.length === maxThreadCostBatchSize) {
                threadCostBatch.pending = undefined;
            }
            const totals = assertWrap.isDefined((await batch.reading)[index]);
            return {
                costUsd: totals.costUsd,
                hasUnpricedTokens: totals.unpricedCount > 0n,
            };
        },
        async findLastAuthMethodKey(threadId: string) {
            const record = await prismaClient.usageRecord.findFirst({
                where: {
                    threadId,
                },
                orderBy: {
                    occurredAt: 'desc',
                },
                select: {
                    authMethodKey: true,
                },
            });
            return record?.authMethodKey;
        },
        readModelPriceHistory,
        /**
         * Saves each price in `prices` that changed since the last check and returns every model's
         * price history.
         */
        async recordModelPrices({
            prices,
            checkedAt,
        }: Readonly<{
            prices: ModelPrices;
            /** Epoch milliseconds. */
            checkedAt: number;
        }>) {
            const history = await readModelPriceHistory();
            const changes = findPriceChanges({
                history,
                prices,
                checkedAt,
            });
            if (!changes.length) {
                return history;
            }
            await prismaClient.modelPriceChange.createMany({
                data: changes.map((change) => {
                    return {
                        model: change.model,
                        effectiveAt: change.effectiveAt,
                        ...change.price,
                    };
                }),
            });
            return await readModelPriceHistory();
        },
        /**
         * Saves a reading of what `provider`'s own login's plan billed beyond its limits this
         * billing period. The usage since the last reading that the plan was thought to cover
         * becomes real cost, newest first, until it adds up to what the plan billed in between
         * beyond the usage since then already counted as real cost. Returns whether any did.
         */
        async recordOverageSpend({
            provider,
            authMethodKey,
            spentUsd,
            recordedAt,
        }: Readonly<{
            provider: UsageProvider;
            authMethodKey: string;
            spentUsd: number;
            /** Epoch milliseconds. */
            recordedAt: number;
        }>) {
            return await prismaClient.$transaction(async (transaction) => {
                const lastReading = await transaction.planOverageSpend.findUnique({
                    where: {
                        authMethodKey,
                    },
                    select: {
                        spentUsd: true,
                        recordedAt: true,
                    },
                });
                await transaction.planOverageSpend.upsert({
                    where: {
                        authMethodKey,
                    },
                    create: {
                        provider,
                        authMethodKey,
                        spentUsd,
                        recordedAt,
                    },
                    update: {
                        spentUsd,
                        recordedAt,
                    },
                    select: {
                        id: true,
                    },
                });
                if (!lastReading) {
                    return false;
                }
                /** Spending falls back when a new billing period starts it again from zero. */
                const newSpentUsd =
                    spentUsd >= lastReading.spentUsd ? spentUsd - lastReading.spentUsd : spentUsd;
                const since = {
                    authMethodKey,
                    occurredAt: {
                        gt: lastReading.recordedAt,
                        lte: recordedAt,
                    },
                };
                const uncovered = await transaction.usageRecord.aggregate({
                    where: {
                        ...since,
                        isPlanCovered: false,
                    },
                    _sum: {
                        costUsd: true,
                    },
                });
                const unattributedUsd = newSpentUsd - (uncovered._sum.costUsd ?? 0);
                if (unattributedUsd <= 0) {
                    return false;
                }
                const coveredRecords = await transaction.usageRecord.findMany({
                    where: {
                        ...since,
                        isPlanCovered: true,
                    },
                    orderBy: {
                        occurredAt: 'desc',
                    },
                    select: {
                        id: true,
                        costUsd: true,
                    },
                });
                const overage = coveredRecords.reduce(
                    (picked, {costUsd}) => {
                        return picked.costUsd >= unattributedUsd
                            ? picked
                            : {
                                  costUsd: picked.costUsd + (costUsd ?? 0),
                                  count: picked.count + 1,
                              };
                    },
                    {
                        costUsd: 0,
                        count: 0,
                    },
                );
                await transaction.usageRecord.updateMany({
                    where: {
                        id: {
                            in: coveredRecords.slice(0, overage.count).map(({id}) => id),
                        },
                    },
                    data: {
                        isPlanCovered: false,
                    },
                });
                return overage.count > 0;
            });
        },
        /** Prices the records saved before a price for their model was known. */
        async estimateMissingCosts(history: Readonly<ModelPriceHistory>) {
            const groups = await prismaClient.$queryRaw`
                SELECT
                    "unpriced"."model",
                    "unpriced"."speed",
                    "unpriced"."authMethodKey",
                    "method"."customProviderBaseUrl"
                FROM (
                    SELECT DISTINCT "model", "speed", "authMethodKey"
                    FROM "UsageRecord"
                    WHERE "costUsd" IS NULL
                ) AS "unpriced"
                LEFT JOIN "KnownAuthMethod" AS "method"
                    ON "method"."key" = "unpriced"."authMethodKey"
            `;
            assertValidShape(groups, unpricedUsageGroupsShape);
            await awaitedForEach(groups, async ({authMethodKey, ...modelGroup}) => {
                await awaitedForEach(
                    listPricePeriods({
                        ...modelGroup,
                        history,
                        customProviderBaseUrl: modelGroup.customProviderBaseUrl || undefined,
                    }),
                    async ({startsAt, endsAt, price, speedMultiplier}) => {
                        /** Prisma can't set a column from an expression over other columns. */
                        await prismaClient.$executeRaw`
                            UPDATE "UsageRecord"
                            SET
                                "costUsd" = ${speedMultiplier} * (
                                    "inputTokens" * ${price.input}
                                    + "outputTokens" * ${price.output}
                                    + "cacheReadTokens" * ${price.cacheRead}
                                    + "cacheWriteTokens" * ${price.cacheWrite}
                                ),
                                "isCostEstimated" = true
                            WHERE "costUsd" IS NULL
                                AND "model" = ${modelGroup.model} AND "speed" = ${modelGroup.speed}
                                AND "authMethodKey" = ${authMethodKey}
                                AND "occurredAt" >= ${startsAt} AND "occurredAt" < ${endsAt}
                        `;
                    },
                );
            });
        },
        async recordPlanLimits({
            provider,
            authMethodKey,
            windows,
            recordedAt,
        }: Readonly<{
            provider: UsageProvider;
            authMethodKey: string;
            windows: ReadonlyArray<Readonly<PlanLimitWindow>>;
            /** Epoch milliseconds. */
            recordedAt: number;
        }>) {
            await prismaClient.planLimitSnapshot.createMany({
                data: windows.map((window) => {
                    return {
                        recordedAt,
                        provider,
                        authMethodKey,
                        windowId: window.windowId,
                        label: window.label,
                        usedPercent: window.usedPercent,
                        resetsAt: window.resetsAt ?? null,
                    };
                }),
            });
        },
        /** Keeps the reset count from the plan's latest reading. */
        async recordResetCredits({
            provider,
            authMethodKey,
            availableCount,
            recordedAt,
        }: Readonly<{
            provider: UsageProvider;
            authMethodKey: string;
            availableCount: number;
            /** Epoch milliseconds. */
            recordedAt: number;
        }>) {
            /**
             * A Prisma upsert can't make its update conditional, and a reading older than the
             * stored one must not overwrite it.
             */
            await prismaClient.$executeRaw`
                INSERT INTO "PlanResetCredits" (
                    "id", "authMethodKey", "provider", "availableCount", "recordedAt", "updatedAt"
                ) VALUES (
                    ${createCuid2()}, ${authMethodKey}, ${provider}, ${availableCount}, ${recordedAt},
                    ${toUtcIsoString(getNowInUtcTimezone())}
                )
                ON CONFLICT ("authMethodKey") DO UPDATE SET
                    "provider" = excluded."provider",
                    "availableCount" = excluded."availableCount",
                    "recordedAt" = excluded."recordedAt",
                    "updatedAt" = excluded."updatedAt"
                WHERE excluded."recordedAt" >= "PlanResetCredits"."recordedAt"
            `;
        },
        /** Each auth method's saved count of free resets of its plan's limits, by auth method key. */
        async readResetCredits() {
            const rows = await prismaClient.planResetCredits.findMany({
                select: {
                    authMethodKey: true,
                    availableCount: true,
                },
            });
            return arrayToObject(rows, (row) => {
                return {
                    key: row.authMethodKey,
                    value: row.availableCount,
                };
            });
        },
        /** Every plan's readings since `since`, or only `authMethodKey`'s plan's when it's set. */
        async readPlanLimitHistory(since: number, authMethodKey?: string | undefined) {
            const rows = await prismaClient.planLimitSnapshot.findMany({
                where: {
                    ...(authMethodKey == undefined
                        ? {}
                        : {
                              authMethodKey,
                          }),
                    recordedAt: {
                        gte: since,
                    },
                },
                orderBy: {
                    recordedAt: 'asc',
                },
                select: {
                    authMethodKey: true,
                    windowId: true,
                    label: true,
                    usedPercent: true,
                    recordedAt: true,
                    provider: true,
                },
            });
            if (
                rows.every((row): row is typeof row & {provider: UsageProvider} => {
                    return check.isEnumValue(row.provider, UsageProvider);
                })
            ) {
                return rows satisfies PlanLimitPoint[];
            }
            throw new Error('Stored plan-limit history contains an unknown usage provider.');
        },
        /** Each auth method's latest plan-limit reading, by auth method key. */
        async readLatestPlanLimits() {
            /** Walk the composite index backward so each step skips a login's older readings. */
            const rows = await prismaClient.$queryRaw`
                WITH RECURSIVE "latest"("authMethodKey", "recordedAt") AS (
                    SELECT "authMethodKey", "recordedAt"
                    FROM (
                        SELECT "authMethodKey", "recordedAt"
                        FROM "PlanLimitSnapshot"
                        ORDER BY "authMethodKey" DESC, "recordedAt" DESC
                        LIMIT 1
                    )
                    UNION ALL
                    SELECT "nextSnapshot"."authMethodKey", "nextSnapshot"."recordedAt"
                    FROM "latest"
                    JOIN "PlanLimitSnapshot" AS "nextSnapshot" ON "nextSnapshot"."rowid" = (
                        SELECT "rowid"
                        FROM "PlanLimitSnapshot"
                        WHERE "authMethodKey" < "latest"."authMethodKey"
                        ORDER BY "authMethodKey" DESC, "recordedAt" DESC
                        LIMIT 1
                    )
                )
                SELECT
                    "snapshot"."provider", "snapshot"."authMethodKey", "snapshot"."windowId",
                    "snapshot"."label", "snapshot"."usedPercent", "snapshot"."resetsAt",
                    "snapshot"."recordedAt"
                FROM "latest"
                JOIN "PlanLimitSnapshot" AS "snapshot" USING ("authMethodKey", "recordedAt")
                ORDER BY "latest"."authMethodKey", "snapshot"."rowid"
            `;
            assertValidShape(rows, latestPlanLimitRowsShape);
            return mapObjectValues(
                groupArrayBy(rows, (row) => row.authMethodKey),
                (authMethodKey, keyRows) => {
                    const firstRow = assertWrap.isDefined(keyRows[0]);
                    return {
                        provider: firstRow.provider,
                        recordedAt: firstRow.recordedAt,
                        windows: keyRows.map((row): PlanLimitWindow => {
                            return {
                                windowId: row.windowId,
                                label: row.label,
                                usedPercent: row.usedPercent,
                                resetsAt: row.resetsAt ?? undefined,
                            };
                        }),
                    };
                },
            );
        },
        async readUsage(sinceDay: string, history: Readonly<ModelPriceHistory>) {
            const {authMethodRows, rows} = await prismaClient.$transaction(async (transaction) => {
                const authMethodRows = await readAuthMethodRows(transaction);
                /**
                 * One query for every breakdown, grouped by all of their columns, which the
                 * covering index answers without reading any rows. Three narrower queries would
                 * each read every row in range.
                 */
                const rows = await transaction.usageRecord.groupBy({
                    by: [
                        'day',
                        'origin',
                        'provider',
                        'model',
                        'speed',
                        'authMethodKey',
                        'repoPath',
                        'folder',
                        'threadId',
                        'prUrl',
                        'isPlanCovered',
                    ],
                    where: {
                        day: {
                            gte: sinceDay,
                        },
                        authMethodKey: {
                            notIn: authMethodRows
                                .filter((authMethod) => authMethod.isHidden)
                                .map((authMethod) => authMethod.key),
                        },
                    },
                    _max: {
                        label: true,
                    },
                    ...summedFields,
                });
                return {
                    authMethodRows,
                    rows,
                };
            });
            const authMethods = authMethodRows.map(toAuthMethodInfo);
            const customProviderBaseUrls = toCustomProviderBaseUrls(authMethodRows);
            const groups = new Map<
                string,
                {
                    key: Pick<(typeof rows)[number], (typeof usageGroupFields)[number]>;
                    totals: UsageTotals;
                    fastTotals: UsageTotals | undefined;
                    latestLabel: {day: string; text: string} | undefined;
                }
            >();
            const modelTotals = new Map<
                string,
                SelectFrom<
                    (typeof rows)[number],
                    {
                        provider: true;
                        model: true;
                    }
                > & {
                    totals: UsageTotals;
                    customProviderBaseUrl: string | undefined;
                }
            >();
            const dailyTotals = new Map<
                string,
                {
                    key: SelectFrom<
                        (typeof rows)[number],
                        {
                            day: true;
                            provider: true;
                            speed: true;
                            authMethodKey: true;
                        }
                    >;
                    totals: UsageTotals;
                }
            >();
            rows.forEach((row) => {
                const groupId = JSON.stringify(usageGroupFields.map((field) => row[field]));
                const group = groups.get(groupId);
                const latestLabel = group?.latestLabel;
                groups.set(groupId, {
                    key: group?.key || pickObjectKeys(row, usageGroupFields),
                    totals: addRowToTotals(group?.totals, row),
                    fastTotals:
                        row.speed === UsageSpeed.Standard
                            ? group?.fastTotals
                            : addRowToTotals(group?.fastTotals, row),
                    /** A thread's name can change, so prefer its latest day with a label. */
                    latestLabel:
                        row._max.label != undefined && (!latestLabel || row.day >= latestLabel.day)
                            ? {
                                  day: row.day,
                                  text: row._max.label,
                              }
                            : latestLabel,
                });

                const modelId = `${row.provider}/${row.model}`;
                const model = modelTotals.get(modelId);
                modelTotals.set(modelId, {
                    provider: row.provider,
                    model: row.model,
                    totals: addRowToTotals(model?.totals, row),
                    /** A model run through several custom providers shows one host's price. */
                    customProviderBaseUrl:
                        customProviderBaseUrls.get(row.authMethodKey) ||
                        model?.customProviderBaseUrl,
                });

                /** Only the saved auth key can contain a NUL, so it goes last. */
                const dailyId = `${row.day}\0${row.provider}\0${row.speed}\0${row.authMethodKey}`;
                const daily = dailyTotals.get(dailyId);
                dailyTotals.set(dailyId, {
                    key: daily?.key || {
                        day: row.day,
                        provider: row.provider,
                        speed: row.speed,
                        authMethodKey: row.authMethodKey,
                    },
                    totals: addRowToTotals(daily?.totals, row),
                });
            });
            const modelPriceAt = Date.now();
            const modelPriceDays = new Map<number, ReturnType<typeof toLocalDay>>();
            return {
                authMethods,
                daily: Array.from(dailyTotals.values(), ({key, totals}): DailyUsage => {
                    return {
                        day: key.day,
                        provider: assertWrap.isEnumValue(key.provider, UsageProvider),
                        speed: assertWrap.isEnumValue(key.speed, UsageSpeed),
                        authMethodKey: key.authMethodKey,
                        totals,
                    };
                }).sort((first, second) => first.day.localeCompare(second.day)),
                groups: Array.from(
                    groups.values(),
                    ({key, totals, fastTotals, latestLabel}): UsageGroup => {
                        return {
                            ...omitObjectKeys(key, [
                                'origin',
                                'provider',
                            ]),
                            origin: key.origin
                                ? assertWrap.isEnumValue(key.origin, ThreadOrigin)
                                : undefined,
                            provider: assertWrap.isEnumValue(key.provider, UsageProvider),
                            label: latestLabel?.text,
                            totals,
                            fastTotals,
                        };
                    },
                ).sort(compareByCost),
                models: Array.from(
                    modelTotals.values(),
                    ({provider, model, totals, customProviderBaseUrl}): ModelUsage => {
                        const priceChange = findModelPriceChange({
                            history,
                            model,
                            customProviderBaseUrl,
                            occurredAt: modelPriceAt,
                        });
                        return {
                            provider: assertWrap.isEnumValue(provider, UsageProvider),
                            model,
                            totals,
                            price: priceChange
                                ? {
                                      ...priceChange.price,
                                      sinceDay: priceChange.effectiveAt
                                          ? getOrSetFromMap(
                                                modelPriceDays,
                                                priceChange.effectiveAt,
                                                () => toLocalDay(priceChange.effectiveAt),
                                            )
                                          : undefined,
                                  }
                                : undefined,
                        };
                    },
                ).sort(compareByCost),
            };
        },
    };
}
