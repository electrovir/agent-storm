import {assert, assertWrap} from '@augment-vir/assert';
import {omitObjectKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {alignDown} from '../util/graphs-time.js';
import {type KeyUsageProvider} from './key-usage-provider.js';
import {withKeyUsageStore} from './key-usage-store.mock.js';
import {createKeyUsageSync} from './key-usage-sync.js';

const sourceId = 'source-1';

/** A provider that reports one bucket at the start of every range it's asked for. */
function createFakeProvider({
    failure,
}: Readonly<{
    failure: string | undefined;
}>) {
    const calls: {
        apiKeyReads: number;
        usageRanges: {
            startAt: number;
            endAt: number;
        }[];
    } = {
        apiKeyReads: 0,
        usageRanges: [],
    };
    const provider: KeyUsageProvider = {
        earliestStartAt: 0,
        maxWindow: {
            days: 31,
        },
        readApiKeys() {
            calls.apiKeyReads++;
            return Promise.resolve([
                {
                    apiKeyId: 'key-1',
                    name: 'Build bot',
                    hint: null,
                    isActive: true,
                },
            ]);
        },
        readUsage({startAt, endAt}) {
            calls.usageRanges.push({
                startAt,
                endAt,
            });
            if (failure) {
                return Promise.reject(new Error(failure));
            }
            return Promise.resolve({
                usage: [
                    {
                        apiKeyId: 'key-1',
                        startAt,
                        endAt: startAt + 1000,
                        inputTokens: 1,
                        outputTokens: 1,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                        requests: 1,
                    },
                ],
                costs: [],
                dataRefreshedAt: undefined,
            });
        },
    };
    return {
        provider,
        calls,
    };
}

function trackSyncChanges() {
    const changes: string[] = [];
    const backfillEnds: number[] = [];
    return {
        changes,
        backfillEnds,
        listeners: {
            onSourcesChanged() {
                changes.push('sourcesChanged');
            },
            onUsageSynced(backfillEndAt?: number | undefined) {
                changes.push('keyUsageSynced');
                if (backfillEndAt != undefined) {
                    backfillEnds.push(backfillEndAt);
                }
            },
        },
    };
}

describe(createKeyUsageSync.name, () => {
    it('backfills kept history once, then only syncs recent usage', async () => {
        await withKeyUsageStore(async (store) => {
            const {provider, calls} = createFakeProvider({
                failure: undefined,
            });
            const {changes, backfillEnds, listeners} = trackSyncChanges();
            const sync = createKeyUsageSync({
                store,
                findSyncTarget() {
                    return Promise.resolve({
                        provider,
                        secret: 'test-secret',
                    });
                },
                ...listeners,
            });
            await sync.startSync(sourceId).whole;
            await sync.startSync(sourceId).whole;

            const dayMs = convertDuration(
                {
                    days: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds;
            const keptFrom = alignDown({
                at: Date.now() - 90 * dayMs,
                periodMs: dayMs,
            });
            /** The recent sync, three windows back to the 90-day mark, then the next recent sync. */
            assert.deepEquals(
                {
                    apiKeyReads: calls.apiKeyReads,
                    usageReadCount: calls.usageRanges.length,
                    oldestRead: Math.min(...calls.usageRanges.map((range) => range.startAt)),
                    changes,
                    backfillEnds,
                },
                {
                    apiKeyReads: 2,
                    usageReadCount: 5,
                    oldestRead: keptFrom,
                    changes: [
                        'sourcesChanged',
                        'keyUsageSynced',
                        'keyUsageSynced',
                        'keyUsageSynced',
                        'keyUsageSynced',
                        'sourcesChanged',
                        'keyUsageSynced',
                    ],
                    backfillEnds: calls.usageRanges.slice(1, -1).map(({endAt}) => endAt),
                },
            );
            assert.deepEquals(
                omitObjectKeys(assertWrap.isDefined(await store.readSyncState(sourceId)), [
                    'syncedAt',
                    'fullSyncStartedAt',
                ]),
                {
                    sourceId,
                    fullSyncedFrom: keptFrom,
                    dataRefreshedAt: null,
                    problem: null,
                },
            );
        });
    });
    it('records a failed sync as the source problem', async () => {
        await withKeyUsageStore(async (store) => {
            const {provider} = createFakeProvider({
                failure: 'Invalid admin key.',
            });
            const {changes, listeners} = trackSyncChanges();
            const sync = createKeyUsageSync({
                store,
                findSyncTarget() {
                    return Promise.resolve({
                        provider,
                        secret: 'test-secret',
                    });
                },
                ...listeners,
            });
            await sync.startSync(sourceId).whole;
            assert.deepEquals(
                {
                    problem: (await store.readSyncState(sourceId))?.problem,
                    changes,
                },
                {
                    problem: 'Invalid admin key.',
                    changes: [
                        'sourcesChanged',
                    ],
                },
            );
        });
    });
    it('keeps the previous sync state when a canceled read finishes', async () => {
        await withKeyUsageStore(async (store) => {
            const syncedAt = Date.now();
            await store.saveSyncState({
                sourceId,
                changes: {
                    syncedAt,
                    fullSyncStartedAt: syncedAt,
                    fullSyncedFrom: 0,
                },
            });
            const previousState = await store.readSyncState(sourceId);
            const started = Promise.withResolvers<AbortSignal | undefined>();
            const usage =
                Promise.withResolvers<Awaited<ReturnType<KeyUsageProvider['readUsage']>>>();
            const {provider} = createFakeProvider({
                failure: undefined,
            });
            const {changes, listeners} = trackSyncChanges();
            const sync = createKeyUsageSync({
                store,
                findSyncTarget() {
                    return Promise.resolve({
                        provider: {
                            ...provider,
                            readUsage({signal}) {
                                started.resolve(signal);
                                return usage.promise;
                            },
                        } satisfies KeyUsageProvider,
                        secret: 'test-secret',
                    });
                },
                ...listeners,
            });
            sync.startSync(sourceId);
            const signal = await started.promise;
            const canceled = sync.cancelSync(sourceId);
            usage.resolve({
                usage: [],
                costs: [],
                dataRefreshedAt: syncedAt,
            });
            await canceled;
            assert.isTrue(signal?.aborted);
            assert.deepEquals(await store.readSyncState(sourceId), previousState);
            assert.isLengthExactly(changes, 0);
        });
    });
});
