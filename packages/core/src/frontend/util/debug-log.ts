import {
    createLogTimestampFormatter,
    listSlowestEntries,
    TimedDebugLogEvent,
    type clientDebugLogRequestShape,
} from '@agent-storm/common';
import {randomString, wrapInTry, wrapPromiseInTimeout} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {checkValidShape, defineShape} from 'object-shape-tester';

const windowId = randomString(8);
const formatDebugLogTime = createLogTimestampFormatter();
const debugLogUploadInterval = {
    milliseconds: 500,
} as const satisfies AnyDuration;
const maxCombinedUploadLength = 256 * 1024;

type RequestTiming = {
    name: string;
    startedAt: number;
    respondedAt: number;
};

type RequestTimingBatch = {
    timings: RequestTiming[];
    frame: number;
};

/** Mutated in place: entries collect here between sends. */
const pending: {
    entries: Array<{
        at: string;
        event: string;
        details: unknown;
    }>;
    firstFrameBatch: RequestTimingBatch | undefined;
    secondFrameBatch: RequestTimingBatch | undefined;
    isSendScheduled: boolean;
    latestUpload: Promise<unknown> | undefined;
    /** Follows the `enableDebugLogs` setting. */
    isEnabled: boolean;
    /** Set by the API client, which logs its own requests here and so can't be imported here. */
    send:
        | ((requestData: typeof clientDebugLogRequestShape.runtimeType) => Promise<unknown>)
        | undefined;
} = {
    entries: [],
    firstFrameBatch: undefined,
    secondFrameBatch: undefined,
    isSendScheduled: false,
    latestUpload: undefined,
    isEnabled: false,
    send: undefined,
};

const freezeTrailKeyPrefix = 'agent-storm-freeze-trail:';
const ownFreezeTrailKey = `${freezeTrailKeyPrefix}${windowId}`;
/** Newest entries kept in a window's freeze trail. */
const freezeTrailEntryCount = 80;
/** A visible window whose timer has not run this long is considered frozen. */
const freezeTrailStaleness = {
    milliseconds: 10_000,
} as const satisfies AnyDuration;

const freezeTrailShape = defineShape({
    /** When the window last proved its main thread was running. */
    aliveAt: 0,
    isVisible: false,
    entries: [
        {
            at: 0,
            event: '',
        },
    ],
});

/**
 * Mutated in place: entries are added on every render and animation frame while debug logs are on,
 * so copying the trail each time would cost more than the trail is worth.
 */
const freezeTrail: {
    hasStarted: boolean;
    trail: typeof freezeTrailShape.runtimeType;
    nextEntryIndex: number;
    isSaved: boolean;
} = {
    hasStarted: false,
    trail: {
        aliveAt: 0,
        isVisible: false,
        entries: [],
    },
    nextEntryIndex: 0,
    isSaved: false,
};

/**
 * `localStorage` rather than a request because a frozen WebKit page sends nothing, not even from a
 * worker: a worker's `fetch` waits on the page's main thread. Storage writes from a page stuck in a
 * loop still land where other pages read them, and outlive the page being killed.
 */
function saveFreezeTrail() {
    freezeTrail.isSaved = true;
    try {
        const {entries} = freezeTrail.trail;
        const snapshot =
            freezeTrail.nextEntryIndex && entries.length === freezeTrailEntryCount
                ? {
                      ...freezeTrail.trail,
                      entries: entries.map((_entry, index) => {
                          return entries[(freezeTrail.nextEntryIndex + index) % entries.length];
                      }),
                  }
                : freezeTrail.trail;
        globalThis.localStorage.setItem(ownFreezeTrailKey, JSON.stringify(snapshot));
    } catch {
        /* blocked or full storage just means no trail */
    }
}

/**
 * A render loop can keep recording events while starving the timer. Save one snapshot for another
 * window to report once that happens. Persisting healthy windows' trails continuously grows
 * Safari's localStorage write-ahead log even when the user is idle.
 */
export function recordFreezeTrail(event: string) {
    if (!pending.isEnabled) {
        return;
    }
    const at = Date.now();
    freezeTrail.trail.entries[freezeTrail.nextEntryIndex] = {
        at,
        event,
    };
    freezeTrail.nextEntryIndex = (freezeTrail.nextEntryIndex + 1) % freezeTrailEntryCount;
    if (
        freezeTrail.trail.isVisible &&
        !freezeTrail.isSaved &&
        at - freezeTrail.trail.aliveAt >= freezeTrailStaleness.milliseconds
    ) {
        saveFreezeTrail();
    }
}

/**
 * Runs `run`, bracketed by `start` and `end` entries in the freeze trail. A freeze inside `run`
 * leaves a `start` with no `end`, which the freeze report lists as unfinished, but only when the
 * trail gets saved. Saving happens inside {@link recordFreezeTrail}, so a hang that records nothing
 * more after `start` (a hard hang inside `run`) is never reported.
 */
export function traceFreezeSpan<T>(event: string, run: () => T) {
    if (!pending.isEnabled) {
        return run();
    }
    recordFreezeTrail(`start ${event}`);
    try {
        return run();
    } finally {
        recordFreezeTrail(`end ${event}`);
    }
}

/** The events of the trail's `start` entries that have no matching `end` entry after them. */
export function listUnfinishedSpans(entries: ReadonlyArray<Readonly<{event: string}>>) {
    /** One pass over the trail with a stack mutated in place, so no list is rebuilt per entry. */
    const open: string[] = [];
    entries.forEach(({event}) => {
        if (event.startsWith('start ')) {
            open.push(event.slice('start '.length));
        } else if (event.startsWith('end ')) {
            const index = open.lastIndexOf(event.slice('end '.length));
            if (index >= 0) {
                open.splice(index, 1);
            }
        }
    });
    return open;
}

/** Sends every other visible window's trail that stopped being refreshed, then forgets it. */
function reportStaleFreezeTrails() {
    try {
        readStaleFreezeTrails();
    } catch {
        /* blocked storage just means no trails to report */
    }
}

/**
 * A window only saves its trail while visible, but a hidden window's leftover trail (from a build
 * that saved while hidden) can still be in storage. A hidden window's timers are throttled, so wait
 * this long before discarding such a trail without reporting a freeze.
 */
const hiddenFreezeTrailStaleness = {
    milliseconds: 10 * 60_000,
} as const satisfies AnyDuration;

function readStaleFreezeTrails() {
    const now = Date.now();
    /** Walks `localStorage` by index so only the trail keys are collected, not every key. */
    const keys: string[] = [];
    const storageLength = globalThis.localStorage.length;
    for (let index = 0; index < storageLength; index++) {
        const key = globalThis.localStorage.key(index);
        if (key && key.startsWith(freezeTrailKeyPrefix) && key !== ownFreezeTrailKey) {
            keys.push(key);
        }
    }
    keys.forEach((key) => {
        const trail: unknown = wrapInTry(
            () => JSON.parse(globalThis.localStorage.getItem(key) || ''),
            {
                fallbackValue: undefined,
            },
        );
        if (!checkValidShape(trail, freezeTrailShape)) {
            globalThis.localStorage.removeItem(key);
            return;
        }
        const silentMilliseconds = now - trail.aliveAt;
        if (!trail.isVisible && silentMilliseconds >= hiddenFreezeTrailStaleness.milliseconds) {
            globalThis.localStorage.removeItem(key);
            return;
        } else if (!trail.isVisible || silentMilliseconds < freezeTrailStaleness.milliseconds) {
            return;
        }
        globalThis.localStorage.removeItem(key);
        const lastAt = trail.entries.at(-1)?.at ?? trail.aliveAt;
        logDebug('freeze trail', {
            windowId: key.slice(freezeTrailKeyPrefix.length),
            silentSeconds: Math.round(
                convertDuration(
                    {
                        milliseconds: silentMilliseconds,
                    },
                    {
                        seconds: true,
                    },
                ).seconds,
            ),
            unfinished: listUnfinishedSpans(trail.entries),
            entries: trail.entries.map(({at, event}) => `${at - lastAt}ms ${event}`),
        });
    });
}

/** The first few callers in a stack, without the page origin, to say who asked for something. */
function describeCallers(stack: string) {
    return stack.split('\n', 4).reduce((callers, line, index) => {
        if (index === 0) {
            return callers;
        }
        const caller = line.replace(/https?:\/\/[^/]+\//, '').trim();
        return index === 1 ? caller : `${callers} < ${caller}`;
    }, '');
}

/**
 * Brackets every animation frame callback in a freeze-trail span named by whoever requested it, so
 * a freeze inside one names its source.
 */
function traceAnimationFrames() {
    const requestFrame = globalThis.requestAnimationFrame.bind(globalThis);
    globalThis.requestAnimationFrame = (callback) => {
        const requestedBy = pending.isEnabled
            ? describeCallers(new Error('animation frame request').stack || '')
            : '';
        return requestFrame((time) => {
            if (pending.isEnabled) {
                traceFreezeSpan(`animation frame from ${requestedBy}`, () => callback(time));
            } else {
                callback(time);
            }
        });
    };
}

function removeOwnFreezeTrail() {
    if (!freezeTrail.isSaved) {
        return;
    }
    freezeTrail.isSaved = false;
    try {
        globalThis.localStorage.removeItem(ownFreezeTrailKey);
    } catch {
        /* nothing to clean up without storage */
    }
}

function markWindowAlive() {
    freezeTrail.trail.aliveAt = Date.now();
    removeOwnFreezeTrail();
}

function startFreezeTrail() {
    if (freezeTrail.hasStarted) {
        return;
    }
    freezeTrail.hasStarted = true;
    freezeTrail.trail.isVisible = document.visibilityState === 'visible';
    traceAnimationFrames();
    globalThis.addEventListener('visibilitychange', () => {
        freezeTrail.trail.isVisible = document.visibilityState === 'visible';
        if (document.hidden) {
            flushRequestTimingsWithoutPaint();
        }
        if (pending.isEnabled) {
            markWindowAlive();
        }
    });
    /** A window that closes normally leaves no trail to report. */
    globalThis.addEventListener('pagehide', removeOwnFreezeTrail);
    globalThis.setInterval(
        () => {
            if (!pending.isEnabled) {
                return;
            }
            markWindowAlive();
            reportStaleFreezeTrails();
        },
        convertDuration(
            {
                seconds: 2,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    reportStaleFreezeTrails();
}

/** The browser keeps only 250 resource timings by default, which the app's polling overflows. */
globalThis.performance.setResourceTimingBufferSize(5000);

const pageLoadReport = {
    isScheduled: false,
};

/**
 * Logs how long this page took to load and what it downloaded, once the load has had time to
 * finish. The page can't be inspected on an installed phone app, so this is how a slow load there
 * gets measured.
 */
function schedulePageLoadReport() {
    pageLoadReport.isScheduled = true;
    const debugLogEnabledAtMilliseconds = Math.round(globalThis.performance.now());
    setTimeout(
        () => {
            if (!pending.isEnabled) {
                return;
            }
            const navigation = globalThis.performance
                .getEntriesByType('navigation')
                .find((entry) => entry instanceof PerformanceNavigationTiming);
            let resourceCount = 0;
            let cachedResourceCount = 0;
            let transferBytes = 0;
            let decodedBytes = 0;
            let lastResourceEnd = 0;
            /**
             * `listSlowestEntries` drains this, so the totals below are gathered in the same single
             * pass that ranks the slowest resources. They are only complete after it returns.
             */
            function* readResources() {
                for (const entry of globalThis.performance.getEntriesByType('resource')) {
                    if (!(entry instanceof PerformanceResourceTiming)) {
                        continue;
                    }
                    const {transferSize, decodedBodySize, responseEnd} = entry;
                    resourceCount++;
                    cachedResourceCount += Number(transferSize === 0 && decodedBodySize > 0);
                    transferBytes += transferSize;
                    decodedBytes += decodedBodySize;
                    lastResourceEnd = Math.max(lastResourceEnd, responseEnd);
                    yield entry;
                }
            }
            const slowestResources = listSlowestEntries(
                readResources(),
                ({duration}) => duration,
                15,
            );
            logDebug('page load', {
                userAgent: globalThis.navigator.userAgent,
                isInstalledApp: globalThis.matchMedia('(display-mode: standalone)').matches,
                documentMilliseconds: Math.round(navigation?.responseEnd ?? 0),
                domContentLoadedMilliseconds: Math.round(navigation?.domContentLoadedEventEnd ?? 0),
                loadMilliseconds: Math.round(navigation?.loadEventEnd ?? 0),
                debugLogEnabledAtMilliseconds,
                resourceCount,
                cachedResourceCount,
                transferKilobytes: Math.round(transferBytes / 1024),
                decodedKilobytes: Math.round(decodedBytes / 1024),
                lastResourceEndMilliseconds: Math.round(lastResourceEnd),
                slowestResources: slowestResources.map((entry) => {
                    return [
                        `starts ${Math.round(entry.startTime)}ms`,
                        `takes ${Math.round(entry.duration)}ms`,
                        `${Math.round(entry.transferSize / 1024)}KB`,
                        entry.name.replace(globalThis.location.origin, '').slice(0, 150),
                    ].join(' ');
                }),
            });
        },
        convertDuration(
            {
                seconds: 30,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
}

/** Turns {@link logDebug} and the freeze trail on or off, for the `enableDebugLogs` setting. */
export function setDebugLogEnabled(isEnabled: boolean) {
    if (pending.isEnabled !== isEnabled) {
        pending.isEnabled = isEnabled;
        if (isEnabled) {
            markWindowAlive();
        } else {
            removeOwnFreezeTrail();
        }
    }
    if (isEnabled && !pageLoadReport.isScheduled) {
        startFreezeTrail();
        schedulePageLoadReport();
    }
}

/** Whether the `enableDebugLogs` setting is on. */
export function isDebugLogEnabled() {
    return pending.isEnabled;
}

function reportRequestTiming(
    {name, startedAt, respondedAt}: Readonly<RequestTiming>,
    afterPaintAt?: number,
) {
    logDebug(TimedDebugLogEvent.ClientRequest, {
        name,
        milliseconds: Math.round(respondedAt - startedAt),
        ...(afterPaintAt != undefined && {
            untilPaintMilliseconds: Math.round(afterPaintAt - startedAt),
        }),
    });
}

function flushRequestTimingsWithoutPaint() {
    [
        pending.secondFrameBatch,
        pending.firstFrameBatch,
    ].forEach((batch) => {
        if (batch) {
            globalThis.cancelAnimationFrame(batch.frame);
            batch.timings.forEach((timing) => reportRequestTiming(timing));
        }
    });
    pending.secondFrameBatch = undefined;
    pending.firstFrameBatch = undefined;
}

/**
 * While the `enableDebugLogs` setting is on, logs how long one backend request took from this
 * window, and how long until the next frame painted after its response, which includes rendering
 * what the response changed. The server's own time for the request is in its `request` and
 * `plugin-call` entries.
 */
export function logRequestTiming({
    name,
    startedAt,
    respondedAt: recordedResponseAt,
}: Readonly<{
    name: string;
    /** From `performance.now()`. */
    startedAt: number;
    respondedAt?: number | undefined;
}>) {
    if (!pending.isEnabled) {
        return;
    }
    const timing = {
        name,
        startedAt,
        respondedAt: recordedResponseAt ?? globalThis.performance.now(),
    };
    /** A hidden page gets no animation frames until it shows again. */
    if (globalThis.document.hidden) {
        reportRequestTiming(timing);
        return;
    } else if (pending.firstFrameBatch) {
        pending.firstFrameBatch.timings.push(timing);
        return;
    }
    /** A frame callback runs before its frame paints, so the nested one runs after the first paint. */
    const timings = [timing];
    pending.firstFrameBatch = {
        timings,
        frame: globalThis.requestAnimationFrame(() => {
            pending.firstFrameBatch = undefined;
            pending.secondFrameBatch = {
                timings,
                frame: globalThis.requestAnimationFrame(() => {
                    pending.secondFrameBatch = undefined;
                    const afterPaintAt = globalThis.performance.now();
                    timings.forEach((timing) => reportRequestTiming(timing, afterPaintAt));
                }),
            };
        }),
    };
}

/** Sets how {@link logDebug} sends its batches to the server. */
export function setDebugLogSender(send: NonNullable<(typeof pending)['send']>) {
    pending.send = send;
}

function uploadDebugLogBatch(batch: Readonly<typeof clientDebugLogRequestShape.runtimeType>) {
    const upload = pending.send?.(batch);
    if (upload) {
        pending.latestUpload = upload;
        function finishUpload() {
            if (pending.latestUpload === upload) {
                pending.latestUpload = undefined;
            }
        }
        void upload.then(finishUpload, finishUpload);
    }
}

/**
 * Appends an entry to the server's debug log (`debugLogDir`) while the `enableDebugLogs` setting is
 * on, and drops it otherwise. Unlike `reportClientError`, nothing is deduplicated or capped, so it
 * suits code paths that run often. Entries are sent in batches.
 */
export function logDebug(event: string, details: unknown) {
    if (!pending.isEnabled) {
        return;
    }
    pending.entries.push({
        at: formatDebugLogTime(Date.now()),
        event,
        details,
    });
    if (pending.isSendScheduled) {
        return;
    }
    pending.isSendScheduled = true;
    setTimeout(async () => {
        const batch = {
            windowId,
            pageUrl: globalThis.location.href,
            entries: pending.entries,
        };
        pending.entries = [];
        if (pending.latestUpload) {
            await wrapPromiseInTimeout(debugLogUploadInterval, pending.latestUpload).catch(
                () => undefined,
            );
        }
        const laterEntries = pending.entries;
        if (laterEntries.length) {
            pending.entries = [];
        }
        pending.isSendScheduled = false;
        if (laterEntries.length && batch.pageUrl === globalThis.location.href) {
            const combined = {
                ...batch,
                entries: batch.entries.concat(laterEntries),
            };
            if (
                wrapInTry(() => JSON.stringify(combined).length <= maxCombinedUploadLength, {
                    fallbackValue: false,
                })
            ) {
                uploadDebugLogBatch(combined);
                return;
            }
        }
        uploadDebugLogBatch(batch);
        if (laterEntries.length) {
            uploadDebugLogBatch({
                windowId,
                pageUrl: globalThis.location.href,
                entries: laterEntries,
            });
        }
    }, debugLogUploadInterval.milliseconds);
}
