// cspell:word ultrafast

import {assert, assertWrap} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {UsageAuthMethod, UsageProvider, UsageSource, UsageSpeed} from '../usage-api.js';
import {type UsageRecordInput} from '../usage-exports.js';
import {type PrismaClient} from './generated/client.js';
import {
    estimateCost,
    findModelPriceChange,
    type ModelPriceHistory,
    speedPriceChangesAt,
} from './model-prices.js';
import {openUsageDatabase} from './usage-database.js';
import {createUsageStore} from './usage-store.js';

/** When the test model's price doubles, after the speed price change. */
const priceChangesAt = speedPriceChangesAt + 1000;

const prices: ModelPriceHistory = {
    'gpt-6.2-test': [
        {
            effectiveAt: 0,
            price: {
                input: 1,
                output: 10,
                cacheRead: 100,
                cacheWrite: 1000,
            },
        },
        {
            effectiveAt: priceChangesAt,
            price: {
                input: 2,
                output: 20,
                cacheRead: 200,
                cacheWrite: 2000,
            },
        },
    ],
};

const baseRecord = {
    source: UsageSource.Build,
    provider: UsageProvider.Codex,
    model: 'gpt-6.2-test',
    speed: UsageSpeed.Ultrafast,
    authMethod: UsageAuthMethod.ApiKey,
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    repoPath: '/repo',
    folder: '/repo',
    threadId: 'thread-1',
    occurredAt: speedPriceChangesAt,
} as const satisfies Omit<UsageRecordInput, 'dedupeKey'>;

async function withUsageStore(
    callback: (
        params: Readonly<{
            store: ReturnType<typeof createUsageStore>;
            prismaClient: PrismaClient;
        }>,
    ) => Promise<void>,
) {
    const dir = await mkdtemp(join(tmpdir(), 'usage-store-'));
    const prismaClient = await openUsageDatabase(
        dir,
        resolve(import.meta.dirname, '..', '..', 'prisma', 'migrations'),
        await bundleSqliteWorker(dir),
    );
    try {
        await callback({
            store: createUsageStore(prismaClient),
            prismaClient,
        });
    } finally {
        await prismaClient.$disconnect();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

describe('readThreadsCost', () => {
    it('adds up only the given threads since the window starts', async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'in-window',
                        costUsd: 1,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'before-window',
                        occurredAt: speedPriceChangesAt - 1,
                        costUsd: 10,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'other-given-thread',
                        threadId: 'thread-2',
                        costUsd: 100,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'thread-not-given',
                        threadId: 'thread-3',
                        costUsd: 1000,
                    },
                ],
                prices,
            );
            assert.deepEquals(
                await store.readThreadsCost({
                    threadIds: [
                        'thread-1',
                        'thread-2',
                    ],
                    since: speedPriceChangesAt,
                }),
                {
                    costUsd: 101,
                    hasUnpricedTokens: false,
                },
            );
        });
    });
    it('flags unpriced tokens only inside the window', async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'priced',
                        costUsd: 1,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'unpriced',
                        model: 'unknown-model',
                        occurredAt: speedPriceChangesAt - 1,
                    },
                ],
                prices,
            );
            assert.deepEquals(
                await Promise.all(
                    [
                        speedPriceChangesAt,
                        speedPriceChangesAt - 1,
                    ].map(async (since) => {
                        return await store.readThreadsCost({
                            threadIds: [
                                'thread-1',
                            ],
                            since,
                        });
                    }),
                ),
                [
                    {
                        costUsd: 1,
                        hasUnpricedTokens: false,
                    },
                    {
                        costUsd: 1,
                        hasUnpricedTokens: true,
                    },
                ],
            );
        });
    });
});

describe('estimateMissingCosts', () => {
    it('prices records the same as estimateCost around speed and model price changes', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const occurredTimes = [
                speedPriceChangesAt - 1,
                speedPriceChangesAt,
                priceChangesAt,
            ];
            await store.recordUsages(
                occurredTimes.map((occurredAt) => {
                    return {
                        ...baseRecord,
                        dedupeKey: `${occurredAt}`,
                        occurredAt,
                    };
                }),
                {},
            );
            await store.estimateMissingCosts(prices);
            assert.deepEquals(
                await prismaClient.usageRecord.findMany({
                    select: {
                        costUsd: true,
                        isCostEstimated: true,
                    },
                    orderBy: {
                        occurredAt: 'asc',
                    },
                }),
                occurredTimes.map((occurredAt) => {
                    return {
                        costUsd: estimateCost({
                            ...baseRecord,
                            occurredAt,
                            price: assertWrap.isDefined(
                                findModelPriceChange({
                                    history: prices,
                                    model: baseRecord.model,
                                    occurredAt,
                                })?.price,
                            ),
                        }),
                        isCostEstimated: true,
                    };
                }),
            );
        });
    });
});

describe('recordModelPrices', () => {
    it('saves only the prices that changed', async () => {
        await withUsageStore(async ({store}) => {
            const price = {
                input: 1,
                output: 10,
                cacheRead: 100,
                cacheWrite: 1000,
            };
            await store.recordModelPrices({
                prices: {
                    'test-model': price,
                },
                checkedAt: 1000,
            });
            await store.recordModelPrices({
                prices: {
                    'test-model': price,
                },
                checkedAt: 2000,
            });
            assert.deepEquals(
                await store.recordModelPrices({
                    prices: {
                        'test-model': {
                            ...price,
                            input: 2,
                        },
                    },
                    checkedAt: 3000,
                }),
                {
                    'test-model': [
                        {
                            effectiveAt: 0,
                            price,
                        },
                        {
                            effectiveAt: 3000,
                            price: {
                                ...price,
                                input: 2,
                            },
                        },
                    ],
                },
            );
        });
    });
});

describe('recordOverageSpend', () => {
    it('uncovers the newest covered usage since the last reading until it adds up', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            await store.recordOverageSpend({
                provider: UsageProvider.Codex,
                spentUsd: 10,
                recordedAt: 1000,
            });
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'before-last-reading',
                        occurredAt: 1000,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'oldest',
                        occurredAt: 1100,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'middle',
                        occurredAt: 1200,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'newest',
                        occurredAt: 1300,
                    },
                ].map((record) => {
                    return {
                        ...record,
                        authMethod: UsageAuthMethod.Plan,
                        costUsd: 3,
                        isPlanCovered: true,
                    };
                }),
                prices,
            );
            assert.isTrue(
                await store.recordOverageSpend({
                    provider: UsageProvider.Codex,
                    spentUsd: 15,
                    recordedAt: 2000,
                }),
            );
            assert.deepEquals(
                await prismaClient.usageRecord.findMany({
                    select: {
                        dedupeKey: true,
                        isPlanCovered: true,
                    },
                    orderBy: {
                        occurredAt: 'asc',
                    },
                }),
                [
                    {
                        dedupeKey: 'before-last-reading',
                        isPlanCovered: true,
                    },
                    {
                        dedupeKey: 'oldest',
                        isPlanCovered: true,
                    },
                    {
                        dedupeKey: 'middle',
                        isPlanCovered: false,
                    },
                    {
                        dedupeKey: 'newest',
                        isPlanCovered: false,
                    },
                ],
            );
        });
    });
    it('keeps a conversion to overage when the usage is recorded again', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const record = {
                ...baseRecord,
                dedupeKey: 'covered',
                occurredAt: 1100,
                authMethod: UsageAuthMethod.Plan,
                costUsd: 3,
                isPlanCovered: true,
            };
            await store.recordOverageSpend({
                provider: UsageProvider.Codex,
                spentUsd: 10,
                recordedAt: 1000,
            });
            await store.recordUsages([record], prices);
            await store.recordOverageSpend({
                provider: UsageProvider.Codex,
                spentUsd: 13,
                recordedAt: 2000,
            });
            await store.recordUsages([record], prices);
            assert.deepEquals(
                await prismaClient.usageRecord.findMany({
                    select: {
                        dedupeKey: true,
                        isPlanCovered: true,
                    },
                }),
                [
                    {
                        dedupeKey: 'covered',
                        isPlanCovered: false,
                    },
                ],
            );
        });
    });
});

describe('readUsage', () => {
    it('lists each model with the price it has now', async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'priced',
                        costUsd: 2,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'unpriced',
                        model: 'unknown-model',
                        costUsd: 1,
                        isPlanCovered: true,
                    },
                ],
                prices,
            );
            assert.deepEquals(
                (await store.readUsage('2000-01-01', prices)).models.map((model) => {
                    return {
                        model: model.model,
                        realCostUsd: model.totals.realCostUsd,
                        price: model.price,
                    };
                }),
                [
                    {
                        model: 'gpt-6.2-test',
                        realCostUsd: 2,
                        price: {
                            input: 1,
                            output: 10,
                            cacheRead: 100,
                            cacheWrite: 1000,
                            sinceDay: undefined,
                        },
                    },
                    {
                        model: 'unknown-model',
                        realCostUsd: 0,
                        price: undefined,
                    },
                ],
            );
        });
    });
    it('orders groups by the cost no plan covered', async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'covered',
                        costUsd: 10,
                        isPlanCovered: true,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'billed',
                        threadId: 'thread-2',
                        costUsd: 1,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'covered-in-billed-thread',
                        threadId: 'thread-2',
                        costUsd: 5,
                        isPlanCovered: true,
                    },
                ],
                prices,
            );
            assert.deepEquals(
                (await store.readUsage('2000-01-01', prices)).groups.map((group) => {
                    return {
                        threadId: group.threadId,
                        ...selectFrom(group.totals, {
                            costUsd: true,
                            realCostUsd: true,
                        }),
                    };
                }),
                [
                    {
                        threadId: 'thread-2',
                        costUsd: 6,
                        realCostUsd: 1,
                    },
                    {
                        threadId: 'thread-1',
                        costUsd: 10,
                        realCostUsd: 0,
                    },
                ],
            );
        });
    });
    it('leaves out hidden auth methods, keeping saved ones apart from the provider login', async () => {
        await withUsageStore(async ({store}) => {
            await store.syncSavedAuthMethods([
                {
                    id: 'team-plan',
                    name: 'Team plan',
                    provider: UsageProvider.Codex,
                    authMethod: UsageAuthMethod.Plan,
                },
                {
                    id: 'personal-plan',
                    name: 'Personal plan',
                    provider: UsageProvider.Codex,
                    authMethod: UsageAuthMethod.Plan,
                },
            ]);
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'login',
                        costUsd: 1,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'team',
                        savedAuthMethodId: 'team-plan',
                        costUsd: 2,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'personal',
                        savedAuthMethodId: 'personal-plan',
                        costUsd: 4,
                    },
                ],
                prices,
            );
            await store.setHiddenAuthMethods([
                'personal-plan',
            ]);
            const usage = await store.readUsage('2000-01-01', prices);
            assert.deepEquals(
                {
                    authMethods: usage.authMethods
                        .map((authMethod) => {
                            return selectFrom(authMethod, {
                                key: true,
                                label: true,
                                isHidden: true,
                            });
                        })
                        .toSorted((first, second) => first.key.localeCompare(second.key)),
                    daily: usage.daily.map((entry) => {
                        return {
                            authMethodKey: entry.authMethodKey,
                            costUsd: entry.totals.costUsd,
                        };
                    }),
                },
                {
                    authMethods: [
                        {
                            key: 'login:codex:apiKey',
                            label: 'Codex login (API key)',
                            isHidden: false,
                        },
                        {
                            key: 'personal-plan',
                            label: 'Personal plan',
                            isHidden: true,
                        },
                        {
                            key: 'team-plan',
                            label: 'Team plan',
                            isHidden: false,
                        },
                    ],
                    daily: [
                        {
                            authMethodKey: 'login:codex:apiKey',
                            costUsd: 1,
                        },
                        {
                            authMethodKey: 'team-plan',
                            costUsd: 2,
                        },
                    ],
                },
            );
        });
    });
});
