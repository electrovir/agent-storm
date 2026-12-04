import {
    clientDebugLogEndpoint,
    TimedDebugLogEvent,
    type clientDebugLogRequestShape,
    type PerfTiming,
} from '@agent-storm/common';
import {
    hasErrorCode,
    setGhCallLogger,
    startPerfTrace,
    takePerfTrace,
    type PerfTrace,
} from 'agent-storm-util';
import {convertDuration, createUtcIsoString, type AnyDuration} from 'date-vir';
import {type FastifyInstance, type FastifyRequest} from 'fastify';
import {appendFile, mkdir, readdir, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {debugLogDir} from './file-paths.js';
import {loadSettings, readSettingsRevision} from './settings.js';

const logFileDuration = {
    milliseconds: 60 * 60_000,
} as const satisfies AnyDuration;

const pruneInterval = {
    milliseconds: 60 * 60_000,
} as const satisfies AnyDuration;

const tracking: {
    lastPrunedAt: number;
    lastLogTime: Readonly<{atMs: number; isoString: string}> | undefined;
    logFile: Readonly<{hour: number; path: string}> | undefined;
} = {
    lastPrunedAt: 0,
    lastLogTime: undefined,
    logFile: undefined,
};
/** Spans listed per entry, the ones that took the most time. */
const listedSpanCount = 12;

function formatDebugLogTime(atMs: number) {
    if (tracking.lastLogTime?.atMs !== atMs) {
        tracking.lastLogTime = {
            atMs,
            isoString: createUtcIsoString(atMs),
        };
    }
    return tracking.lastLogTime.isoString;
}

/** Deletes debug log files older than a day. Runs at most once an hour; later calls return early. */
export function pruneDebugLogs() {
    const now = Date.now();
    if (now - tracking.lastPrunedAt < pruneInterval.milliseconds) {
        return undefined;
    }
    tracking.lastPrunedAt = now;
    return pruneExpiredDebugLogs(now);
}

async function pruneExpiredDebugLogs(now: number) {
    const maxAgeMilliseconds = convertDuration(
        {
            days: 1,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
    const fileNames = await readdir(debugLogDir).catch(() => []);
    await Promise.all(
        fileNames.map(async (fileName) => {
            const filePath = join(debugLogDir, fileName);
            const stats = await stat(filePath).catch(() => undefined);
            if (stats && now - stats.mtimeMs > maxAgeMilliseconds) {
                await rm(filePath, {
                    force: true,
                });
            }
        }),
    );
}

/**
 * Appends a window's batch of entries to the current hour's file. Failures are swallowed: debug
 * logging that throws would add a second bug to the one being traced.
 */
export async function appendDebugLog({
    windowId,
    pageUrl,
    entries,
}: Readonly<typeof clientDebugLogRequestShape.runtimeType>) {
    try {
        const loggedAt = Date.now();
        const hour = Math.floor(loggedAt / logFileDuration.milliseconds);
        /** One file per hour, so pruning deletes whole files instead of rewriting one. */
        const logFile =
            tracking.logFile?.hour === hour
                ? tracking.logFile
                : {
                      hour,
                      path: join(debugLogDir, `${formatDebugLogTime(loggedAt).slice(0, 13)}.jsonl`),
                  };
        tracking.logFile = logFile;
        const contents = entries
            .map((entry) => {
                return `${JSON.stringify({
                    windowId,
                    pageUrl,
                    ...entry,
                })}\n`;
            })
            .join('');
        try {
            await appendFile(logFile.path, contents);
        } catch (error) {
            if (!hasErrorCode(error, 'ENOENT')) {
                return;
            }
            await mkdir(debugLogDir, {
                recursive: true,
            });
            await appendFile(logFile.path, contents);
        }
        await pruneDebugLogs();
    } catch {
        /* ignore debug log failures */
    }
}

/** The `enableDebugLogs` setting, reread only when the settings file changes. */
const debugLogSetting: {
    revision: number | undefined;
    isEnabledPromise: Promise<boolean>;
} = {
    revision: undefined,
    isEnabledPromise: Promise.resolve(false),
};

async function isDebugLogEnabled() {
    const revision = await readSettingsRevision();
    if (revision !== debugLogSetting.revision) {
        debugLogSetting.revision = revision;
        debugLogSetting.isEnabledPromise = loadSettings().then(
            (settings) => !!settings.enableDebugLogs,
            () => false,
        );
    }
    return await debugLogSetting.isEnabledPromise;
}

/**
 * While the `enableDebugLogs` setting is on, logs which plugin call one `POST /plugins/call` was
 * and how long it took to answer, since the perf log only times that route as a whole.
 */
export async function logPluginCallDebug({
    pluginId,
    call,
    startedAt,
}: Readonly<{
    pluginId: string;
    call: string;
    /** From `Date.now()`. */
    startedAt: number;
}>) {
    /** Taken first, so {@link startRequestDebugLog} doesn't log this request a second time. */
    const trace = takePerfTrace();
    const milliseconds = Date.now() - startedAt;
    if (!(await isDebugLogEnabled())) {
        return;
    }
    await appendDebugLog({
        windowId: 'server',
        pageUrl: '',
        entries: [
            {
                at: formatDebugLogTime(Date.now()),
                event: TimedDebugLogEvent.PluginCall,
                details: {
                    pluginId,
                    call,
                    milliseconds,
                    ...summarizePerfTrace(trace),
                },
            },
        ],
    });
}

function roundTiming(timing: Readonly<PerfTiming>): PerfTiming {
    return {
        ...timing,
        totalMilliseconds: Math.round(timing.totalMilliseconds),
        maxMilliseconds: Math.round(timing.maxMilliseconds),
    };
}

/**
 * What a request's time went to: each span name's summed time, and the slowest spans with when they
 * started. Spans that ran at once overlap, so the totals can add up past the request's time.
 */
function summarizePerfTrace(trace: Readonly<PerfTrace> | undefined) {
    if (!trace?.spans.length) {
        return {};
    }
    const totals = trace.spans.reduce((summed, span) => {
        const existing = summed.get(span.name);
        return summed.set(span.name, {
            name: span.name,
            count: (existing?.count || 0) + 1,
            totalMilliseconds: (existing?.totalMilliseconds || 0) + span.milliseconds,
            maxMilliseconds: Math.max(existing?.maxMilliseconds || 0, span.milliseconds),
        });
    }, new Map<string, PerfTiming>());
    return {
        spanCount: trace.spans.length + trace.droppedSpanCount,
        spanTotals: [
            ...totals.values(),
        ]
            .toSorted((first, second) => second.totalMilliseconds - first.totalMilliseconds)
            .slice(0, listedSpanCount)
            .map(roundTiming),
        slowestSpans: trace.spans
            .toSorted((first, second) => second.milliseconds - first.milliseconds)
            .slice(0, listedSpanCount)
            .map((span) => {
                return {
                    name: span.name,
                    startMilliseconds: Math.round(span.startMilliseconds),
                    milliseconds: Math.round(span.milliseconds),
                    ...(span.isFailed
                        ? {
                              isFailed: true,
                          }
                        : {}),
                };
            }),
    };
}

/**
 * Over HTTP/2, Fastify runs `onResponse` outside the request's async context, so
 * {@link startRequestDebugLog} can't find the request's trace through it.
 */
const requestTraces = new WeakMap<FastifyRequest, PerfTrace>();

/**
 * Logs request timing and trace spans while `enableDebugLogs` is on. {@link logPluginCallDebug}
 * names each plugin call in its log entry. Call before the API attaches to cover its routes.
 */
export function startRequestDebugLog(server: Readonly<Pick<FastifyInstance, 'addHook'>>) {
    server.addHook('onRequest', (request, reply, done) => {
        /**
         * A WebSocket's request lasts as long as the socket, which isn't request time. Logging the
         * debug log's own requests would log a request for every batch it writes.
         */
        if (request.headers.upgrade || request.routeOptions.url === clientDebugLogEndpoint.path) {
            done();
            return;
        }
        /** `done` runs inside the trace so the route's handler and its async work inherit it. */
        isDebugLogEnabled().then(
            (isEnabled) => {
                if (isEnabled) {
                    startPerfTrace((trace) => {
                        requestTraces.set(request, trace);
                        done();
                    });
                } else {
                    done();
                }
            },
            () => done(),
        );
    });
    server.addHook('onResponse', (request, reply, done) => {
        const trace = requestTraces.get(request);
        if (trace && takePerfTrace(trace)) {
            void appendDebugLog({
                windowId: 'server',
                pageUrl: '',
                entries: [
                    {
                        at: formatDebugLogTime(Date.now()),
                        event: TimedDebugLogEvent.Request,
                        details: {
                            name: `${request.method} ${request.routeOptions.url || request.url.split('?')[0]}`,
                            milliseconds: Math.round(reply.elapsedTime),
                            ...summarizePerfTrace(trace),
                        },
                    },
                ],
            });
        }
        done();
    });
}

/**
 * While the `enableDebugLogs` setting is on, logs every `gh` call with the rate-limit points it
 * spent, so the debug log shows what drains GitHub's budget.
 */
export function startGhCallDebugLog() {
    setGhCallLogger({
        isEnabled: isDebugLogEnabled,
        async log({args, ...call}) {
            await appendDebugLog({
                windowId: 'server',
                pageUrl: '',
                entries: [
                    {
                        at: formatDebugLogTime(Date.now()),
                        event: 'gh-call',
                        details: {
                            ...call,
                            /** Long GraphQL queries collapsed so an entry stays one readable line. */
                            args: args.map((arg) => arg.replaceAll(/\s+/g, ' ').slice(0, 400)),
                        },
                    },
                ],
            });
        },
    });
}
