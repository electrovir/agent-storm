import {awaitedForEach, extractErrorMessage, log} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {
    alignDown,
    GraphsTimeRange,
    graphsTimeRanges,
    listSyncWindows,
} from '../util/graphs-time.js';
import {type KeyUsageProvider} from './key-usage-provider.js';
import {type createKeyUsageStore} from './key-usage-store.js';

/**
 * Syncs key-usage sources into `store`, one sync per source at a time. A sync first replaces the
 * API keys and the last few days of usage, then once a day re-reads all kept history, newest first,
 * since services revise past usage and a full pass can outlast an app restart.
 */
export function createKeyUsageSync({
    store,
    findSyncTarget,
    onSourcesChanged,
    onUsageSynced,
}: Readonly<{
    store: ReturnType<typeof createKeyUsageStore>;
    /** Undefined once the source is gone, or when it isn't a key-usage source. */
    findSyncTarget: (sourceId: string) => Promise<
        | Readonly<{
              provider: KeyUsageProvider;
              secret: string;
          }>
        | undefined
    >;
    onSourcesChanged: () => void;
    onUsageSynced: (backfillEndAt?: number | undefined) => void;
}>) {
    const syncs = new Map<
        string,
        Readonly<{
            /** Resolves once recent usage is in, or the sync ends without it. */
            recent: Promise<void>;
            /** Never rejects. */
            whole: Promise<void>;
            abortController: AbortController;
        }>
    >();
    const state = {
        isStopped: false,
    };

    async function runSync({
        sourceId,
        signal,
        onRecentSynced,
    }: Readonly<{
        sourceId: string;
        signal: AbortSignal;
        onRecentSynced: () => void;
    }>) {
        const target = await findSyncTarget(sourceId);
        if (!target) {
            return;
        }
        function announce(...callbacks: ReadonlyArray<() => void>) {
            if (!signal.aborted) {
                callbacks.forEach((callback) => callback());
            }
        }
        try {
            signal.throwIfAborted();
            const now = Date.now();
            const dayMs = convertDuration(
                {
                    days: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds;
            const recentStartAt = alignDown({
                at:
                    now -
                    convertDuration(
                        {
                            days: 2,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                periodMs: dayMs,
            });
            const syncState = await store.readSyncState(sourceId);
            signal.throwIfAborted();
            const isFullSyncDue =
                syncState?.fullSyncStartedAt == undefined ||
                now - syncState.fullSyncStartedAt >= dayMs;
            const apiKeys = await target.provider.readApiKeys({
                secret: target.secret,
                signal,
            });
            signal.throwIfAborted();
            await store.saveApiKeys({
                sourceId,
                apiKeys,
            });
            signal.throwIfAborted();
            if (isFullSyncDue) {
                await store.saveSyncState({
                    sourceId,
                    changes: {
                        fullSyncStartedAt: now,
                        fullSyncedFrom: recentStartAt,
                    },
                });
                signal.throwIfAborted();
            }

            const recentUsage = await target.provider.readUsage({
                secret: target.secret,
                startAt: recentStartAt,
                endAt: now,
                signal,
            });
            signal.throwIfAborted();
            await store.replaceKeyUsage({
                sourceId,
                startAt: recentStartAt,
                endAt: now,
                usage: recentUsage.usage,
                costs: recentUsage.costs,
            });
            await store.saveSyncState({
                sourceId,
                changes: {
                    syncedAt: now,
                    dataRefreshedAt: recentUsage.dataRefreshedAt ?? null,
                    problem: null,
                },
            });
            announce(onSourcesChanged, onUsageSynced);
            onRecentSynced();

            await awaitedForEach(
                listSyncWindows({
                    startAt: Math.max(
                        target.provider.earliestStartAt,
                        alignDown({
                            at:
                                now -
                                convertDuration(
                                    graphsTimeRanges[GraphsTimeRange.Last90Days].duration,
                                    {
                                        milliseconds: true,
                                    },
                                ).milliseconds,
                            periodMs: dayMs,
                        }),
                    ),
                    endAt: isFullSyncDue
                        ? recentStartAt
                        : (syncState.fullSyncedFrom ?? recentStartAt),
                    maxWindow: target.provider.maxWindow,
                }),
                async (window) => {
                    signal.throwIfAborted();
                    const usage = await target.provider.readUsage({
                        secret: target.secret,
                        startAt: window.startAt,
                        endAt: window.endAt,
                        signal,
                    });
                    signal.throwIfAborted();
                    await store.replaceKeyUsage({
                        sourceId,
                        startAt: window.startAt,
                        endAt: window.endAt,
                        usage: usage.usage,
                        costs: usage.costs,
                    });
                    await store.saveSyncState({
                        sourceId,
                        changes: {
                            fullSyncedFrom: window.startAt,
                        },
                    });
                    announce(() => onUsageSynced(window.endAt));
                },
            );
        } catch (error) {
            if (signal.aborted) {
                return;
            }
            await store.saveSyncState({
                sourceId,
                changes: {
                    problem: extractErrorMessage(error),
                },
            });
            announce(onSourcesChanged);
        }
    }

    return {
        /**
         * Joins the source's sync in progress, if any, instead of starting another. After
         * {@link stop}, the sync it returns ends without syncing.
         */
        startSync(sourceId: string) {
            const running = syncs.get(sourceId);
            if (running) {
                return running;
            }
            const abortController = new AbortController();
            if (state.isStopped) {
                /** Its database may already be closed. */
                abortController.abort();
            }
            const recent = Promise.withResolvers<void>();
            const sync = {
                recent: recent.promise,
                whole: runSync({
                    sourceId,
                    signal: abortController.signal,
                    onRecentSynced() {
                        recent.resolve();
                    },
                })
                    .catch((error: unknown) => {
                        log.warning(
                            `Graphs failed to sync source '${sourceId}': ${extractErrorMessage(error)}`,
                        );
                    })
                    .finally(() => {
                        recent.resolve();
                        syncs.delete(sourceId);
                    }),
                abortController,
            };
            syncs.set(sourceId, sync);
            return sync;
        },
        /** Stops the source's sync in progress, if any, resolving once it has stopped writing. */
        async cancelSync(sourceId: string) {
            const running = syncs.get(sourceId);
            running?.abortController.abort();
            await running?.whole;
        },
        async stop() {
            state.isStopped = true;
            const running = [
                ...syncs.values(),
            ];
            running.forEach((sync) => sync.abortController.abort());
            await Promise.all(running.map((sync) => sync.whole));
        },
    };
}
