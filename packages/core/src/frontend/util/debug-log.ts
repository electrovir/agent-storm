import {
    listSlowestEntries,
    TimedDebugLogEvent,
    type clientDebugLogRequestShape,
} from '@agent-storm/common';
import {randomString, wrapInTry} from '@augment-vir/common';
import {convertDuration, createUtcIsoString, type AnyDuration} from 'date-vir';
import {checkValidShape, defineShape} from 'object-shape-tester';

const windowId = randomString(8);

/** Mutated in place: entries collect here between sends. */
const pending: {
    entries: Array<{
        at: string;
        event: string;
        details: unknown;
    }>;
    requestTimings: Array<
        Readonly<{
            name: string;
            startedAt: number;
            respondedAt: number;
        }>
    >;
    /** Reused by entries logged in the same millisecond, so the ISO string is built once. */
    lastLogTime: Readonly<{atMs: number; isoString: string}> | undefined;
    isSendScheduled: boolean;
    /** Follows the `enableDebugLogs` setting. */
    isEnabled: boolean;
    /** Set by the API client, which logs its own requests here and so can't be imported here. */
    send:
        | ((requestData: typeof clientDebugLogRequestShape.runtimeType) => Promise<unknown>)
        | undefined;
} = {
    entries: [],
    requestTimings: [],
    lastLogTime: undefined,
    isSendScheduled: false,
    isEnabled: false,
    send: undefined,
};

const freezeTrailKeyPrefix = 'agent-storm-freeze-trail:';
const ownFreezeTrailKey = `${freezeTrailKeyPrefix}${windowId}`;
/** Newest entries kept in a window's freeze trail. */
const freezeTrailEntryCount = 80;
/** A visible window whose trail has gone unrefreshed this long is frozen or was killed. */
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
    /** Other windows' trails this page already reported. */
    reportedKeys: Set<string>;
    /** `Date.now()` of this window's last trail write. */
    savedAt: number;
} = {
    hasStarted: false,
    trail: {
        aliveAt: 0,
        isVisible: false,
        entries: [],
    },
    nextEntryIndex: 0,
    reportedKeys: new Set(),
    savedAt: 0,
};

/**
 * Writing the trail on every entry, which is several times per frame, swamps Safari: each
 * `localStorage.setItem` re-reads the origin's whole store in the shared network process, its
 * write-ahead log never gets merged back (it reached 10GB), and every Agent Storm window's storage
 * and plugin-cache calls then queue behind it, so new windows load blank and panes never load.
 */
const freezeTrailSaveInterval = {
    milliseconds: 500,
} as const satisfies AnyDuration;

/**
 * `localStorage` rather than a request because a frozen WebKit page sends nothing, not even from a
 * worker: a worker's `fetch` waits on the page's main thread. Storage writes from a page stuck in a
 * loop still land where other pages read them, and outlive the page being killed.
 */
function saveFreezeTrail(savedAt: number) {
    freezeTrail.savedAt = savedAt;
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
 * Adds one entry to this window's freeze trail while the `enableDebugLogs` setting is on. If the
 * window freezes or is killed, the next Agent Storm page to run sends the trail's newest entries to
 * the debug log, so the last entries show what the page was doing when it stopped. Entries recorded
 * since the last write are only saved by a later entry or the periodic save, so a freeze can hide
 * its newest few.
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
    if (at - freezeTrail.savedAt >= freezeTrailSaveInterval.milliseconds) {
        saveFreezeTrail(at);
    }
}

/**
 * Runs `run`, bracketed by `start` and `end` entries in the freeze trail. A freeze inside `run`
 * leaves a `start` with no `end`, which the freeze report lists as unfinished.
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
 * A hidden window whose trail has gone unrefreshed this long is treated as gone, and its trail is
 * dropped unreported. Hidden pages' timers get throttled, so they need far longer than
 * {@link freezeTrailStaleness}. Dropping a live window's trail is harmless: its next save writes it
 * back. Without this, every window killed while hidden leaves its trail behind forever, and each
 * leftover trail slows down every `localStorage` write in Safari.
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
        if (
            key &&
            key.startsWith(freezeTrailKeyPrefix) &&
            key !== ownFreezeTrailKey &&
            !freezeTrail.reportedKeys.has(key)
        ) {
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
        freezeTrail.reportedKeys.add(key);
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
    return stack
        .split('\n', 4)
        .slice(1)
        .map((line) => line.replace(/https?:\/\/[^/]+\//, '').trim())
        .join(' < ');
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
    try {
        globalThis.localStorage.removeItem(ownFreezeTrailKey);
    } catch {
        /* nothing to clean up without storage */
    }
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
        if (pending.isEnabled) {
            freezeTrail.trail.aliveAt = Date.now();
            saveFreezeTrail(freezeTrail.trail.aliveAt);
        }
    });
    /** A window that closes normally leaves no trail to report. */
    globalThis.addEventListener('pagehide', removeOwnFreezeTrail);
    globalThis.setInterval(
        () => {
            if (!pending.isEnabled) {
                return;
            }
            freezeTrail.trail.aliveAt = Date.now();
            saveFreezeTrail(freezeTrail.trail.aliveAt);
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
            const resources = globalThis.performance
                .getEntriesByType('resource')
                .filter((entry) => entry instanceof PerformanceResourceTiming);
            logDebug('page load', {
                userAgent: globalThis.navigator.userAgent,
                isInstalledApp: globalThis.matchMedia('(display-mode: standalone)').matches,
                documentMilliseconds: Math.round(navigation?.responseEnd ?? 0),
                domContentLoadedMilliseconds: Math.round(navigation?.domContentLoadedEventEnd ?? 0),
                loadMilliseconds: Math.round(navigation?.loadEventEnd ?? 0),
                debugLogEnabledAtMilliseconds,
                resourceCount: resources.length,
                cachedResourceCount: resources.reduce((count, entry) => {
                    return count + Number(entry.transferSize === 0 && entry.decodedBodySize > 0);
                }, 0),
                transferKilobytes: Math.round(
                    resources.reduce((total, entry) => total + entry.transferSize, 0) / 1024,
                ),
                decodedKilobytes: Math.round(
                    resources.reduce((total, entry) => total + entry.decodedBodySize, 0) / 1024,
                ),
                lastResourceEndMilliseconds: Math.round(
                    resources.reduce((latest, entry) => Math.max(latest, entry.responseEnd), 0),
                ),
                slowestResources: listSlowestEntries(resources, ({duration}) => duration, 15).map(
                    (entry) => {
                        return [
                            `starts ${Math.round(entry.startTime)}ms`,
                            `takes ${Math.round(entry.duration)}ms`,
                            `${Math.round(entry.transferSize / 1024)}KB`,
                            entry.name.replace(globalThis.location.origin, '').slice(0, 150),
                        ].join(' ');
                    },
                ),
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
            freezeTrail.trail.aliveAt = Date.now();
            freezeTrail.savedAt = 0;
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
    const respondedAt = recordedResponseAt ?? globalThis.performance.now();
    /** A hidden page gets no animation frames until it shows again. */
    if (globalThis.document.hidden) {
        logDebug(TimedDebugLogEvent.ClientRequest, {
            name,
            milliseconds: Math.round(respondedAt - startedAt),
        });
        return;
    }
    pending.requestTimings.push({
        name,
        startedAt,
        respondedAt,
    });
    if (pending.requestTimings.length > 1) {
        return;
    }
    /** A frame callback runs before its frame paints, so the nested one runs after the first paint. */
    globalThis.requestAnimationFrame(() => {
        const timings = pending.requestTimings;
        pending.requestTimings = [];
        globalThis.requestAnimationFrame(() => {
            const afterPaintAt = globalThis.performance.now();
            timings.forEach((timing) => {
                logDebug(TimedDebugLogEvent.ClientRequest, {
                    name: timing.name,
                    milliseconds: Math.round(timing.respondedAt - timing.startedAt),
                    untilPaintMilliseconds: Math.round(afterPaintAt - timing.startedAt),
                });
            });
        });
    });
}

/** Sets how {@link logDebug} sends its batches to the server. */
export function setDebugLogSender(send: NonNullable<(typeof pending)['send']>) {
    pending.send = send;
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
    const loggedAt = Date.now();
    if (pending.lastLogTime?.atMs !== loggedAt) {
        pending.lastLogTime = {
            atMs: loggedAt,
            isoString: createUtcIsoString(loggedAt),
        };
    }
    pending.entries.push({
        at: pending.lastLogTime.isoString,
        event,
        details,
    });
    if (pending.isSendScheduled) {
        return;
    }
    pending.isSendScheduled = true;
    setTimeout(
        () => {
            const entries = pending.entries;
            pending.entries = [];
            pending.isSendScheduled = false;
            void pending
                .send?.({
                    windowId,
                    pageUrl: globalThis.location.href,
                    entries,
                })
                .catch(() => {
                    /* the backend is where these go; a failed send has nowhere left to go */
                });
        },
        convertDuration(
            {
                milliseconds: 500,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
}
