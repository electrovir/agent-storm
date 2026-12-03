import {PaneKind, PaneStatus, type FolderInfo, type PaneSessionStatus} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    filterMap,
    getObjectTypedEntries,
    groupArrayBy,
    mapEnumToObject,
    mapObjectValues,
} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {fetchPaneStatuses} from './daemon/daemon-client.js';
import {type StatusEntry} from './daemon/protocol.js';

const cacheTtl: AnyDuration = {
    milliseconds: 500,
};

const emptyPaneStatuses: FolderInfo['panes'] = mapEnumToObject(PaneKind, () => PaneStatus.None);

const cacheState: {
    paneStatusesByFolder: ReadonlyMap<StatusEntry['folder'], FolderInfo['panes']>;
    sessionStatuses: Partial<Record<string, PaneSessionStatus[]>>;
    lastFetchAt: number;
    /** Shared by every caller while the daemon answers, so they don't each ask it. */
    inFlightRefresh: Promise<void> | undefined;
    /** Bumped by {@link invalidatePaneStatuses} so a fetch already in flight can't save stale data. */
    generation: number;
} = {
    paneStatusesByFolder: new Map(),
    sessionStatuses: {},
    lastFetchAt: 0,
    inFlightRefresh: undefined,
    generation: 0,
};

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

function reduceStatuses(entries: ReadonlyArray<Readonly<StatusEntry>>) {
    const panesByFolder = new Map<StatusEntry['folder'], FolderInfo['panes']>();
    entries.forEach(({folder, kind, status}) => {
        const panes = panesByFolder.get(folder) ?? emptyPaneStatuses;
        if (statusPriority[status] < statusPriority[panes[kind]]) {
            panesByFolder.set(folder, {
                ...panes,
                [kind]: status,
            });
        }
    });
    return panesByFolder;
}

/**
 * Entries without a `sessionId` (a version-1 daemon) are dropped rather than guessed at: the
 * reduced per-folder+kind status above still covers them, and inventing a session id would attach
 * the status to a tab that may not exist.
 */
function filterSessionEntries(entries: ReadonlyArray<Readonly<StatusEntry>>) {
    return entries.filter((entry): entry is Readonly<StatusEntry & {sessionId: string}> => {
        return !!entry.sessionId;
    });
}

/** Group the raw entries by folder, keeping each session's own status. */
function collectSessionStatuses(entries: ReadonlyArray<Readonly<StatusEntry>>) {
    return mapObjectValues(
        groupArrayBy(filterSessionEntries(entries), (entry) => entry.folder, {
            useRequired: true,
        }),
        (_key, group) => {
            return group.map((entry): PaneSessionStatus => {
                return {
                    kind: entry.kind,
                    sessionId: entry.sessionId,
                    status: entry.status,
                };
            });
        },
    );
}

/** Recursive, so its return type can't be inferred. */
async function refreshStatuses(): Promise<void> {
    const generation = cacheState.generation;
    const entries = await fetchPaneStatuses();
    if (generation !== cacheState.generation) {
        return refreshStatuses();
    }
    cacheState.paneStatusesByFolder = reduceStatuses(entries);
    cacheState.sessionStatuses = collectSessionStatuses(entries);
    cacheState.lastFetchAt = Date.now();
}

function startRefresh() {
    cacheState.inFlightRefresh ||= refreshStatuses().finally(() => {
        cacheState.inFlightRefresh = undefined;
    });
    return cacheState.inFlightRefresh;
}

/**
 * Waits for the daemon only when there is no snapshot yet or {@link invalidatePaneStatuses} threw it
 * out. A stale snapshot is returned right away while a newer one loads: the daemon can take seconds
 * to answer while it streams every pane's output, and every sidebar poll would wait on it.
 */
async function ensureFresh(): Promise<void> {
    if (!cacheState.lastFetchAt) {
        /** The cache can be invalidated after a refresh fills it and before this read resumes. */
        do {
            await startRefresh();
        } while (!cacheState.lastFetchAt);
    } else if (
        Date.now() - cacheState.lastFetchAt >
        convertDuration(cacheTtl, {
            milliseconds: true,
        }).milliseconds
    ) {
        /** A failed refresh keeps the last snapshot, and the next read tries again. */
        startRefresh().catch(() => undefined);
    }
}

/**
 * Forces the next read to query the daemon. Call after killing a session: a snapshot taken before
 * the kill still lists it as live, and the session-list reconcile would re-add its tab.
 */
export function invalidatePaneStatuses(): void {
    cacheState.lastFetchAt = 0;
    cacheState.generation++;
}

/**
 * Returns a lookup over a recent pane status snapshot. The daemon is queried at most once per
 * {@link cacheTtl}. Multiple sessions under the same folder and kind are reduced to one status via
 * {@link statusPriority}.
 */
export async function getPaneStatusLookup(): Promise<
    (folder: string, kind: PaneKind) => PaneStatus
> {
    await ensureFresh();
    return (folder, kind) => cacheState.paneStatusesByFolder.get(folder)?.[kind] ?? PaneStatus.None;
}

/**
 * Companion to {@link getPaneStatusLookup} that keeps each session's own status instead of reducing
 * them, so a pane's tabs can be annotated individually. Shares the same snapshot.
 */
export async function getPaneSessionStatusLookup(): Promise<
    (folder: string) => ReadonlyArray<PaneSessionStatus>
> {
    await ensureFresh();
    return (folder) => cacheState.sessionStatuses[folder] || [];
}

/** Status fields for a folder response, from the same daemon snapshot. */
export async function getFolderPaneStatusLookup() {
    await ensureFresh();
    return (folder: string) => {
        return {
            panes: {
                ...(cacheState.paneStatusesByFolder.get(folder) ?? emptyPaneStatuses),
            },
            sessionStatuses: cacheState.sessionStatuses[folder]?.slice() ?? [],
        };
    };
}

/**
 * Session ids the daemon currently holds a PTY for, per folder+kind. Used to reconcile the
 * persisted session list against reality so a live PTY always has a tab pointing at it.
 */
export async function getLivePaneSessionIds(
    folder: string,
    kind: PaneKind,
): Promise<ReadonlyArray<string>> {
    await ensureFresh();
    const sessions = cacheState.sessionStatuses[folder];
    return check.isArray(sessions)
        ? filterMap(
              sessions,
              ({sessionId}) => sessionId,
              (_sessionId, session) => check.strictEquals(session.kind, kind),
          )
        : [];
}

const isPaneStatusLive: Record<PaneStatus, boolean> = {
    [PaneStatus.None]: false,
    [PaneStatus.Busy]: true,
    [PaneStatus.Stalled]: true,
    [PaneStatus.Idle]: true,
    [PaneStatus.Exited]: false,
};

/** Live panes with a session id, from the same daemon snapshot as the sidebar statuses. */
export async function getAllLivePaneSessions() {
    await ensureFresh();
    return getObjectTypedEntries(cacheState.sessionStatuses).flatMap(
        ([
            folder,
            statuses,
        ]) => {
            return filterMap(
                statuses,
                ({kind, sessionId, status}) => {
                    return isPaneStatusLive[status]
                        ? {
                              folder,
                              kind,
                              sessionId,
                          }
                        : undefined;
                },
                check.isDefined,
            );
        },
    );
}
