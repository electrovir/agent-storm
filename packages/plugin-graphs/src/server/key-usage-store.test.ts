import {assert} from '@augment-vir/assert';
import {awaitedForEach, createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {startPerfTrace} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {ChartAxis, KeyUsageMeasure, MetricValueFormat} from '../graphs-api.js';
import {withKeyUsageStore} from './key-usage-store.mock.js';

const hourMs = convertDuration(
    {
        hours: 1,
    },
    {
        milliseconds: true,
    },
).milliseconds;
const startAt = Date.UTC(2026, 10, 1);
const keyRef = {
    sourceId: 'source-1',
    apiKeyId: 'key-1',
};

function buildUsageRow({hour, inputTokens}: Readonly<{hour: number; inputTokens: number}>) {
    return {
        apiKeyId: keyRef.apiKeyId,
        startAt: startAt + hour * hourMs,
        endAt: startAt + (hour + 1) * hourMs,
        inputTokens,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 1,
    };
}

describe('createKeyUsageStore', () => {
    it('returns empty sync state without querying SQLite when no sources are requested', async () => {
        await withKeyUsageStore(async (store) => {
            await startPerfTrace(async ({spans}) => {
                const {bySource, dataRefreshedAt} = await store.readSyncStates([]);
                assert.deepEquals(
                    {
                        sourceIds: [...bySource.keys()],
                        dataRefreshedAt,
                        queries: spans.map(({name}) => name),
                    },
                    {
                        sourceIds: [],
                        dataRefreshedAt: undefined,
                        queries: [],
                    },
                );
            });
        });
    });

    it('shares only pending sync state reads for the same source set', async () => {
        await withKeyUsageStore(async (store) => {
            const missingSourceId = 'missing-source';
            const sourceIds = [
                keyRef.sourceId,
                missingSourceId,
            ];
            await store.saveSyncState({
                sourceId: keyRef.sourceId,
                changes: {
                    syncedAt: startAt,
                    dataRefreshedAt: startAt,
                },
            });

            const [
                states,
                reordered,
                missing,
            ] = await Promise.all([
                store.readSyncStates(sourceIds),
                store.readSyncStates([
                    missingSourceId,
                    keyRef.sourceId,
                    keyRef.sourceId,
                ]),
                store.readSyncStates([missingSourceId]),
            ]);
            assert.strictEquals(states, reordered);
            assert.deepEquals([...states.bySource.keys()], [keyRef.sourceId]);
            assert.isUndefined(states.dataRefreshedAt);
            assert.deepEquals([...missing.bySource.keys()], []);
            assert.notStrictEquals(await store.readSyncStates(sourceIds), states);
        });
    });

    it('shares pending bucket and label reads across panel key orderings and ranges', async () => {
        await withKeyUsageStore(async (store) => {
            const sameSourceKey = {
                ...keyRef,
                apiKeyId: 'key-2',
            };
            const otherSourceKey = {
                sourceId: 'source-2',
                apiKeyId: 'key-3',
            };
            const keys = [
                keyRef,
                sameSourceKey,
                otherSourceKey,
            ];
            const endAt = startAt + 2 * hourMs;
            await store.replaceKeyUsage({
                sourceId: keyRef.sourceId,
                startAt,
                endAt,
                usage: [
                    buildUsageRow({
                        hour: 0,
                        inputTokens: 4,
                    }),
                    buildUsageRow({
                        hour: 1,
                        inputTokens: 8,
                    }),
                ],
                costs: [],
            });
            const panelRequests = [
                {
                    keys,
                    startAt,
                },
                {
                    keys: [
                        otherSourceKey,
                        sameSourceKey,
                        keyRef,
                        sameSourceKey,
                    ],
                    startAt,
                },
                {
                    keys,
                    startAt: startAt + hourMs,
                },
            ];

            await startPerfTrace(async ({spans}) => {
                const panels = await Promise.all(
                    panelRequests.map((request) => {
                        return store.readKeyUsageSeries({
                            ...request,
                            measure: KeyUsageMeasure.Tokens,
                            endAt,
                        });
                    }),
                );
                assert.deepEquals(
                    {
                        labels: panels.map(({series}) => series.map(({label}) => label)),
                        values: panels.map(({series}) => {
                            return series
                                .find(({label}) => label === keyRef.apiKeyId)
                                ?.points.map(({value}) => value);
                        }),
                        queries: spans.map(({name}) => name).toSorted(),
                    },
                    {
                        labels: panelRequests.map(({keys}) => keys.map(({apiKeyId}) => apiKeyId)),
                        values: [
                            [
                                5,
                                9,
                            ],
                            [
                                5,
                                9,
                            ],
                            [9],
                        ],
                        queries: [
                            'sqlite SELECT ApiKey',
                            'sqlite SELECT KeyUsageBucket',
                            'sqlite SELECT SourceSyncState',
                        ],
                    },
                );
            });
        });
    });

    it('zero-fills each series until its usage is known', async () => {
        await withKeyUsageStore(async (store) => {
            await store.saveApiKeys({
                sourceId: keyRef.sourceId,
                apiKeys: [
                    {
                        apiKeyId: keyRef.apiKeyId,
                        name: 'Build bot',
                        hint: null,
                        isActive: true,
                    },
                ],
            });
            await store.replaceKeyUsage({
                sourceId: keyRef.sourceId,
                startAt,
                endAt: startAt + 6 * hourMs,
                usage: [
                    buildUsageRow({
                        hour: 1,
                        inputTokens: 9,
                    }),
                ],
                costs: [],
            });
            await store.saveSyncState({
                sourceId: keyRef.sourceId,
                changes: {
                    syncedAt: startAt + 6 * hourMs,
                    dataRefreshedAt: startAt + 3 * hourMs,
                },
            });
            assert.deepEquals(
                await store.readKeyUsageSeries({
                    keys: [
                        keyRef,
                    ],
                    measure: KeyUsageMeasure.Tokens,
                    startAt,
                    endAt: startAt + 6 * hourMs,
                }),
                {
                    series: [
                        {
                            label: 'Build bot',
                            points: [
                                {
                                    at: startAt,
                                    value: 0,
                                },
                                {
                                    at: startAt + hourMs,
                                    value: 10,
                                },
                                {
                                    at: startAt + 2 * hourMs,
                                    value: 0,
                                },
                            ],
                            axis: ChartAxis.Left,
                        },
                    ],
                    format: MetricValueFormat.Number,
                    periodSeconds: 3600,
                    dataRefreshedAt: startAt + 3 * hourMs,
                },
            );
        });
    });
    it('reads large selections in panel order without mixing keys across sources', async () => {
        await withKeyUsageStore(async (store) => {
            const otherKeyRef = {
                sourceId: 'source-2',
                apiKeyId: 'key-2',
            };
            const endAt = startAt + hourMs;
            const usageRow = buildUsageRow({
                hour: 0,
                inputTokens: 4,
            });
            await store.replaceKeyUsage({
                sourceId: keyRef.sourceId,
                startAt,
                endAt,
                usage: [
                    usageRow,
                ],
                costs: [],
            });
            await store.replaceKeyUsage({
                sourceId: otherKeyRef.sourceId,
                startAt,
                endAt,
                usage: [
                    {
                        ...usageRow,
                        apiKeyId: otherKeyRef.apiKeyId,
                        inputTokens: 7,
                        endAt: startAt + 3 * hourMs,
                    },
                    {
                        ...usageRow,
                        endAt: startAt + 24 * hourMs,
                    },
                ],
                costs: [],
            });
            const keys = [
                keyRef,
                ...createArray(1024, (index) => {
                    return {
                        sourceId: keyRef.sourceId,
                        apiKeyId: `unlisted-key-${index}`,
                    };
                }),
                otherKeyRef,
                keyRef,
            ];
            const firstSeries = {
                label: keyRef.apiKeyId,
                points: [
                    {
                        at: startAt,
                        value: 5,
                    },
                ],
                axis: ChartAxis.Left,
            };
            await awaitedForEach(
                [
                    [
                        ...keys.slice(0, 994),
                        otherKeyRef,
                        keyRef,
                    ],
                    keys,
                ],
                async (panelKeys) => {
                    await startPerfTrace(async ({spans}) => {
                        const usage = await store.readKeyUsageSeries({
                            keys: panelKeys,
                            measure: KeyUsageMeasure.Tokens,
                            startAt,
                            endAt,
                        });
                        assert.isLengthExactly(usage.series, panelKeys.length);
                        assert.strictEquals(usage.periodSeconds, 21_600);
                        assert.deepEquals(
                            [
                                usage.series.at(0),
                                ...usage.series.slice(-2),
                            ],
                            [
                                firstSeries,
                                {
                                    label: otherKeyRef.apiKeyId,
                                    points: [
                                        {
                                            at: startAt,
                                            value: 8,
                                        },
                                    ],
                                    axis: ChartAxis.Left,
                                },
                                firstSeries,
                            ],
                        );
                        assert.deepEquals(spans.map(({name}) => name).toSorted(), [
                            'sqlite SELECT ApiKey',
                            'sqlite SELECT ApiKey',
                            'sqlite SELECT KeyUsageBucket',
                            'sqlite SELECT KeyUsageBucket',
                            'sqlite SELECT SourceSyncState',
                        ]);
                    });
                },
            );
        });
    });
    it('reads selections with a different source for each key', async () => {
        await withKeyUsageStore(async (store) => {
            const keys = createArray(501, (index) => {
                return {
                    sourceId: `source-${index}`,
                    apiKeyId: `key-${index}`,
                };
            });
            const usage = await store.readKeyUsageSeries({
                keys,
                measure: KeyUsageMeasure.Tokens,
                startAt,
                endAt: startAt + hourMs,
            });
            assert.deepEquals(
                usage.series.map(({label}) => label),
                keys.map(({apiKeyId}) => apiKeyId),
            );
        });
    });
    it('keeps labels and refresh times scoped to the source', async () => {
        await withKeyUsageStore(async (store) => {
            const keys = [
                keyRef,
                {
                    ...keyRef,
                    sourceId: 'source-2',
                },
            ];
            await awaitedForEach(keys, async ({sourceId, apiKeyId}, index) => {
                await store.saveApiKeys({
                    sourceId,
                    apiKeys: [
                        {
                            apiKeyId,
                            name: index ? '' : 'Primary',
                            hint: index ? 'Secondary' : null,
                            isActive: true,
                        },
                    ],
                });
                await store.saveSyncState({
                    sourceId,
                    changes: {
                        dataRefreshedAt: startAt + (index + 1) * hourMs,
                    },
                });
                await store.replaceKeyUsage({
                    sourceId,
                    startAt,
                    endAt: startAt + 3 * hourMs,
                    usage: [
                        {
                            ...buildUsageRow({
                                hour: 0,
                                inputTokens: 9,
                            }),
                            requests: index + 2,
                        },
                    ],
                    costs: [],
                });
            });
            const usage = await store.readKeyUsageSeries({
                keys: [
                    ...keys,
                    keyRef,
                ],
                measure: KeyUsageMeasure.Requests,
                startAt,
                endAt: startAt + 3 * hourMs,
            });
            assert.deepEquals(
                usage.series.map(({label, points}) => {
                    return {
                        label,
                        values: points.map(({value}) => value),
                    };
                }),
                [
                    {
                        label: 'Primary',
                        values: [2],
                    },
                    {
                        label: 'Secondary',
                        values: [
                            3,
                            0,
                        ],
                    },
                    {
                        label: 'Primary',
                        values: [2],
                    },
                ],
            );
            assert.strictEquals(usage.dataRefreshedAt, startAt + hourMs);
        });
    });
    it('keeps series separate when their IDs contain newlines', async () => {
        await withKeyUsageStore(async (store) => {
            const keys = [
                {
                    sourceId: 'source\nteam',
                    apiKeyId: 'key',
                },
                {
                    sourceId: 'source',
                    apiKeyId: 'team\nkey',
                },
            ];
            const endAt = startAt + hourMs;
            await awaitedForEach(keys, async ({sourceId, apiKeyId}, index) => {
                await store.replaceKeyUsage({
                    sourceId,
                    startAt,
                    endAt,
                    usage: [
                        {
                            ...buildUsageRow({
                                hour: 0,
                                inputTokens: 0,
                            }),
                            apiKeyId,
                            requests: index + 1,
                        },
                    ],
                    costs: [],
                });
            });
            const usage = await store.readKeyUsageSeries({
                keys,
                measure: KeyUsageMeasure.Requests,
                startAt,
                endAt,
            });
            assert.deepEquals(
                usage.series.flatMap((series) => series.points.map((point) => point.value)),
                [
                    1,
                    2,
                ],
            );
        });
    });
    it('replaces only the buckets in the range', async () => {
        await withKeyUsageStore(async (store) => {
            await store.replaceKeyUsage({
                sourceId: keyRef.sourceId,
                startAt,
                endAt: startAt + 4 * hourMs,
                usage: [
                    buildUsageRow({
                        hour: 0,
                        inputTokens: 4,
                    }),
                    buildUsageRow({
                        hour: 2,
                        inputTokens: 4,
                    }),
                ],
                costs: [],
            });
            await store.replaceKeyUsage({
                sourceId: keyRef.sourceId,
                startAt: startAt + 2 * hourMs,
                endAt: startAt + 4 * hourMs,
                usage: [
                    buildUsageRow({
                        hour: 3,
                        inputTokens: 6,
                    }),
                    /** Outside the range, so it is left out. */
                    buildUsageRow({
                        hour: 5,
                        inputTokens: 6,
                    }),
                ],
                costs: [],
            });
            await store.saveSyncState({
                sourceId: keyRef.sourceId,
                changes: {
                    syncedAt: startAt + 6 * hourMs,
                },
            });
            const usage = await store.readKeyUsageSeries({
                keys: [
                    keyRef,
                ],
                measure: KeyUsageMeasure.Requests,
                startAt,
                endAt: startAt + 6 * hourMs,
            });
            assert.deepEquals(
                usage.series.flatMap((series) => series.points.map((point) => point.value)),
                [
                    1,
                    0,
                    0,
                    1,
                    0,
                    0,
                ],
            );
        });
    });
    it('combines hourly costs into wider points', async () => {
        await withKeyUsageStore(async (store) => {
            await store.replaceKeyUsage({
                sourceId: keyRef.sourceId,
                startAt,
                endAt: startAt + 18 * hourMs,
                usage: [],
                costs: [
                    {
                        hour: 5,
                        costUsd: 8,
                    },
                    {
                        hour: 6,
                        costUsd: 1.25,
                    },
                    {
                        hour: 7,
                        costUsd: 2.5,
                    },
                    {
                        hour: 13,
                        costUsd: 4,
                    },
                ].map(({hour, costUsd}) => {
                    return {
                        apiKeyId: keyRef.apiKeyId,
                        startAt: startAt + hour * hourMs,
                        endAt: startAt + (hour + 1) * hourMs,
                        costUsd,
                    };
                }),
            });
            const usage = await store.readKeyUsageSeries({
                keys: [
                    keyRef,
                ],
                measure: KeyUsageMeasure.Cost,
                startAt: startAt + 7 * hourMs,
                endAt:
                    startAt +
                    convertDuration(
                        {
                            days: 16,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
            });
            assert.deepEquals(usage.series, [
                {
                    label: keyRef.apiKeyId,
                    points: [
                        {
                            at: startAt + 6 * hourMs,
                            value: 3.75,
                        },
                        {
                            at: startAt + 12 * hourMs,
                            value: 4,
                        },
                    ],
                    axis: ChartAxis.Left,
                },
            ]);
        });
    });
    it('marks missing keys inactive and skips writes for an unchanged listing', async () => {
        await withKeyUsageStore(async (store) => {
            const apiKey = {
                apiKeyId: 'key-1',
                name: 'Build bot',
                hint: null,
                isActive: true,
            };
            await store.saveApiKeys({
                sourceId: keyRef.sourceId,
                apiKeys: [
                    apiKey,
                    {
                        ...apiKey,
                        apiKeyId: 'key-2',
                        name: 'Deploy bot',
                    },
                ],
            });
            await store.saveApiKeys({
                sourceId: keyRef.sourceId,
                apiKeys: [
                    apiKey,
                ],
            });
            await startPerfTrace(async ({spans}) => {
                await store.saveApiKeys({
                    sourceId: keyRef.sourceId,
                    apiKeys: [
                        {
                            ...apiKey,
                        },
                    ],
                });
                assert.deepEquals(
                    spans.map(({name}) => name),
                    ['sqlite SELECT ApiKey'],
                );
            });
            assert.deepEquals(
                (await store.readApiKeys()).map((entry) => {
                    return [
                        entry.name,
                        entry.isActive,
                    ];
                }),
                [
                    [
                        'Build bot',
                        true,
                    ],
                    [
                        'Deploy bot',
                        false,
                    ],
                ],
            );
        });
    });
});
