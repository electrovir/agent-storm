import {clientPerfEndpoint, listSlowestEntries, type PerfTiming} from '@agent-storm/common';
import {HttpMethod} from '@rest-vir/api';
import {convertDuration, type AnyDuration} from 'date-vir';
import {fetchApi} from './api-client.js';
import {csrfHeaderName, readCsrfToken} from './auth.js';
import {
    PerfCategory,
    peekPerfWindow,
    recordPerf,
    takePerfWindow,
    type FreezeWatchdogPing,
} from './perf-stats.js';
import {getBackendBaseUrl} from './service-origin.js';

const stallCheckInterval: AnyDuration = {
    milliseconds: 50,
};
/** A quiet window is still sent after this many quiet ones, so slow growth shows in the log. */
const heartbeatWindowCount = 30;
/** Renders in one window past which the window counts as busy even if each render was quick. */
const busyRenderCount = 1000;
/** Entries kept per list in a report, the ones that took the most total time. */
const listedEntryCount = 15;

/** Counts elements inside every shadow root too, which `querySelectorAll` alone skips. */
function countElements(root: Readonly<Document | ShadowRoot>): number /* recursive */ {
    const elements = root.querySelectorAll('*');
    /** Walks the NodeList in place, where spreading it copied every element in the document. */
    let count = elements.length;
    elements.forEach(({shadowRoot}) => {
        if (shadowRoot) {
            count += countElements(shadowRoot);
        }
    });
    return count;
}

const roundedByTiming = new WeakMap<Readonly<PerfTiming>, PerfTiming>();

function roundTiming(timing: Readonly<PerfTiming>): PerfTiming {
    const cached = roundedByTiming.get(timing);
    if (cached) {
        return cached;
    }
    const rounded = {
        ...timing,
        totalMilliseconds: Math.round(timing.totalMilliseconds),
        maxMilliseconds: Math.round(timing.maxMilliseconds),
    };
    roundedByTiming.set(timing, rounded);
    return rounded;
}

const timingMergesByPreviousWindow = new WeakMap<
    ReadonlyArray<Readonly<PerfTiming>>,
    Readonly<{
        previousIndexesByName: ReadonlyMap<string, number>;
        current: ReadonlyArray<Readonly<PerfTiming>>;
        merged: ReadonlyArray<Readonly<PerfTiming>>;
    }>
>();

const combinedTimingsByCurrentRow = new WeakMap<
    Readonly<PerfTiming>,
    Readonly<{
        previous: Readonly<PerfTiming>;
        combined: Readonly<PerfTiming>;
    }>
>();

/** Sums timings with the same name, across the windows they came from. */
function mergeTimings({
    previous,
    current,
}: Readonly<{
    previous: ReadonlyArray<Readonly<PerfTiming>>;
    current: ReadonlyArray<Readonly<PerfTiming>>;
}>) {
    if (!current.length) {
        return previous;
    } else if (!previous.length) {
        return current;
    }
    const cachedMerge = timingMergesByPreviousWindow.get(previous);
    /** The perf window keeps its category snapshot until another sample arrives. */
    if (cachedMerge?.current === current) {
        return cachedMerge.merged;
    }
    const previousIndexesByName =
        cachedMerge?.previousIndexesByName ||
        previous.reduce((indexes, timing, index) => {
            return indexes.set(timing.name, index);
        }, new Map<string, number>());
    const timings = previous.slice();
    current.forEach((timing) => {
        const index = previousIndexesByName.get(timing.name) ?? -1;
        const existing = previous[index];
        if (!existing) {
            timings.push(timing);
            return;
        }
        const cached = combinedTimingsByCurrentRow.get(timing);
        if (cached?.previous === existing) {
            timings[index] = cached.combined;
            return;
        }
        const combined = {
            name: timing.name,
            count: existing.count + timing.count,
            totalMilliseconds: (existing.totalMilliseconds || 0) + timing.totalMilliseconds,
            maxMilliseconds: Math.max(existing.maxMilliseconds || 0, timing.maxMilliseconds),
        };
        combinedTimingsByCurrentRow.set(timing, {
            previous: existing,
            combined,
        });
        timings[index] = combined;
    });
    timingMergesByPreviousWindow.set(previous, {
        previousIndexesByName,
        current,
        merged: timings,
    });
    return timings;
}

/** The sorted result per timings array, so the same array is never sorted twice. */
const slowestByTimings = new WeakMap<ReadonlyArray<Readonly<PerfTiming>>, PerfTiming[]>();
const emptySlowestTimings: PerfTiming[] = [];

function listSlowest(timings: ReadonlyArray<Readonly<PerfTiming>>) {
    if (!timings.length) {
        return emptySlowestTimings;
    }
    /** Runs for each window's reported timings, so the lookup avoids allocating a callback. */
    const cached = slowestByTimings.get(timings);
    if (cached) {
        return cached;
    }
    const slowest = (
        timings.length === 1
            ? timings
            : listSlowestEntries(
                  timings,
                  ({totalMilliseconds}) => totalMilliseconds,
                  listedEntryCount,
              )
    ).map(roundTiming);
    slowestByTimings.set(timings, slowest);
    return slowest;
}

/**
 * Ships the frontend's slow windows to the backend's perf log: main-thread stalls, each element's
 * renders, and each API request's time. The app runs as an installed PWA with no devtools, so this
 * log is the only way to see what a slow window was busy with. Quiet windows are skipped except for
 * a periodic heartbeat. Call once.
 */
export function installClientPerfLog() {
    const stallCheckMilliseconds = convertDuration(stallCheckInterval, {
        milliseconds: true,
    }).milliseconds;
    /** Short enough to feel as lag, long enough to skip ordinary timer jitter. */
    const stallMilliseconds = convertDuration(
        {
            milliseconds: 150,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
    /**
     * A gap this long is the computer sleeping or the window being suspended, not a blocked main
     * thread.
     */
    const suspendedMilliseconds = convertDuration(
        {
            minutes: 1,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
    const slowRenderMilliseconds = convertDuration(
        {
            milliseconds: 50,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
    const slowRequestMilliseconds = convertDuration(
        {
            seconds: 2,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
    const tracking: {
        lastStallCheckAt: number;
        stallCheckTimer: ReturnType<typeof globalThis.setInterval> | undefined;
        windowStartedAt: number;
        quietWindowCount: number;
        /** The last finished window, so a freeze report covers more than the current one. */
        previousRenders: ReadonlyArray<PerfTiming>;
        previousRenderCount: number;
        previousRequests: ReadonlyArray<PerfTiming>;
        sentRenders: ReadonlyArray<PerfTiming> | undefined;
        sentRequests: ReadonlyArray<PerfTiming> | undefined;
    } = {
        lastStallCheckAt: performance.now(),
        stallCheckTimer: undefined,
        windowStartedAt: performance.now(),
        quietWindowCount: 0,
        previousRenders: [],
        previousRenderCount: 0,
        previousRequests: [],
        sentRenders: undefined,
        sentRequests: undefined,
    };
    /**
     * A frozen page can't report anything, so a worker thread, which keeps running, notices when
     * these pings stop and reports the freeze with the activity from the last ping.
     */
    const watchdog = new Worker(new URL('./freeze-watchdog-worker.ts', import.meta.url), {
        type: 'module',
    });

    function pingWatchdog() {
        if (document.visibilityState !== 'visible') {
            tracking.sentRenders = undefined;
            tracking.sentRequests = undefined;
            watchdog.postMessage({
                isVisible: false,
            } satisfies FreezeWatchdogPing);
            return;
        }
        const readCategory = peekPerfWindow();
        const currentRenders = readCategory(PerfCategory.Render);
        const renders = listSlowest(
            mergeTimings({
                previous: tracking.previousRenders,
                current: currentRenders.timings,
            }),
        );
        const requests = listSlowest(
            mergeTimings({
                previous: tracking.previousRequests,
                current: readCategory(PerfCategory.Request).timings,
            }),
        );
        watchdog.postMessage({
            isVisible: true,
            backendUrl: getBackendBaseUrl(),
            csrfHeaderName,
            csrfToken: readCsrfToken(),
            activity: {
                totalRenderCount: tracking.previousRenderCount + currentRenders.count,
                renders: tracking.sentRenders === renders ? undefined : renders,
                requests: tracking.sentRequests === requests ? undefined : requests,
                pageAgeSeconds: Math.round(performance.now() / 1000),
                pageUrl: globalThis.location.href,
            },
        } satisfies FreezeWatchdogPing);
        tracking.sentRenders = renders;
        tracking.sentRequests = requests;
    }

    globalThis.addEventListener('visibilitychange', () => {
        /** Hidden windows have their timers throttled, which would read as stalls. */
        tracking.lastStallCheckAt = performance.now();
        syncStallCheckTimer();
        pingWatchdog();
    });
    globalThis.setInterval(
        pingWatchdog,
        convertDuration(
            {
                seconds: 1,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );

    function syncStallCheckTimer() {
        if (document.visibilityState !== 'visible') {
            globalThis.clearInterval(tracking.stallCheckTimer);
            tracking.stallCheckTimer = undefined;
            return;
        }
        tracking.stallCheckTimer ||= globalThis.setInterval(() => {
            const now = performance.now();
            const blockedMilliseconds = now - tracking.lastStallCheckAt - stallCheckMilliseconds;
            tracking.lastStallCheckAt = now;
            if (
                blockedMilliseconds >= stallMilliseconds &&
                blockedMilliseconds < suspendedMilliseconds &&
                document.visibilityState === 'visible'
            ) {
                recordPerf(
                    {
                        category: PerfCategory.Stall,
                        name: 'main thread',
                    },
                    blockedMilliseconds,
                );
            }
        }, stallCheckMilliseconds);
    }
    syncStallCheckTimer();

    globalThis.setInterval(
        () => {
            const now = performance.now();
            const readCategory = takePerfWindow();
            const stalls = readCategory(PerfCategory.Stall).timings[0];
            const {timings: renders, count: totalRenderCount} = readCategory(PerfCategory.Render);
            const requests = readCategory(PerfCategory.Request).timings;
            tracking.previousRenders = renders;
            tracking.previousRequests = requests;
            tracking.previousRenderCount = totalRenderCount;
            const isSlow =
                !!stalls ||
                totalRenderCount >= busyRenderCount ||
                renders.some((render) => render.maxMilliseconds >= slowRenderMilliseconds) ||
                requests.some((request) => request.maxMilliseconds >= slowRequestMilliseconds);
            const windowMilliseconds = Math.round(now - tracking.windowStartedAt);
            tracking.windowStartedAt = now;
            tracking.quietWindowCount = isSlow ? 0 : tracking.quietWindowCount + 1;
            if (!isSlow && tracking.quietWindowCount < heartbeatWindowCount) {
                return;
            }
            tracking.quietWindowCount = 0;
            void fetchApi(clientPerfEndpoint, HttpMethod.Post, {
                requestData: {
                    windowMilliseconds,
                    stalls: roundTiming(
                        stalls || {
                            name: 'main thread',
                            count: 0,
                            totalMilliseconds: 0,
                            maxMilliseconds: 0,
                        },
                    ),
                    totalRenderCount,
                    renders: listSlowest(renders),
                    requests: listSlowest(requests),
                    domNodeCount: countElements(document),
                    pageAgeSeconds: Math.round(now / 1000),
                    pageUrl: globalThis.location.href,
                },
            }).catch(() => {
                /* a perf report that fails to send has nowhere else to go */
            });
        },
        convertDuration(
            {
                seconds: 10,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
}
