// cspell:word kimi moonshotai ultrafast

import {ThreadOrigin} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {createArray, getObjectTypedKeys, selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {startPerfTrace} from 'agent-storm-util';
import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {createUtcFullDate, toJsDate} from 'date-vir';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {toLocalDay, UsageAuthMethod, UsageProvider, UsageSpeed} from '../usage-api.js';
import {type UsageRecordInput} from '../usage-exports.js';
import {type PrismaClient} from './generated/client.js';
import {
    estimateCost,
    findModelPriceChange,
    type ModelPriceHistory,
    speedPriceChangesAt,
} from './model-prices.js';
import {openUsageDatabase} from './usage-database.js';
import {createUsageStore, toLoginAuthMethodKey} from './usage-store.js';

const codexLoginPlanKey = toLoginAuthMethodKey({
    provider: UsageProvider.Codex,
    authMethod: UsageAuthMethod.Plan,
});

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
    origin: ThreadOrigin.User,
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
    it('returns zero without querying usage for an empty thread list', async () => {
        await withUsageStore(async ({store}) => {
            await startPerfTrace(async ({spans}) => {
                const cost = await store.readThreadsCost({
                    threadIds: [],
                    since: speedPriceChangesAt,
                });
                assert.deepEquals(
                    {
                        ...cost,
                        queryCount: spans.length,
                    },
                    {
                        costUsd: 0,
                        hasUnpricedTokens: false,
                        queryCount: 0,
                    },
                );
            });
        });
    });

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

    it('batches concurrent costs with independent thread lists and cutoffs', async () => {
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
                        dedupeKey: 'other-thread',
                        threadId: 'thread-2',
                        occurredAt: speedPriceChangesAt + 1,
                        costUsd: 3,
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

            await startPerfTrace(async ({spans}) => {
                const totals = await Promise.all([
                    store.readThreadsCost({
                        threadIds: [
                            'thread-1',
                            'thread-2',
                            'thread-1',
                        ],
                        since: speedPriceChangesAt,
                    }),
                    store.readThreadsCost({
                        threadIds: ['thread-1'],
                        since: speedPriceChangesAt - 1,
                    }),
                    store.readThreadsCost({
                        threadIds: ['missing-thread'],
                        since: speedPriceChangesAt,
                    }),
                    store.readThreadsCost({
                        threadIds: ['thread-1'],
                        since: speedPriceChangesAt + 1,
                    }),
                ]);
                assert.deepEquals(totals, [
                    {
                        costUsd: 5,
                        hasUnpricedTokens: false,
                    },
                    {
                        costUsd: 2,
                        hasUnpricedTokens: true,
                    },
                    {
                        costUsd: 0,
                        hasUnpricedTokens: false,
                    },
                    {
                        costUsd: 0,
                        hasUnpricedTokens: false,
                    },
                ]);
                assert.isLengthExactly(spans, 1);
            });

            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'after-the-batch',
                        costUsd: 4,
                    },
                ],
                prices,
            );
            assert.deepEquals(
                await store.readThreadsCost({
                    threadIds: ['thread-1'],
                    since: speedPriceChangesAt,
                }),
                {
                    costUsd: 6,
                    hasUnpricedTokens: false,
                },
            );
        });
    });

    it('counts each matching thread once in a large list', async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'first-thread',
                        threadId: 'saved-0',
                        costUsd: 1,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'last-thread',
                        threadId: 'saved-1099',
                        costUsd: 4,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'unpriced-usage',
                        threadId: 'saved-1099',
                    },
                ],
                {},
            );
            assert.deepEquals(
                await store.readThreadsCost({
                    threadIds: [
                        ...createArray(1100, (index) => `saved-${index}`),
                        'saved-0',
                    ],
                    since: speedPriceChangesAt,
                }),
                {
                    costUsd: 5,
                    hasUnpricedTokens: true,
                },
            );
        });
    });

    it('keeps large bursts of concurrent totals within the SQLite compound query limit', async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'burst-usage',
                        costUsd: 2,
                    },
                ],
                prices,
            );
            await startPerfTrace(async ({spans}) => {
                const totals = await createArray(501, (index) => {
                    return store.readThreadsCost({
                        threadIds: ['thread-1'],
                        since: speedPriceChangesAt + (index % 2),
                    });
                });
                assert.deepEquals(
                    totals.map(({costUsd}) => costUsd),
                    createArray(501, (index) => (index % 2 ? 0 : 2)),
                );
                assert.isLengthExactly(spans, 6);
            });
        });
    });
});

describe('findLastAuthMethodKey', () => {
    it("gives the login of the thread's newest usage, whatever order it was recorded in", async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'newest',
                        savedAuthMethodId: 'fallback',
                        occurredAt: baseRecord.occurredAt + 1,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'older',
                        savedAuthMethodId: 'plan',
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'other-thread',
                        savedAuthMethodId: 'plan',
                        threadId: 'thread-2',
                        occurredAt: baseRecord.occurredAt + 2,
                    },
                ],
                prices,
            );
            assert.strictEquals(await store.findLastAuthMethodKey('thread-1'), 'fallback');
            assert.isUndefined(await store.findLastAuthMethodKey('thread-3'));
        });
    });
});

describe('fillThreadOrigins', () => {
    it('fills only the usage that has no origin, of the given threads', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'unset',
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'already-set',
                        threadId: 'thread-2',
                        origin: ThreadOrigin.Watch,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'unknown-thread',
                        threadId: 'thread-3',
                    },
                ],
                prices,
            );
            await prismaClient.usageRecord.updateMany({
                where: {
                    threadId: {
                        in: [
                            'thread-1',
                            'thread-3',
                        ],
                    },
                },
                data: {
                    origin: null,
                },
            });
            await store.fillThreadOrigins(() => {
                return Promise.resolve([
                    {
                        id: 'thread-1',
                        origin: ThreadOrigin.Review,
                    },
                    {
                        id: 'thread-2',
                        origin: ThreadOrigin.Bot,
                    },
                ]);
            });
            assert.deepEquals(
                await prismaClient.usageRecord.findMany({
                    select: {
                        threadId: true,
                        origin: true,
                    },
                    orderBy: {
                        threadId: 'asc',
                    },
                }),
                [
                    {
                        threadId: 'thread-1',
                        origin: ThreadOrigin.Review,
                    },
                    {
                        threadId: 'thread-2',
                        origin: ThreadOrigin.Watch,
                    },
                    {
                        threadId: 'thread-3',
                        origin: null,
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
            const records = [
                UsageSpeed.Standard,
                UsageSpeed.Ultrafast,
            ].flatMap((speed) => {
                return occurredTimes.map((occurredAt) => {
                    return {
                        ...baseRecord,
                        speed,
                        dedupeKey: `${speed}-${occurredAt}`,
                        occurredAt,
                    };
                });
            });
            await store.recordUsages(records, {});
            await startPerfTrace(async ({spans}) => {
                await store.estimateMissingCosts(prices);
                assert.deepEquals(
                    {
                        reads: spans.filter(({name}) => name.startsWith('sqlite SELECT')).length,
                        updates: spans.filter(({name}) => name === 'sqlite UPDATE UsageRecord')
                            .length,
                    },
                    {
                        reads: 1,
                        updates: 5,
                    },
                );
            });
            assert.deepEquals(
                await prismaClient.usageRecord.findMany({
                    select: {
                        costUsd: true,
                        isCostEstimated: true,
                    },
                    orderBy: [
                        {
                            speed: 'asc',
                        },
                        {
                            occurredAt: 'asc',
                        },
                    ],
                }),
                records.map(({speed, occurredAt}) => {
                    return {
                        costUsd: estimateCost({
                            ...baseRecord,
                            speed,
                            occurredAt,
                            price: assertWrap.isDefined(
                                findModelPriceChange({
                                    history: prices,
                                    model: baseRecord.model,
                                    customProviderBaseUrl: undefined,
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

describe('custom provider pricing', () => {
    it("prices a custom provider's records at its host's price once its base URL syncs", async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const customRecord = {
                ...baseRecord,
                provider: UsageProvider.Custom,
                model: 'moonshotai/Kimi-K3.1-Pro',
                speed: UsageSpeed.Standard,
                savedAuthMethodId: 'together-key',
            };
            const hostedPrices: ModelPriceHistory = {
                [`together_ai/${customRecord.model}`]: assertWrap.isDefined(prices['gpt-6.2-test']),
            };
            await store.recordUsages(
                [
                    {
                        ...customRecord,
                        dedupeKey: 'before-sync',
                    },
                ],
                hostedPrices,
            );
            const isBaseUrlNew = await store.syncSavedAuthMethods([
                {
                    id: customRecord.savedAuthMethodId,
                    name: 'Together key',
                    provider: UsageProvider.Custom,
                    authMethod: UsageAuthMethod.ApiKey,
                    customProviderName: 'Together AI',
                    customProviderBaseUrl: 'https://api.together.ai/v1',
                },
            ]);
            await store.estimateMissingCosts(hostedPrices);
            await store.recordUsages(
                [
                    {
                        ...customRecord,
                        dedupeKey: 'after-sync',
                    },
                ],
                hostedPrices,
            );

            assert.deepEquals(
                {
                    isBaseUrlNew,
                    records: await prismaClient.usageRecord.findMany({
                        select: {
                            dedupeKey: true,
                            costUsd: true,
                        },
                        orderBy: {
                            dedupeKey: 'asc',
                        },
                    }),
                },
                {
                    isBaseUrlNew: true,
                    records: [
                        {
                            dedupeKey: 'after-sync',
                            costUsd: 4321,
                        },
                        {
                            dedupeKey: 'before-sync',
                            costUsd: 4321,
                        },
                    ],
                },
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
            const history = await store.recordModelPrices({
                prices: {
                    'test-model': price,
                },
                checkedAt: 1000,
            });
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    await store.recordModelPrices({
                        prices: {
                            'test-model': price,
                        },
                        checkedAt: 2000,
                    }),
                    history,
                );
                assert.deepEquals(
                    spans.map(({name}) => name),
                    [
                        'sqlite SELECT ModelPriceChange',
                    ],
                );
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
                authMethodKey: codexLoginPlanKey,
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
                    authMethodKey: codexLoginPlanKey,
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
    it('leaves out the usage already counted as real cost', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            await store.recordOverageSpend({
                provider: UsageProvider.Codex,
                authMethodKey: codexLoginPlanKey,
                spentUsd: 10,
                recordedAt: 1000,
            });
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'older',
                        occurredAt: 1100,
                        isPlanCovered: true,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'newer',
                        occurredAt: 1200,
                        isPlanCovered: true,
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'billed-outside-plan',
                        occurredAt: 1300,
                        isPlanCovered: false,
                    },
                ].map((record) => {
                    return {
                        ...record,
                        authMethod: UsageAuthMethod.Plan,
                        costUsd: 3,
                    };
                }),
                prices,
            );
            assert.isTrue(
                await store.recordOverageSpend({
                    provider: UsageProvider.Codex,
                    authMethodKey: codexLoginPlanKey,
                    spentUsd: 16,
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
                        dedupeKey: 'older',
                        isPlanCovered: true,
                    },
                    {
                        dedupeKey: 'newer',
                        isPlanCovered: false,
                    },
                    {
                        dedupeKey: 'billed-outside-plan',
                        isPlanCovered: false,
                    },
                ],
            );
        });
    });
    it('only uncovers the usage of the plan whose spending grew', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const reading = {
                provider: UsageProvider.Codex,
                authMethodKey: 'team-plan',
            };
            await store.recordOverageSpend({
                ...reading,
                spentUsd: 10,
                recordedAt: 1000,
            });
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'login',
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'team',
                        savedAuthMethodId: 'team-plan',
                    },
                ].map((record) => {
                    return {
                        ...record,
                        occurredAt: 1100,
                        authMethod: UsageAuthMethod.Plan,
                        costUsd: 3,
                        isPlanCovered: true,
                    };
                }),
                prices,
            );
            assert.isTrue(
                await store.recordOverageSpend({
                    ...reading,
                    spentUsd: 13,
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
                        dedupeKey: 'asc',
                    },
                }),
                [
                    {
                        dedupeKey: 'login',
                        isPlanCovered: true,
                    },
                    {
                        dedupeKey: 'team',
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
                authMethodKey: codexLoginPlanKey,
                spentUsd: 10,
                recordedAt: 1000,
            });
            await store.recordUsages([record], prices);
            await store.recordOverageSpend({
                provider: UsageProvider.Codex,
                authMethodKey: codexLoginPlanKey,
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

    it('can retry the same reading after a coverage update fails', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const reading = {
                provider: UsageProvider.Codex,
                authMethodKey: codexLoginPlanKey,
                spentUsd: 13,
                recordedAt: 2000,
            };
            await store.recordOverageSpend({
                ...reading,
                spentUsd: 10,
                recordedAt: 1000,
            });
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'covered',
                        occurredAt: 1100,
                        authMethod: UsageAuthMethod.Plan,
                        costUsd: 3,
                        isPlanCovered: true,
                    },
                ],
                prices,
            );
            await prismaClient.$executeRaw`
                CREATE TEMP TRIGGER "RejectCoverageUpdate"
                BEFORE UPDATE OF "isPlanCovered" ON "UsageRecord"
                BEGIN
                    SELECT RAISE(ABORT, 'Coverage update failed.');
                END
            `;
            await assert.throws(store.recordOverageSpend(reading));
            await prismaClient.$executeRaw`DROP TRIGGER "RejectCoverageUpdate"`;

            assert.isTrue(await store.recordOverageSpend(reading));
            assert.deepEquals(
                await prismaClient.usageRecord.findUnique({
                    where: {
                        dedupeKey: 'covered',
                    },
                    select: {
                        isPlanCovered: true,
                    },
                }),
                {
                    isPlanCovered: false,
                },
            );
        });
    });
});

describe('recordResetCredits', () => {
    it('keeps the latest count for each auth method when readings arrive out of order', async () => {
        await withUsageStore(async ({store}) => {
            const login = {
                provider: UsageProvider.Codex,
                authMethodKey: 'login:codex:plan',
            };
            await store.recordResetCredits({
                ...login,
                availableCount: 2,
                recordedAt: 1000,
            });
            await store.recordResetCredits({
                ...login,
                availableCount: 1,
                recordedAt: 2000,
            });
            await store.recordResetCredits({
                ...login,
                availableCount: 2,
                recordedAt: 1500,
            });
            await store.recordResetCredits({
                provider: UsageProvider.Codex,
                authMethodKey: 'saved-codex-plan',
                availableCount: 3,
                recordedAt: 2000,
            });
            assert.deepEquals(await store.readResetCredits(), {
                'login:codex:plan': 1,
                'saved-codex-plan': 3,
            });
        });
    });
});

describe('readLatestPlanLimits', () => {
    it('restores the latest windows for a large set of saved plans', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const planCount = 1100;
            const previousWindow = {
                windowId: 'primary',
                label: 'Short window',
                usedPercent: 25,
                resetsAt: undefined,
            };
            const latestWindows = [
                {
                    ...previousWindow,
                    usedPercent: 50,
                },
                {
                    windowId: 'secondary',
                    label: 'Long window',
                    usedPercent: 10,
                    resetsAt: 3000,
                },
            ];
            await store.recordPlanLimits({
                provider: UsageProvider.Codex,
                authMethodKey: 'saved-0',
                recordedAt: 2000,
                windows: latestWindows,
            });
            await prismaClient.planLimitSnapshot.createMany({
                data: createArray(planCount, (index) => {
                    return {
                        ...previousWindow,
                        provider: UsageProvider.Codex,
                        authMethodKey: `saved-${index}`,
                        recordedAt: 1000,
                        resetsAt: null,
                    };
                }),
            });

            const latest = await store.readLatestPlanLimits();
            assert.isLengthExactly(getObjectTypedKeys(latest), planCount);
            assert.deepEquals(
                selectFrom(latest, {
                    'saved-0': true,
                    'saved-1': true,
                }),
                {
                    'saved-0': {
                        provider: UsageProvider.Codex,
                        recordedAt: 2000,
                        windows: latestWindows,
                    },
                    'saved-1': {
                        provider: UsageProvider.Codex,
                        recordedAt: 1000,
                        windows: [previousWindow],
                    },
                },
            );
        });
    });
});

describe('setHiddenAuthMethods', () => {
    it('preserves auth method timestamps for an unchanged selection', async () => {
        await withUsageStore(async ({store, prismaClient}) => {
            const updatedAt = toJsDate(createUtcFullDate(0));
            const authMethods = [
                {
                    key: 'personal-plan',
                    isHidden: true,
                    updatedAt,
                },
                {
                    key: 'work-plan',
                    isHidden: false,
                    updatedAt,
                },
            ];
            await prismaClient.knownAuthMethod.createMany({
                data: authMethods.map((authMethod) => {
                    return {
                        ...authMethod,
                        provider: UsageProvider.Codex,
                        authMethod: UsageAuthMethod.Plan,
                    };
                }),
            });
            const changed = await store.setHiddenAuthMethods([
                'personal-plan',
            ]);
            const savedMethods = await prismaClient.knownAuthMethod.findMany({
                select: {
                    key: true,
                    isHidden: true,
                    updatedAt: true,
                },
                orderBy: {
                    key: 'asc',
                },
            });
            assert.deepEquals(
                {
                    changed,
                    savedMethods,
                },
                {
                    changed: false,
                    savedMethods: authMethods,
                },
            );
        });
    });
});

describe('readUsage', () => {
    it('reads auth methods and spending from the same snapshot during recording', async () => {
        await withUsageStore(async ({prismaClient, store}) => {
            const authMethodKey = 'new-account';
            const day = toLocalDay(baseRecord.occurredAt);
            await prismaClient.$connect();

            const [during] = await Promise.all([
                store.readUsage(day, prices),
                prismaClient.$transaction([
                    prismaClient.knownAuthMethod.create({
                        data: {
                            key: authMethodKey,
                            provider: baseRecord.provider,
                            authMethod: baseRecord.authMethod,
                        },
                        select: {
                            id: true,
                        },
                    }),
                    prismaClient.usageRecord.create({
                        data: {
                            ...baseRecord,
                            authMethodKey,
                            dedupeKey: 'first-account-usage',
                            day,
                            reasoningTokens: 0,
                            costUsd: 1,
                        },
                        select: {
                            id: true,
                        },
                    }),
                ]),
            ]);
            assert.deepEquals(
                during.daily.map((entry) => entry.authMethodKey),
                during.authMethods.map(({key}) => key),
            );

            const saved = await store.readUsage(day, prices);
            assert.deepEquals(
                {
                    accounts: saved.authMethods.map(({key}) => key),
                    spending: saved.daily.map((entry) => entry.authMethodKey),
                },
                {
                    accounts: [
                        authMethodKey,
                    ],
                    spending: [
                        authMethodKey,
                    ],
                },
            );
        });
    });

    it('reads auth methods and custom model prices together', async () => {
        await withUsageStore(async ({store}) => {
            const method = {
                id: 'hosted-key',
                name: 'Hosted key',
                provider: UsageProvider.Custom,
                authMethod: UsageAuthMethod.ApiKey,
                customProviderName: 'Example',
                customProviderBaseUrl: 'https://api.example.test/v1',
            };
            const model = 'hosted-model';
            const hostedRecord = {
                ...baseRecord,
                provider: method.provider,
                model,
            };
            const price = {
                input: 1,
                output: 2,
                cacheRead: 3,
                cacheWrite: 4,
            };
            const hostedPrices = {
                [`example/${model}`]: [
                    {
                        effectiveAt: 0,
                        price,
                    },
                ],
            };
            await store.syncSavedAuthMethods([
                method,
            ]);
            await store.recordUsages(
                [
                    {
                        ...hostedRecord,
                        dedupeKey: 'hosted-model-read',
                        occurredAt: Date.parse('2026-12-21T00:00:00Z'),
                        savedAuthMethodId: method.id,
                        costUsd: 2,
                    },
                    {
                        ...hostedRecord,
                        dedupeKey: 'hosted-model-unknown-key',
                        occurredAt: Date.parse('2026-12-22T00:00:00Z'),
                        costUsd: 3,
                    },
                ],
                hostedPrices,
            );

            const usage = await startPerfTrace(async ({spans}) => {
                const usage = await store.readUsage('2000-01-01', hostedPrices);
                assert.isLengthExactly(
                    spans.filter(({name}) => name === 'sqlite SELECT KnownAuthMethod'),
                    1,
                );
                return usage;
            });
            assert.deepEquals(
                {
                    authMethod: usage.authMethods.find(({key}) => key === method.id),
                    models: usage.models.map((entry) => {
                        return {
                            ...selectFrom(entry, {
                                model: true,
                                provider: true,
                                price: true,
                            }),
                            costUsd: entry.totals.costUsd,
                        };
                    }),
                },
                {
                    authMethod: {
                        key: method.id,
                        label: method.name,
                        provider: method.provider,
                        authMethod: method.authMethod,
                        customProviderName: method.customProviderName,
                        isHidden: false,
                    },
                    models: [
                        {
                            model,
                            provider: method.provider,
                            costUsd: 5,
                            price: {
                                ...price,
                                sinceDay: undefined,
                            },
                        },
                    ],
                },
            );
        });
    });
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
    it("keeps a renamed thread's latest label when newer usage has no label", async () => {
        await withUsageStore(async ({store}) => {
            await store.recordUsages(
                [
                    {
                        ...baseRecord,
                        dedupeKey: 'original-label',
                        occurredAt: Date.UTC(2026, 10, 1),
                        label: 'Original thread name',
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'renamed-label',
                        occurredAt: Date.UTC(2026, 10, 2),
                        label: 'New thread name',
                    },
                    {
                        ...baseRecord,
                        dedupeKey: 'unlabeled-record',
                        occurredAt: Date.UTC(2026, 10, 3),
                    },
                ],
                prices,
            );
            const {groups} = await store.readUsage('2000-01-01', prices);
            assert.deepEquals(
                groups.map(({label}) => label),
                ['New thread name'],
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
                        speed: UsageSpeed.Standard,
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
                        fastTotals:
                            group.fastTotals &&
                            selectFrom(group.fastTotals, {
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
                        fastTotals: {
                            costUsd: 5,
                            realCostUsd: 0,
                        },
                    },
                    {
                        threadId: 'thread-1',
                        costUsd: 10,
                        realCostUsd: 0,
                        fastTotals: {
                            costUsd: 10,
                            realCostUsd: 0,
                        },
                    },
                ],
            );
        });
    });
    it('keeps punctuation and missing thread IDs distinct in spending groups', async () => {
        await withUsageStore(async ({store}) => {
            const first = {
                ...baseRecord,
                repoPath: '/repo,/checkouts',
                folder: '/branch',
                threadId: undefined,
            };
            const second = {
                ...first,
                repoPath: '/repo',
                folder: '/checkouts,/branch',
            };
            await store.recordUsages(
                [
                    {
                        ...first,
                        dedupeKey: 'first',
                        costUsd: 5,
                    },
                    {
                        ...second,
                        dedupeKey: 'second',
                        costUsd: 4,
                    },
                    {
                        ...second,
                        threadId: 'null',
                        dedupeKey: 'third',
                        costUsd: 3,
                    },
                    {
                        ...first,
                        dedupeKey: 'repeat',
                        speed: UsageSpeed.Standard,
                        costUsd: 1,
                    },
                ],
                prices,
            );
            const {groups} = await store.readUsage('2000-01-01', prices);
            assert.deepEquals(
                groups.map(({totals}) => totals.realCostUsd),
                [
                    6,
                    4,
                    3,
                ],
            );
        });
    });
    it('writes only renamed or new saved auth methods when syncing', async () => {
        await withUsageStore(async ({store}) => {
            const method = {
                id: 'saved-plan',
                name: 'Saved plan',
                provider: UsageProvider.Codex,
                authMethod: UsageAuthMethod.Plan,
            };
            const authMethods = [
                method,
                {
                    ...method,
                    id: 'second-plan',
                },
            ];
            await store.syncSavedAuthMethods(authMethods);

            await startPerfTrace(async ({spans}) => {
                await store.syncSavedAuthMethods(authMethods);
                assert.isEmpty(
                    spans.filter(({name}) => {
                        return /^sqlite (?:INSERT|UPDATE) KnownAuthMethod$/.test(name);
                    }),
                );
            });

            const newName = 'Renamed plan';
            await store.syncSavedAuthMethods([
                ...authMethods,
                {
                    ...method,
                    name: newName,
                },
            ]);
            assert.strictEquals(
                (await store.readAuthMethods()).find(({key}) => key === method.id)?.label,
                newName,
            );
        });
    });

    it("follows a custom provider's renames when syncing", async () => {
        await withUsageStore(async ({store}) => {
            const method = {
                id: 'together-key',
                name: 'Together key',
                provider: UsageProvider.Custom,
                authMethod: UsageAuthMethod.ApiKey,
                customProviderName: 'Together AI',
            };
            await store.syncSavedAuthMethods([
                method,
            ]);
            await store.syncSavedAuthMethods([
                {
                    ...method,
                    customProviderName: 'Together',
                },
            ]);
            assert.strictEquals(
                (await store.readAuthMethods()).find(({key}) => key === method.id)
                    ?.customProviderName,
                'Together',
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
