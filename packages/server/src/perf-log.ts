import {
    createLogTimestampFormatter,
    listSlowestEntries,
    type PerfTiming,
} from '@agent-storm/common';
import {PromiseQueue, type SelectFrom} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {type FastifyInstance, type FastifyRequest} from 'fastify';
import {appendFile, rename, stat} from 'node:fs/promises';
import {monitorEventLoopDelay, performance} from 'node:perf_hooks';
import {perfLogPath} from './file-paths.js';

/** Past this size the log is moved to a `.old` copy, so a long session can't fill the disk. */
const maxLogBytes = 20_000_000;
/** A quiet window is still written after this many quiet ones, so slow growth shows in the log. */
const heartbeatWindowCount = 30;
/** Entries kept per list in a window, the ones that took the most total time. */
const listedEntryCount = 15;

const perfLogWrites = new PromiseQueue();
const formatPerfLogTime = createLogTimestampFormatter();

const slowRequestThreshold = {
    milliseconds: 2000,
} as const satisfies AnyDuration;

function hasSlowRequest(timings: Iterable<Readonly<PerfTiming>>) {
    for (const timing of timings) {
        if (timing.maxMilliseconds >= slowRequestThreshold.milliseconds) {
            return true;
        }
    }
    return false;
}

/**
 * Appends one JSON line to the perf log. Failures are swallowed: perf logging that itself throws
 * would add an error to whatever slowdown it was recording.
 */
export function appendPerfLog(entry: Readonly<Record<string, unknown>>) {
    return perfLogWrites
        .add(async () => {
            const size = (await stat(perfLogPath).catch(() => undefined))?.size || 0;
            if (size > maxLogBytes) {
                await rename(perfLogPath, `${perfLogPath}.old`);
            }
            await appendFile(
                perfLogPath,
                `${JSON.stringify({
                    at: formatPerfLogTime(Date.now()),
                    ...entry,
                })}\n`,
            );
        })
        .catch(() => undefined);
}

/**
 * Writes the server's slow windows to the perf log: how long the event loop was blocked and how
 * long each route's requests took. Quiet windows are skipped except for a periodic heartbeat with
 * memory use. Call before the server starts listening, so the request hook covers every route.
 */
export function startServerPerfLog(server: Readonly<SelectFrom<FastifyInstance, {addHook: true}>>) {
    const eventLoopDelay = monitorEventLoopDelay({
        resolution: 20,
    });
    eventLoopDelay.enable();
    /**
     * Mutated in place: every request records into it, and copying it per request would add load to
     * the server being measured.
     */
    const requestTimings = new Map<string, PerfTiming>();
    const requestTimingsByRoute = new WeakMap<
        FastifyRequest['routeOptions']['config'],
        Readonly<{
            method: string;
            url: string;
            windowNumber: number;
            timing: PerfTiming;
        }>
    >();
    const tracking = {
        windowStartedAt: performance.now(),
        windowNumber: 0,
        quietWindowCount: 0,
    };
    const slowEventLoopMilliseconds = convertDuration(
        {
            milliseconds: 150,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;

    server.addHook('onResponse', (request, reply, done) => {
        /** A WebSocket's request lasts as long as the socket, which isn't request time. */
        if (request.headers.upgrade) {
            done();
            return;
        }
        const {config, url} = request.routeOptions;
        const method = request.method;
        /** Fastify returns fresh route options around the same registered config. */
        const cached = url ? requestTimingsByRoute.get(config) : undefined;
        const matchingRoute = cached?.method === method && cached.url === url ? cached : undefined;
        const name = matchingRoute?.timing.name || `${method} ${url || request.url.split('?')[0]}`;
        const existing =
            matchingRoute?.windowNumber === tracking.windowNumber
                ? matchingRoute.timing
                : requestTimings.get(name);
        const elapsedMilliseconds = reply.elapsedTime;
        const timing = existing || {
            name,
            count: 0,
            totalMilliseconds: 0,
            maxMilliseconds: 0,
        };
        /** Updates the stored timing in place, so a request allocates no new timing object. */
        timing.count++;
        timing.totalMilliseconds = (timing.totalMilliseconds || 0) + elapsedMilliseconds;
        timing.maxMilliseconds = Math.max(timing.maxMilliseconds || 0, elapsedMilliseconds);
        if (!existing) {
            requestTimings.set(name, timing);
        }
        if (url && matchingRoute?.timing !== timing) {
            requestTimingsByRoute.set(config, {
                method,
                url,
                windowNumber: tracking.windowNumber,
                timing,
            });
        }
        done();
    });

    setInterval(
        () => {
            const now = performance.now();
            /** The histogram is in nanoseconds. */
            const maxMilliseconds = Math.round(eventLoopDelay.max / 1_000_000);
            const isSlow =
                maxMilliseconds >= slowEventLoopMilliseconds ||
                hasSlowRequest(requestTimings.values());
            const windowMilliseconds = Math.round(now - tracking.windowStartedAt);
            tracking.windowStartedAt = now;
            tracking.windowNumber++;
            tracking.quietWindowCount = isSlow ? 0 : tracking.quietWindowCount + 1;
            const shouldLog = isSlow || tracking.quietWindowCount >= heartbeatWindowCount;
            const eventLoop = shouldLog
                ? {
                      maxMilliseconds,
                      p99Milliseconds: Math.round(eventLoopDelay.percentile(99) / 1_000_000),
                      meanMilliseconds: Math.round(eventLoopDelay.mean / 1_000_000),
                  }
                : undefined;
            eventLoopDelay.reset();
            if (!eventLoop) {
                requestTimings.clear();
                return;
            }
            const requests = listSlowestEntries(
                requestTimings.values(),
                ({totalMilliseconds}) => totalMilliseconds,
                listedEntryCount,
            );
            requestTimings.clear();
            tracking.quietWindowCount = 0;
            const memory = process.memoryUsage();
            void appendPerfLog({
                side: 'server',
                event: 'window',
                windowMilliseconds,
                eventLoop,
                requests: requests.map((timing) => {
                    return {
                        ...timing,
                        totalMilliseconds: Math.round(timing.totalMilliseconds),
                        maxMilliseconds: Math.round(timing.maxMilliseconds),
                    };
                }),
                rssMegabytes: Math.round(memory.rss / 1_000_000),
                heapUsedMegabytes: Math.round(memory.heapUsed / 1_000_000),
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
    ).unref();
}

/** Logs how long this process took from launch until it served requests. */
export async function logServerStartup() {
    await appendPerfLog({
        side: 'server',
        event: 'startup',
        startupMilliseconds: Math.round(performance.now()),
    });
}
