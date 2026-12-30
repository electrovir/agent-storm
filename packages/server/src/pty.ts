import {PaneKind, PaneStatus, type FolderInfo, type PaneSessionStatus} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {getObjectTypedKeys, mapEnumToObject, setOwnValue} from '@augment-vir/common';
import {type AnyDuration} from 'date-vir';
import {fetchPaneStatuses} from './daemon/daemon-client.js';
import {type StatusEntry} from './daemon/protocol.js';

const cacheTtl = {
    milliseconds: 500,
} as const satisfies AnyDuration;

const cachedSnapshotReady = Promise.resolve();

const panesByStatus = mapEnumToObject(PaneStatus, (status) => {
    return Object.freeze({
        [PaneKind.Shell]: status,
    } satisfies FolderInfo['panes']);
});

export const emptyPaneStatuses = panesByStatus[PaneStatus.None];

/**
 * Precedence used to collapse a folder+kind's sessions into the single status the sidebar renders.
 * A folder with any busy session reads as busy; failing that, a stalled one reads as stalled, and
 * any live-but-quiet session reads as idle; `Exited` only surfaces when every session has exited,
 * and `None` when there are no sessions at all. Lower number wins.
 */
const statusPriority: Record<PaneStatus, number> = {
    [PaneStatus.Busy]: 0,
    [PaneStatus.Stalled]: 1,
    [PaneStatus.Idle]: 2,
    [PaneStatus.Exited]: 3,
    [PaneStatus.None]: 4,
};

const isPaneStatusLive: Record<PaneStatus, boolean> = {
    [PaneStatus.None]: false,
    [PaneStatus.Busy]: true,
    [PaneStatus.Stalled]: true,
    [PaneStatus.Idle]: true,
    [PaneStatus.Exited]: false,
};

export function collectPaneStatuses(entries: ReadonlyArray<Readonly<StatusEntry>>) {
    const paneStatusesByFolder = new Map<StatusEntry['folder'], Readonly<FolderInfo['panes']>>();
    const sessionStatuses: Record<StatusEntry['folder'], PaneSessionStatus[]> = {};
    const livePaneFolders = new Set<StatusEntry['folder']>();
    entries.forEach(({folder, kind, status, sessionId}) => {
        if (status !== PaneStatus.None) {
            const panes = paneStatusesByFolder.get(folder) || emptyPaneStatuses;
            const previousStatus = panes[kind];
            if (statusPriority[status] < statusPriority[previousStatus]) {
                paneStatusesByFolder.set(folder, panesByStatus[status]);
                if (isPaneStatusLive[status] && !isPaneStatusLive[previousStatus]) {
                    livePaneFolders.add(folder);
                }
            }
        }
        /** Version-1 daemons report pane status without a session id. */
        if (sessionId) {
            const session = {
                kind,
                sessionId,
                status,
            };
            const sessions = Object.hasOwn(sessionStatuses, folder)
                ? sessionStatuses[folder]
                : undefined;
            if (sessions) {
                sessions.push(session);
            } else {
                setOwnValue(sessionStatuses, folder, [
                    session,
                ]);
            }
        }
    });
    return {
        paneStatusesByFolder,
        sessionStatuses,
        livePaneFolders,
    };
}

const cacheState: {
    snapshot: ReturnType<typeof collectPaneStatuses>;
    lastFetchAt: number | undefined;
    /** Shared by every caller while the daemon answers, so they don't each ask it. */
    inFlightRefresh:
        | {
              result: Promise<void>;
              snapshotReady: Promise<void> | undefined;
          }
        | undefined;
    /** Bumped by {@link invalidatePaneStatuses} so a fetch already in flight can't save stale data. */
    generation: number;
} = {
    snapshot: collectPaneStatuses([]),
    lastFetchAt: undefined,
    inFlightRefresh: undefined,
    generation: 0,
};

/** Recursive, so its return type can't be inferred. */
async function refreshStatuses(): Promise<void> {
    const generation = cacheState.generation;
    const entries = await fetchPaneStatuses();
    if (generation !== cacheState.generation) {
        return refreshStatuses();
    }
    cacheState.snapshot = collectPaneStatuses(entries);
    cacheState.lastFetchAt = performance.now();
}

function startRefresh() {
    cacheState.inFlightRefresh ||= {
        result: refreshStatuses().finally(() => {
            cacheState.inFlightRefresh = undefined;
        }),
        snapshotReady: undefined,
    };
    return cacheState.inFlightRefresh;
}

async function waitForPaneStatusSnapshot(refresh: Promise<void>) {
    /** The cache can be invalidated after a refresh fills it and before this read resumes. */
    await refresh;
    while (cacheState.lastFetchAt == undefined) {
        await startRefresh().result;
    }
}

/**
 * Waits for the daemon only when there is no snapshot yet or {@link invalidatePaneStatuses} threw it
 * out. A stale snapshot is returned right away while a newer one loads: the daemon can take seconds
 * to answer while it streams every pane's output, and every sidebar poll would wait on it.
 */
function ensureFresh() {
    if (cacheState.lastFetchAt == undefined) {
        const refresh = startRefresh();
        refresh.snapshotReady ||= waitForPaneStatusSnapshot(refresh.result);
        return refresh.snapshotReady;
    }
    if (
        !cacheState.inFlightRefresh &&
        performance.now() - cacheState.lastFetchAt > cacheTtl.milliseconds
    ) {
        /** A failed refresh keeps the last snapshot, and the next read tries again. */
        startRefresh().result.catch(() => undefined);
    }
    return cachedSnapshotReady;
}

/**
 * Forces the next read to query the daemon. Call after killing a session: a snapshot taken before
 * the kill still lists it as live, and the session-list reconcile would re-add its tab.
 */
export function invalidatePaneStatuses(): void {
    cacheState.lastFetchAt = undefined;
    cacheState.generation++;
}

function definePaneStatusLookup<Lookup>(lookup: Lookup) {
    const cachedLookup = Promise.resolve(lookup);
    const pendingLookups = new WeakMap<Promise<void>, Promise<Lookup>>();
    return () => {
        const ready = ensureFresh();
        /**
         * `ensureFresh` returns `cachedSnapshotReady` itself exactly when the cached snapshot is
         * usable as it is, so this path skips the `.then` that costs an extra microtask on every
         * sidebar poll.
         */
        if (ready === cachedSnapshotReady) {
            return cachedLookup;
        }
        const pending = pendingLookups.get(ready);
        if (pending) {
            return pending;
        }
        const lookupReady = ready.then(() => lookup);
        pendingLookups.set(ready, lookupReady);
        return lookupReady;
    };
}

/**
 * Looks up live folders and their pane and session statuses in the current daemon snapshot.
 * Multiple sessions under the same folder and kind are reduced to one pane status via
 * {@link statusPriority}.
 */
export const getPaneStatusLookup = definePaneStatusLookup({
    hasLivePane(this: void, folder: string) {
        return cacheState.snapshot.livePaneFolders.has(folder);
    },
    readPanes(this: void, folder: string) {
        return cacheState.snapshot.paneStatusesByFolder.get(folder) || emptyPaneStatuses;
    },
    readSessions(folder: string) {
        return cacheState.snapshot.sessionStatuses[folder]?.slice() || [];
    },
});

/**
 * Companion to {@link getPaneStatusLookup} that keeps each session's own status instead of reducing
 * them, so a pane's tabs can be annotated individually. Shares the same snapshot.
 */
export const getPaneSessionStatusLookup = definePaneStatusLookup(
    (folder: string): ReadonlyArray<PaneSessionStatus> => {
        return cacheState.snapshot.sessionStatuses[folder] || [];
    },
);

const emptyLiveSessionIds: ReadonlyArray<string> = Object.freeze([]);
const emptyLiveSessionIdsByKind = Object.freeze(
    mapEnumToObject(PaneKind, () => emptyLiveSessionIds),
);
const liveSessionIdsByList = new WeakMap<
    ReadonlyArray<Readonly<PaneSessionStatus>>,
    typeof emptyLiveSessionIdsByKind
>();

function readLiveSessionIdsByKind(folder: string) {
    const sessions = cacheState.snapshot.sessionStatuses[folder];
    if (!check.isArray(sessions)) {
        return emptyLiveSessionIdsByKind;
    }
    /** Not `getOrSetFromMap`, to skip a closure allocation per lookup. */
    const cachedIdsByKind = liveSessionIdsByList.get(sessions);
    if (cachedIdsByKind) {
        return cachedIdsByKind;
    }
    const idsByKind: Record<PaneKind, string[]> = mapEnumToObject(PaneKind, () => []);
    sessions.forEach(({kind, sessionId}) => {
        idsByKind[kind].push(sessionId);
    });
    const frozenIdsByKind = Object.freeze(idsByKind);
    liveSessionIdsByList.set(sessions, frozenIdsByKind);
    return frozenIdsByKind;
}

/** Session ids the daemon currently holds a PTY for, per folder and kind. */
export async function getLivePaneSessionIds(folder: string, kind: PaneKind) {
    await ensureFresh();
    const idsByKind = readLiveSessionIdsByKind(folder);
    return Object.hasOwn(idsByKind, kind) ? idsByKind[kind] : emptyLiveSessionIds;
}

/** Session ids for reconciliation, with every pane kind read from the same daemon snapshot. */
export async function getLiveFolderSessionIds(folder: string) {
    await ensureFresh();
    return readLiveSessionIdsByKind(folder);
}

/** Live panes with a session id, from the same daemon snapshot as the sidebar statuses. */
export async function getAllLivePaneSessions() {
    await ensureFresh();
    const snapshot = cacheState.snapshot;
    if (!snapshot.livePaneFolders.size) {
        return [];
    }
    /** Pushes into one list, instead of `flatMap` building and copying an array per folder. */
    const liveSessions = [];
    for (const folder of getObjectTypedKeys(snapshot.sessionStatuses)) {
        if (!snapshot.livePaneFolders.has(folder)) {
            continue;
        }
        for (const {kind, sessionId, status} of snapshot.sessionStatuses[folder] || []) {
            if (isPaneStatusLive[status]) {
                liveSessions.push({
                    folder,
                    kind,
                    sessionId,
                });
            }
        }
    }
    return liveSessions;
}
