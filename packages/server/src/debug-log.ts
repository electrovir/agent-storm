import {
    clientDebugLogEndpoint,
    createLogTimestampFormatter,
    listSlowestEntries,
    TimedDebugLogEvent,
    type clientDebugLogRequestShape,
    type PerfTiming,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {
    hasErrorCode,
    setGhCallLogger,
    startPerfTrace,
    takePerfTrace,
    type PerfSpan,
    type PerfTrace,
} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {type FastifyInstance, type FastifyRequest} from 'fastify';
import {appendFile, mkdir, open, readdir, rm, stat, type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import {debugLogDir} from './file-paths.js';
import {loadSettings, readSettingsRevision} from './settings.js';

const logFileDuration = {
    milliseconds: 60 * 60_000,
} as const satisfies AnyDuration;

const pruneInterval = {
    milliseconds: 60 * 60_000,
} as const satisfies AnyDuration;

const formatDebugLogTime = createLogTimestampFormatter();
const maxCombinedAppendLength = 256 * 1024;

const tracking: {
    lastPrunedAt: number;
    logFile: Readonly<{hour: number; path: string}> | undefined;
    /** Shared across queued writes to the same log file, then closed when the queue drains. */
    openFile: Readonly<{path: string; handle: FileHandle}> | undefined;
    /** Node appends large batches in chunks, so overlapping writes can break a JSON line. */
    pendingWrite:
        | {
              promise: Promise<void>;
              /** Other uploads to this path can join until the append starts. */
              waitingBatch: {path: string; contents: string} | undefined;
          }
        | undefined;
} = {
    lastPrunedAt: 0,
    logFile: undefined,
    openFile: undefined,
    pendingWrite: undefined,
};
/** Spans listed per entry, the ones that took the most time. */
const listedSpanCount = 12;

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
                }).catch(() => undefined);
            }
        }),
    );
}

function closeDebugLogFile() {
    const openFile = tracking.openFile;
    tracking.openFile = undefined;
    return openFile?.handle.close().catch(() => undefined);
}

async function openDebugLogFile(path: string) {
    if (tracking.openFile) {
        await closeDebugLogFile();
    }
    const handle = await open(path, 'a').catch(async (error: unknown) => {
        if (!hasErrorCode(error, 'ENOENT')) {
            throw error;
        }
        await mkdir(debugLogDir, {
            recursive: true,
        });
        return await open(path, 'a');
    });
    tracking.openFile = {
        path,
        handle,
    };
    return handle;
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
        /** Concatenates as it goes, without an intermediate array of per-entry lines. */
        const contents = entries.reduce((batch, entry) => {
            return `${batch}${JSON.stringify({
                windowId,
                pageUrl,
                ...entry,
            })}\n`;
        }, '');
        const previousWrite = tracking.pendingWrite;
        if (
            previousWrite?.waitingBatch?.path === logFile.path &&
            previousWrite.waitingBatch.contents.length + contents.length <= maxCombinedAppendLength
        ) {
            previousWrite.waitingBatch.contents += contents;
            await previousWrite.promise;
            return;
        }
        const batch = {
            path: logFile.path,
            contents,
        };
        async function writeBatch() {
            if (tracking.pendingWrite?.waitingBatch === batch) {
                tracking.pendingWrite.waitingBatch = undefined;
            }
            const handle =
                tracking.openFile?.path === batch.path
                    ? tracking.openFile.handle
                    : await openDebugLogFile(batch.path);
            try {
                await appendFile(handle, batch.contents);
            } catch (error) {
                await closeDebugLogFile();
                throw error;
            }
        }
        const nextWrite = {
            promise: previousWrite
                ? previousWrite.promise.then(writeBatch, writeBatch)
                : writeBatch(),
            waitingBatch: previousWrite ? batch : undefined,
        };
        tracking.pendingWrite = nextWrite;
        try {
            await nextWrite.promise;
        } finally {
            if (tracking.pendingWrite === nextWrite) {
                tracking.pendingWrite = undefined;
                void closeDebugLogFile();
            }
        }
        void pruneDebugLogs()?.catch(() => undefined);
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

const debugLogEnabledByRevisionRead = new WeakMap<
    ReturnType<typeof readSettingsRevision>,
    Promise<boolean>
>();

function isDebugLogEnabled() {
    const revisionRead = readSettingsRevision();
    const cached = debugLogEnabledByRevisionRead.get(revisionRead);
    if (cached) {
        return cached;
    }
    const enabled = revisionRead.then((revision) => {
        if (revision !== debugLogSetting.revision) {
            debugLogSetting.revision = revision;
            debugLogSetting.isEnabledPromise = loadSettings().then(
                (settings) => !!settings.enableDebugLogs,
                () => false,
            );
        }
        return debugLogSetting.isEnabledPromise;
    });
    debugLogEnabledByRevisionRead.set(revisionRead, enabled);
    return enabled;
}

function takeDebugLogTrace(trace?: PerfTrace | undefined) {
    const recorded = takePerfTrace(trace);
    if (!recorded?.spans.length) {
        return recorded;
    }
    const snapshot = {
        ...recorded,
    };
    /** Background tasks keep the request's async context alive after the response. */
    recorded.spans = [];
    return snapshot;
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
    try {
        /** Taken first, so {@link startRequestDebugLog} doesn't log this request a second time. */
        const trace = takeDebugLogTrace();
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
    } catch {
        /* ignore debug log failures */
    }
}

function roundTiming(timing: Readonly<PerfTiming>): PerfTiming {
    return {
        ...timing,
        totalMilliseconds: Math.round(timing.totalMilliseconds),
        maxMilliseconds: Math.round(timing.maxMilliseconds),
    };
}

function addSpanTiming(
    name: PerfSpan['name'],
    milliseconds: PerfSpan['milliseconds'],
    total: PerfTiming = {
        name,
        count: 0,
        totalMilliseconds: 0,
        maxMilliseconds: 0,
    },
) {
    total.count++;
    total.totalMilliseconds = total.totalMilliseconds + milliseconds;
    total.maxMilliseconds = Math.max(total.maxMilliseconds, milliseconds);
    return total;
}

function formatLoggedSpan(span: Readonly<PerfSpan>) {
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
}

/**
 * What a request's time went to: each span name's summed time, and the slowest spans with when they
 * started. Spans that ran at once overlap, so the totals can add up past the request's time.
 */
function summarizePerfTrace(trace: Readonly<PerfTrace> | undefined) {
    if (!trace?.spans.length) {
        return {};
    }
    const spanCount = trace.spans.length + trace.droppedSpanCount;
    /** Fast path for the common single-span request. It must return what the general path would. */
    if (check.isLengthExactly(trace.spans, 1)) {
        const [span] = trace.spans;
        return {
            spanCount,
            spanTotals: [
                roundTiming(addSpanTiming(span.name, span.milliseconds)),
            ],
            slowestSpans: [
                formatLoggedSpan(span),
            ],
        };
    }
    const totals = new Map<string, PerfTiming>();
    const slowestSpans = listSlowestEntries(
        trace.spans,
        ({name, milliseconds}) => {
            const total = totals.get(name);
            if (total) {
                addSpanTiming(name, milliseconds, total);
            } else {
                totals.set(name, addSpanTiming(name, milliseconds));
            }
            return milliseconds;
        },
        listedSpanCount,
    );
    return {
        spanCount,
        spanTotals:
            totals.size === trace.spans.length
                ? slowestSpans.map(({name}) => {
                      return roundTiming(assertWrap.isDefined(totals.get(name)));
                  })
                : listSlowestEntries(
                      totals.values(),
                      (total) => total.totalMilliseconds,
                      listedSpanCount,
                  ).map(roundTiming),
        slowestSpans: slowestSpans.map(formatLoggedSpan),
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
export function startRequestDebugLog(
    server: Readonly<SelectFrom<FastifyInstance, {addHook: true}>>,
) {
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
        const requestTrace = requestTraces.get(request);
        const trace = requestTrace && takeDebugLogTrace(requestTrace);
        if (trace) {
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
        log({args, ...call}) {
            void appendDebugLog({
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
