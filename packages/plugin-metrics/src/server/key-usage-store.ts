import {createArray, getOrSetFromMap, groupArrayBy} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {type KeyRef, KeyUsageMeasure, keyUsageMeasures} from '../metrics-api.js';
import {alignDown, selectPeriodSeconds} from '../util/metrics-time.js';
import {type PrismaClient, type SourceSyncState} from './generated/client.js';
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

function buildKeyFilter(keys: ReadonlyArray<Readonly<KeyRef>>) {
    return keys.map((key) => {
        return {
            sourceId: key.sourceId,
            apiKeyId: key.apiKeyId,
        };
    });
}

function buildBucketWhere({
    keys,
    startAt,
    endAt,
}: Readonly<{
    keys: ReadonlyArray<Readonly<KeyRef>>;
    startAt: number;
    endAt: number;
}>) {
    return {
        OR: buildKeyFilter(keys),
        startAt: {
            gte: startAt,
            lt: endAt,
        },
    };
}

function toPointKey({sourceId, apiKeyId, at}: Readonly<KeyRef & {at: number}>) {
    return `${sourceId}\n${apiKeyId}\n${at}`;
}

/** Synced key usage, and how far each source's sync has gotten. */
export function createKeyUsageStore(prismaClient: PrismaClient) {
    const measureReaders: Readonly<
        Record<
            KeyUsageMeasure,
            (where: ReturnType<typeof buildBucketWhere>) => Promise<
                (KeyRef & {
                    startAt: number;
                    endAt: number;
                    value: number;
                })[]
            >
        >
    > = {
        async [KeyUsageMeasure.Tokens](where) {
            const rows = await prismaClient.keyUsageBucket.findMany({
                where,
                select: {
                    ...bucketSelect,
                    inputTokens: true,
                    outputTokens: true,
                    cacheReadTokens: true,
                    cacheWriteTokens: true,
                },
            });
            return rows.map(
                ({inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ...row}) => {
                    return {
                        ...row,
                        value: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
                    };
                },
            );
        },
        async [KeyUsageMeasure.Cost](where) {
            const rows = await prismaClient.keyCostBucket.findMany({
                where,
                select: {
                    ...bucketSelect,
                    costUsd: true,
                },
            });
            return rows.map(({costUsd, ...row}) => {
                return {
                    ...row,
                    value: costUsd,
                };
            });
        },
        async [KeyUsageMeasure.Requests](where) {
            const rows = await prismaClient.keyUsageBucket.findMany({
                where,
                select: {
                    ...bucketSelect,
                    requests: true,
                },
            });
            return rows.map(({requests, ...row}) => {
                return {
                    ...row,
                    value: requests,
                };
            });
        },
    };

    async function readSyncStates(sourceIds: ReadonlyArray<string>) {
        return await prismaClient.sourceSyncState.findMany({
            where: {
                sourceId: {
                    in: [
                        ...sourceIds,
                    ],
                },
            },
            select: {
                sourceId: true,
                syncedAt: true,
                fullSyncStartedAt: true,
                fullSyncedFrom: true,
                dataRefreshedAt: true,
                problem: true,
            },
        });
    }

    return {
        readSyncStates,
        async readSyncState(sourceId: string) {
            return (await readSyncStates([sourceId]))[0];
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
        },
        async readApiKeys() {
            return await prismaClient.apiKey.findMany({
                select: {
                    sourceId: true,
                    apiKeyId: true,
                    name: true,
                    hint: true,
                    isActive: true,
                },
                orderBy: [
                    {
                        name: 'asc',
                    },
                ],
            });
        },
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
            const [
                rows,
                apiKeys,
                syncStates,
            ] = await Promise.all([
                measureReaders[measure](
                    buildBucketWhere({
                        keys,
                        /** No bucket is longer than a day, so no point's buckets start before this. */
                        startAt: alignDown({
                            at: startAt,
                            periodMs: convertDuration(
                                {
                                    days: 1,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds,
                        }),
                        endAt,
                    }),
                ),
                prismaClient.apiKey.findMany({
                    where: {
                        OR: buildKeyFilter(keys),
                    },
                    select: {
                        sourceId: true,
                        apiKeyId: true,
                        name: true,
                        hint: true,
                    },
                }),
                readSyncStates(keys.map((key) => key.sourceId)),
            ]);
            /** Points can't be closer together than the widest bucket under them. */
            const periodSeconds = selectPeriodSeconds({
                rangeMs: endAt - startAt,
                minPeriodSeconds: rows.reduce(
                    (widest, row) => Math.max(widest, (row.endAt - row.startAt) / 1000),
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
            const rowsByPoint = groupArrayBy(
                rows.filter((row) => row.startAt >= firstAt),
                (row) => {
                    return toPointKey({
                        ...row,
                        at: alignDown({
                            at: row.startAt,
                            periodMs,
                        }),
                    });
                },
            );
            const latestBucketStartsBySource = new Map<string, Map<string, number>>();
            rows.forEach(({sourceId, apiKeyId, startAt: bucketStartAt}) => {
                const latestBucketStarts = getOrSetFromMap(
                    latestBucketStartsBySource,
                    sourceId,
                    () => new Map<string, number>(),
                );
                latestBucketStarts.set(
                    apiKeyId,
                    Math.max(latestBucketStarts.get(apiKeyId) ?? bucketStartAt, bucketStartAt),
                );
            });
            const refreshTimes = keys.map((key) => {
                return syncStates.find((syncState) => syncState.sourceId === key.sourceId)
                    ?.dataRefreshedAt;
            });
            const knownRefreshTimes = refreshTimes.filter((at) => at != undefined);

            return {
                series: keys.map((key) => {
                    const apiKey = apiKeys.find((entry) => {
                        return entry.sourceId === key.sourceId && entry.apiKeyId === key.apiKeyId;
                    });
                    const syncState = syncStates.find((entry) => entry.sourceId === key.sourceId);
                    const knownThrough = Math.min(
                        endAt,
                        syncState?.dataRefreshedAt ?? syncState?.syncedAt ?? startAt,
                    );
                    const latestBucketStart = latestBucketStartsBySource
                        .get(key.sourceId)
                        ?.get(key.apiKeyId);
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
                        label: apiKey?.name || apiKey?.hint || key.apiKeyId,
                        points: createArray(
                            Math.max(0, Math.ceil((fillEndAt - firstAt) / periodMs)),
                            (index) => {
                                const at = firstAt + index * periodMs;
                                return {
                                    at,
                                    value: (
                                        rowsByPoint[
                                            toPointKey({
                                                ...key,
                                                at,
                                            })
                                        ] || []
                                    ).reduce((sum, row) => sum + row.value, 0),
                                };
                            },
                        ),
                    };
                }),
                format: keyUsageMeasures[measure].format,
                periodSeconds,
                dataRefreshedAt:
                    knownRefreshTimes.length && knownRefreshTimes.length === refreshTimes.length
                        ? Math.min(...knownRefreshTimes)
                        : undefined,
            };
        },
    };
}
