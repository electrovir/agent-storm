import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {KeyUsageMeasure, MetricValueFormat} from '../metrics-api.js';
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
                        },
                    ],
                    format: MetricValueFormat.Number,
                    periodSeconds: 3600,
                    dataRefreshedAt: startAt + 3 * hourMs,
                },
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
    it('marks keys missing from a sync inactive', async () => {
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
