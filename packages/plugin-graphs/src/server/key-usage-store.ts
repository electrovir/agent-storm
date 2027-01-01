import {createKeyedSingleFlight} from '@agent-storm/common';
import {createArray, getOrSetFromMap, removeDuplicates, type SelectFrom} from '@augment-vir/common';
import {createSingleFlight} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {ChartAxis, type KeyRef, KeyUsageMeasure, keyUsageMeasures} from '../graphs-api.js';
import {alignDown, maxKeyUsageBucketDuration, selectPeriodSeconds} from '../util/graphs-time.js';
import {type KeyUsageBucket, type PrismaClient, type SourceSyncState} from './generated/client.js';
import {
    type KeyCostRow,
    type KeyUsageRow,
    type ProviderApiKey,
    type StoredColumns,
} from './key-usage-provider.js';

const bucketSelect = {
    sourceId: true,
    apiKeyId: true,
    startAt: true,
    endAt: true,
} as const;

const syncStateSelect = {
    sourceId: true,
    syncedAt: true,
    fullSyncStartedAt: true,
    fullSyncedFrom: true,
    dataRefreshedAt: true,
    problem: true,
} as const;

const apiKeyMetadataSelect = {
    apiKeyId: true,
    name: true,
    hint: true,
    isActive: true,
} as const;

/** Reserve bindings for the bucket range and Prisma's `LIMIT` and `OFFSET`. */
const sqliteKeyFilterParameterLimit = 995;

function buildKeyFilter(keys: ReadonlyArray<Readonly<KeyRef>>) {
    const keyIdsBySource = new Map<string, Set<string>>();
    keys.forEach(({sourceId, apiKeyId}) => {
        getOrSetFromMap(keyIdsBySource, sourceId, () => new Set()).add(apiKeyId);
    });
    return Array.from(
        keyIdsBySource,
        ([
            sourceId,
            apiKeyIds,
        ]) => {
            return {
                sourceId,
                apiKeyId: {
                    in: Array.from(apiKeyIds).sort(),
                },
            };
        },
    ).sort(({sourceId: firstSourceId}, {sourceId: secondSourceId}) => {
        return firstSourceId < secondSourceId ? -1 : firstSourceId > secondSourceId ? 1 : 0;
    });
}

function buildKeyFilterBatches(keys: ReadonlyArray<Readonly<KeyRef>>) {
    const keyFilter = buildKeyFilter(keys);
    const parameterCount = keyFilter.reduce((count, {apiKeyId}) => {
        return count + 1 + apiKeyId.in.length;
    }, 0);
    const sourceIds = keyFilter.map(({sourceId}) => sourceId);
    if (parameterCount <= sqliteKeyFilterParameterLimit) {
        return {
            batches: [keyFilter],
            sourceIds,
        };
    }
    /**
     * Splitting disjoint key pairs keeps Prisma's automatic IN batching from repeating other OR
     * terms. Each source in a batch uses one parameter for its ID.
     */
    let batch: typeof keyFilter = [];
    const batches = [batch];
    let remainingParameters = sqliteKeyFilterParameterLimit;
    keyFilter.forEach((filter) => {
        for (let startIndex = 0; startIndex < filter.apiKeyId.in.length; ) {
            if (remainingParameters < 2) {
                batch = [];
                batches.push(batch);
                remainingParameters = sqliteKeyFilterParameterLimit;
            }
            const endIndex = Math.min(
                filter.apiKeyId.in.length,
                startIndex + remainingParameters - 1,
            );
            batch.push(
                startIndex === 0 && endIndex === filter.apiKeyId.in.length
                    ? filter
                    : {
                          ...filter,
                          apiKeyId: {
                              in: filter.apiKeyId.in.slice(startIndex, endIndex),
                          },
                      },
            );
            remainingParameters -= endIndex - startIndex + 1;
            startIndex = endIndex;
        }
    });
    return {
        batches,
        sourceIds,
    };
}

function buildBucketWhere({
    keyFilter,
    startAt,
    endAt,
}: Readonly<{
    keyFilter: ReturnType<typeof buildKeyFilter>;
    startAt: number;
    endAt: number;
}>) {
    return {
        OR: keyFilter,
        startAt: {
            gte: startAt,
            lt: endAt,
        },
    };
}

const bucketReaders = {
    [KeyUsageMeasure.Tokens](prismaClient, where) {
        return prismaClient.keyUsageBucket.findMany({
            where,
            select: {
                ...bucketSelect,
                inputTokens: true,
                outputTokens: true,
                cacheReadTokens: true,
                cacheWriteTokens: true,
            },
        });
    },
    [KeyUsageMeasure.Cost](prismaClient, where) {
        return prismaClient.keyCostBucket.findMany({
            where,
            select: {
                ...bucketSelect,
                costUsd: true,
            },
        });
    },
    [KeyUsageMeasure.Requests](prismaClient, where) {
        return prismaClient.keyUsageBucket.findMany({
            where,
            select: {
                ...bucketSelect,
                requests: true,
            },
        });
    },
} satisfies Record<
    KeyUsageMeasure,
    (
        prismaClient: PrismaClient,
        where: Readonly<ReturnType<typeof buildBucketWhere>>,
    ) => Promise<SelectFrom<KeyUsageBucket, typeof bucketSelect>[]>
>;

type BucketRow = Awaited<ReturnType<(typeof bucketReaders)[KeyUsageMeasure]>>[number];

function readBucketValue(row: Readonly<BucketRow>) {
    if ('costUsd' in row) {
        return row.costUsd;
    } else if ('requests' in row) {
        return row.requests;
    } else {
        return row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
    }
}

function groupBucketRows({
    batches,
    startAt,
    endAt,
}: Readonly<{
    batches: ReadonlyArray<ReadonlyArray<Readonly<BucketRow>>>;
    startAt: number;
    endAt: number;
}>) {
    /** Points can't be closer together than the widest bucket under them. */
    const periodSeconds = selectPeriodSeconds({
        rangeMs: endAt - startAt,
        minPeriodSeconds: batches.reduce(
            (widest, rows) => {
                return rows.reduce(
                    (widestSoFar, row) => Math.max(widestSoFar, (row.endAt - row.startAt) / 1000),
                    widest,
                );
            },
            convertDuration(
                {
                    hours: 1,
                },
                {
                    seconds: true,
                },
            ).seconds,
        ),
    });
    const periodMs = periodSeconds * 1000;
    const firstAt = alignDown({
        at: startAt,
        periodMs,
    });
    const bucketsBySource = new Map<
        string,
        Map<string, {latestStartAt: number; pointValues: Map<number, number>}>
    >();
    batches.forEach((rows) => {
        rows.forEach((row) => {
            const sourceBuckets = getOrSetFromMap(bucketsBySource, row.sourceId, () => new Map());
            const buckets = sourceBuckets.get(row.apiKeyId);
            const pointValues = buckets?.pointValues || new Map<number, number>();
            if (!buckets || row.startAt > buckets.latestStartAt) {
                sourceBuckets.set(row.apiKeyId, {
                    latestStartAt: row.startAt,
                    pointValues,
                });
            }
            if (row.startAt >= firstAt) {
                const at = alignDown({
                    at: row.startAt,
                    periodMs,
                });
                pointValues.set(at, (pointValues.get(at) ?? 0) + readBucketValue(row));
            }
        });
    });
    return {
        periodSeconds,
        periodMs,
        firstAt,
        bucketsBySource,
    };
}

function hasApiKeyListingChanged({
    savedKeys,
    apiKeys,
}: Readonly<{
    savedKeys: ReadonlyArray<Readonly<ProviderApiKey>>;
    apiKeys: ReadonlyArray<Readonly<ProviderApiKey>>;
}>) {
    const savedById = new Map(
        savedKeys.map((key) => {
            return [
                key.apiKeyId,
                key,
            ];
        }),
    );
    if (
        apiKeys.some((key) => {
            const saved = savedById.get(key.apiKeyId);
            return (
                !saved ||
                saved.name !== key.name ||
                saved.hint !== key.hint ||
                saved.isActive !== key.isActive
            );
        })
    ) {
        return true;
    }
    const listedIds = new Set(apiKeys.map(({apiKeyId}) => apiKeyId));
    return savedKeys.some(({apiKeyId, isActive}) => isActive && !listedIds.has(apiKeyId));
}

/** Synced key usage, and how far each source's sync has gotten. */
export function createKeyUsageStore(prismaClient: PrismaClient) {
    const apiKeyReads = createSingleFlight(() => {
        return prismaClient.apiKey.findMany({
            select: {
                sourceId: true,
                ...apiKeyMetadataSelect,
            },
            orderBy: [
                {
                    name: 'asc',
                },
            ],
        });
    });
    const keyLabelReads = createKeyedSingleFlight<string, Map<string, Map<string, string>>>();
    const syncStateReads = createKeyedSingleFlight<
        string,
        {
            bySource: Map<string, SelectFrom<SourceSyncState, typeof syncStateSelect>>;
            dataRefreshedAt: number | undefined;
        }
    >();

    const bucketReads = createKeyedSingleFlight<string, BucketRow[]>();
    const groupingsByBatch = new WeakMap<
        ReadonlyArray<BucketRow>,
        Readonly<{
            batches: ReadonlyArray<ReadonlyArray<BucketRow>>;
            startAt: number;
            endAt: number;
            grouping: ReturnType<typeof groupBucketRows>;
        }>
    >();

    function readBuckets(
        measure: KeyUsageMeasure,
        where: Readonly<ReturnType<typeof buildBucketWhere>>,
    ) {
        return bucketReads.run(
            JSON.stringify([
                measure,
                where,
            ]),
            () => bucketReaders[measure](prismaClient, where),
        );
    }

    function readBucketGrouping({
        batches,
        startAt,
        endAt,
    }: Readonly<{
        batches: ReadonlyArray<ReadonlyArray<BucketRow>>;
        startAt: number;
        endAt: number;
    }>) {
        const firstBatch = batches.at(0);
        const cached = firstBatch && groupingsByBatch.get(firstBatch);
        if (
            cached?.startAt === startAt &&
            cached.endAt === endAt &&
            cached.batches.length === batches.length &&
            batches.every((batch, index) => batch === cached.batches[index])
        ) {
            return cached.grouping;
        }
        const grouping = groupBucketRows({
            batches,
            startAt,
            endAt,
        });
        if (firstBatch) {
            groupingsByBatch.set(firstBatch, {
                batches,
                startAt,
                endAt,
                grouping,
            });
        }
        return grouping;
    }

    function readKeyLabels(batches: ReadonlyArray<ReturnType<typeof buildKeyFilter>>) {
        return keyLabelReads.run(JSON.stringify(batches), async () => {
            const keyLists = await Promise.all(
                batches.map((keyFilter) => {
                    return prismaClient.apiKey.findMany({
                        where: {
                            OR: keyFilter,
                        },
                        select: {
                            sourceId: true,
                            apiKeyId: true,
                            name: true,
                            hint: true,
                        },
                    });
                }),
            );
            const labelsBySource = new Map<string, Map<string, string>>();
            keyLists.forEach((apiKeys) => {
                apiKeys.forEach(({sourceId, apiKeyId, name, hint}) => {
                    getOrSetFromMap(labelsBySource, sourceId, () => new Map()).set(
                        apiKeyId,
                        name || hint || apiKeyId,
                    );
                });
            });
            return labelsBySource;
        });
    }

    function readSyncStates(sourceIds: ReadonlyArray<string>) {
        const ids = removeDuplicates(sourceIds).toSorted();
        return syncStateReads.run(JSON.stringify(ids), async () => {
            const states = ids.length
                ? await prismaClient.sourceSyncState.findMany({
                      where: {
                          sourceId: {
                              in: ids,
                          },
                      },
                      select: syncStateSelect,
                  })
                : [];
            const bySource = new Map<string, (typeof states)[number]>();
            let dataRefreshedAt =
                states.length && states.length === ids.length ? Infinity : undefined;
            states.forEach((state) => {
                bySource.set(state.sourceId, state);
                dataRefreshedAt =
                    dataRefreshedAt == undefined || state.dataRefreshedAt == undefined
                        ? undefined
                        : Math.min(dataRefreshedAt, state.dataRefreshedAt);
            });
            return {
                bySource,
                dataRefreshedAt,
            };
        });
    }

    return {
        readSyncStates,
        async readSyncState(sourceId: string) {
            return (await readSyncStates([sourceId])).bySource.get(sourceId);
        },
        async saveSyncState({
            sourceId,
            changes,
        }: Readonly<{
            sourceId: string;
            changes: Readonly<Partial<Omit<SourceSyncState, StoredColumns>>>;
        }>) {
            await prismaClient.sourceSyncState.upsert({
                where: {
                    sourceId,
                },
                create: {
                    ...changes,
                    sourceId,
                },
                update: changes,
                select: {
                    id: true,
                },
            });
            syncStateReads.discardAll();
        },
        /**
         * Marks keys missing from `apiKeys` inactive rather than deleting them, so their usage
         * keeps its name.
         */
        async saveApiKeys({
            sourceId,
            apiKeys,
        }: Readonly<{
            sourceId: string;
            apiKeys: ReadonlyArray<Readonly<ProviderApiKey>>;
        }>) {
            const savedKeys = await prismaClient.apiKey.findMany({
                where: {
                    sourceId,
                },
                select: apiKeyMetadataSelect,
            });
            if (
                hasApiKeyListingChanged({
                    savedKeys,
                    apiKeys,
                })
            ) {
                await prismaClient.$transaction([
                    prismaClient.apiKey.updateMany({
                        where: {
                            sourceId,
                        },
                        data: {
                            isActive: false,
                        },
                    }),
                    ...apiKeys.map((apiKey) => {
                        return prismaClient.apiKey.upsert({
                            where: {
                                sourceId_apiKeyId: {
                                    sourceId,
                                    apiKeyId: apiKey.apiKeyId,
                                },
                            },
                            create: {
                                ...apiKey,
                                sourceId,
                            },
                            update: apiKey,
                            select: {
                                id: true,
                            },
                        });
                    }),
                ]);
            }
            apiKeyReads.discard();
            keyLabelReads.discardAll();
        },
        readApiKeys: apiKeyReads.run.bind(apiKeyReads),
        /**
         * Replaces the source's buckets that start from `startAt` until `endAt` with the given ones
         * in that range.
         */
        async replaceKeyUsage({
            sourceId,
            startAt,
            endAt,
            usage,
            costs,
        }: Readonly<{
            sourceId: string;
            startAt: number;
            endAt: number;
            usage: ReadonlyArray<Readonly<KeyUsageRow>>;
            costs: ReadonlyArray<Readonly<KeyCostRow>>;
        }>) {
            function isInRange(row: Readonly<{startAt: number}>) {
                return row.startAt >= startAt && row.startAt < endAt;
            }
            const range = {
                sourceId,
                startAt: {
                    gte: startAt,
                    lt: endAt,
                },
            };
            await prismaClient.$transaction([
                prismaClient.keyUsageBucket.deleteMany({
                    where: range,
                }),
                prismaClient.keyCostBucket.deleteMany({
                    where: range,
                }),
                prismaClient.keyUsageBucket.createMany({
                    data: usage.filter(isInRange).map((row) => {
                        return {
                            ...row,
                            sourceId,
                        };
                    }),
                }),
                prismaClient.keyCostBucket.createMany({
                    data: costs.filter(isInRange).map((row) => {
                        return {
                            ...row,
                            sourceId,
                        };
                    }),
                }),
            ]);
            bucketReads.discardAll();
        },
        async deleteSource(sourceId: string) {
            const where = {
                sourceId,
            };
            await prismaClient.$transaction([
                prismaClient.keyUsageBucket.deleteMany({
                    where,
                }),
                prismaClient.keyCostBucket.deleteMany({
                    where,
                }),
                prismaClient.apiKey.deleteMany({
                    where,
                }),
                prismaClient.sourceSyncState.deleteMany({
                    where,
                }),
            ]);
            bucketReads.discardAll();
            apiKeyReads.discard();
            keyLabelReads.discardAll();
            syncStateReads.discardAll();
        },
        /**
         * One series per key, in `keys` order. Each is zero-filled up to when its source's usage is
         * known, so a missing point means not reported yet rather than nothing spent.
         */
        async readKeyUsageSeries({
            keys,
            measure,
            startAt,
            endAt,
        }: Readonly<{
            keys: ReadonlyArray<Readonly<KeyRef>>;
            measure: KeyUsageMeasure;
            startAt: number;
            endAt: number;
        }>) {
            const {batches, sourceIds} = buildKeyFilterBatches(keys);
            /** No bucket is longer than a day, so no point's buckets start before this. */
            const bucketStartAt = alignDown({
                at: startAt,
                periodMs: maxKeyUsageBucketDuration.milliseconds,
            });
            const [
                keyResults,
                labelsBySource,
                syncStates,
            ] = await Promise.all([
                Promise.all(
                    batches.map((keyFilter) => {
                        return readBuckets(
                            measure,
                            buildBucketWhere({
                                keyFilter,
                                startAt: bucketStartAt,
                                endAt,
                            }),
                        );
                    }),
                ),
                readKeyLabels(batches),
                readSyncStates(sourceIds),
            ]);
            const {periodSeconds, periodMs, firstAt, bucketsBySource} = readBucketGrouping({
                batches: keyResults,
                startAt,
                endAt,
            });
            function readSourceMetadata(sourceId: string) {
                const syncState = syncStates.bySource.get(sourceId);
                return {
                    knownThrough: Math.min(
                        endAt,
                        syncState?.dataRefreshedAt ?? syncState?.syncedAt ?? startAt,
                    ),
                    labels: labelsBySource.get(sourceId),
                    buckets: bucketsBySource.get(sourceId),
                };
            }
            return {
                series: keys.map(({sourceId, apiKeyId}) => {
                    const {
                        knownThrough,
                        labels,
                        buckets: sourceBuckets,
                    } = readSourceMetadata(sourceId);
                    const buckets = sourceBuckets?.get(apiKeyId);
                    const latestBucketStart = buckets?.latestStartAt;
                    const fillEndAt =
                        latestBucketStart == undefined
                            ? knownThrough
                            : Math.max(
                                  knownThrough,
                                  alignDown({
                                      at: latestBucketStart,
                                      periodMs,
                                  }) + periodMs,
                              );
                    return {
                        label: labels?.get(apiKeyId) || apiKeyId,
                        points: createArray(
                            Math.max(0, Math.ceil((fillEndAt - firstAt) / periodMs)),
                            (index) => {
                                const at = firstAt + index * periodMs;
                                return {
                                    at,
                                    value: buckets?.pointValues.get(at) ?? 0,
                                };
                            },
                        ),
                        axis: ChartAxis.Left,
                    };
                }),
                format: keyUsageMeasures[measure].format,
                periodSeconds,
                dataRefreshedAt: syncStates.dataRefreshedAt,
            };
        },
    };
}
