import {
    type FolderSessions,
    PaneKind,
    type PaneSessionStatus,
    sessionCloseEndpoint,
    sessionCreateEndpoint,
    sessionListEndpoint,
    type SessionMeta,
    sessionRenameEndpoint,
} from '@agent-storm/common';
import {extractErrorMessage, mapEnumToObject, PromiseQueue} from '@augment-vir/common';
import {type EndpointRequestType, HttpMethod} from '@rest-vir/api';
import {Observable} from 'element-vir';
import {fetchApi} from './api-client.js';
import {type FolderData} from './folder-data.js';

type SessionRequest<Params> = Readonly<Omit<Params, 'folder'>>;

export type FolderSessionsObservable = ReturnType<typeof createFolderSessions>;

/**
 * The session list returns every scope. Clear the queue entry at dispatch so later callers can see
 * newer sessions.
 */
const queuedSessionReads = new Map<string, Promise<FolderSessions>>();
const sessionDiscoveryBySnapshot = new WeakMap<
    Readonly<FolderSessions>,
    Readonly<{
        idsByKind: Readonly<Record<PaneKind, ReadonlySet<string>>>;
        statuses: ReadonlyArray<Readonly<PaneSessionStatus>>;
        missingIds: ReadonlyArray<string> | undefined;
    }>
>();
/**
 * Most folders are read by one pane group, so a list first caches only the scope read first. A
 * second scope replaces that entry with every scope's sessions.
 */
const sessionScopesByList = new WeakMap<
    ReadonlyArray<SessionMeta>,
    | Readonly<{scope: string; matches: ReadonlyArray<SessionMeta>}>
    | ReadonlyMap<string, ReadonlyArray<SessionMeta>>
>();

function readScopedSessions({
    sessions,
    scope,
}: Readonly<{sessions: ReadonlyArray<SessionMeta>; scope: string}>) {
    const cached = sessionScopesByList.get(sessions);
    if (!cached) {
        const matches = sessions.filter((session) => (session.scope || '') === scope);
        sessionScopesByList.set(sessions, {
            scope,
            matches: matches.length === sessions.length ? sessions : matches.slice(),
        });
        return matches;
    } else if (!('scope' in cached)) {
        return cached.get(scope)?.slice() || [];
    } else if (cached.scope === scope) {
        return cached.matches.slice();
    } else {
        const byScope = Map.groupBy(sessions, (session) => session.scope || '');
        sessionScopesByList.set(sessions, byScope);
        return byScope.get(scope)?.slice() || [];
    }
}

function readMissingSessionIds({
    sessions,
    statuses,
}: Readonly<{
    sessions: Readonly<FolderSessions>;
    statuses: ReadonlyArray<Readonly<PaneSessionStatus>>;
}>) {
    const cached = sessionDiscoveryBySnapshot.get(sessions);
    if (cached?.statuses === statuses) {
        return cached.missingIds;
    }
    const idsByKind =
        cached?.idsByKind ||
        mapEnumToObject(PaneKind, (kind) => {
            /** Adds straight into the set, without an id array built first. */
            const ids = new Set<string>();
            sessions[kind].forEach(({id}) => {
                ids.add(id);
            });
            return ids;
        });
    let missingIds: string[] | undefined;
    statuses.forEach(({kind, sessionId}) => {
        if (sessionId && !idsByKind[kind].has(sessionId)) {
            missingIds ||= [];
            missingIds.push(sessionId);
        }
    });
    sessionDiscoveryBySnapshot.set(sessions, {
        idsByKind,
        statuses,
        missingIds,
    });
    return missingIds;
}

function readFolderSessions(folder: string) {
    return fetchApi(sessionListEndpoint, HttpMethod.Post, {
        requestData: {
            folder,
        },
    });
}

function queueFolderSessionRead(folder: string) {
    const pending = queuedSessionReads.get(folder);
    if (pending) {
        return pending;
    }
    const scheduled = Promise.resolve().then(() => {
        queuedSessionReads.delete(folder);
        return readFolderSessions(folder);
    });
    queuedSessionReads.set(folder, scheduled);
    return scheduled;
}

/**
 * One pane group's session tabs, loaded on creation. Each mutation replaces the list with the
 * server's answer so tab order and names match it, and resolves to that answer, or to `undefined`
 * after putting the failure in `error`. Lists only the sessions in `scope`, so a scoped pane group
 * and the folder's own don't show each other's terminals.
 */
export function createFolderSessions({
    folder,
    scope,
}: Readonly<{
    folder: string;
    scope?: string | undefined;
}>) {
    const groupScope = scope || '';
    const observable = new Observable<{
        /**
         * Undefined until the first load resolves. The panes render nothing until then so a
         * terminal never mounts against a guessed session id.
         */
        sessions: FolderSessions | undefined;
        error: string | undefined;
    }>({
        defaultValue: {
            sessions: undefined,
            error: undefined,
        },
    });
    const writeQueue = new PromiseQueue();
    const startupPolls = new WeakSet<object>();
    let isLoadingInitialSessions = false;
    /** Matching folder polls can reuse the same cached status array. */
    const discoverySnapshots = new WeakSet<object>();

    /** Every pane group's sessions, so another group's live ones don't read as missing here. */
    const folderWide: {
        sessions:
            | {
                  all: FolderSessions;
                  lastScannedStatuses: ReadonlyArray<Readonly<PaneSessionStatus>> | undefined;
              }
            | undefined;
        updateOrder: number;
        lastAppliedOrder: number;
        /** Live sessions already checked or waiting for a reload to finish. */
        reloadedSessionIds: ReadonlySet<string>;
        /** Watch mode's tab, which every pane group of the folder lists whatever its scope. */
        watchSessionId: string;
    } = {
        sessions: undefined,
        updateOrder: 0,
        lastAppliedOrder: 0,
        reloadedSessionIds: new Set(),
        watchSessionId: '',
    };

    function filterToScope(allSessions: Readonly<FolderSessions>) {
        return mapEnumToObject(PaneKind, (kind) => {
            const sessions = allSessions[kind];
            if (!sessions.length) {
                return [];
            } else if (folderWide.watchSessionId) {
                return sessions.filter((session) => {
                    return (
                        (session.scope || '') === groupScope ||
                        session.id === folderWide.watchSessionId
                    );
                });
            } else {
                return readScopedSessions({
                    sessions,
                    scope: groupScope,
                });
            }
        });
    }

    function update(partial: Partial<typeof observable.value>) {
        observable.setValue({
            ...observable.value,
            ...partial,
        });
    }

    function reportError(error: unknown) {
        update({
            error: extractErrorMessage(error),
        });
    }

    async function applySessions(
        request: Promise<FolderSessions>,
        reloadOrder?: number,
        discoveredSessionIds?: ReadonlyArray<string>,
    ) {
        try {
            const allSessions = await request;
            const sessions = filterToScope(allSessions);
            if (reloadOrder != undefined && reloadOrder < folderWide.lastAppliedOrder) {
                return sessions;
            }
            folderWide.lastAppliedOrder = reloadOrder ?? ++folderWide.updateOrder;
            folderWide.sessions = {
                all: allSessions,
                lastScannedStatuses: undefined,
            };
            update({
                sessions,
                error: undefined,
            });
            return sessions;
        } catch (error) {
            if (discoveredSessionIds?.length) {
                const reloadedSessionIds = new Set(folderWide.reloadedSessionIds);
                discoveredSessionIds.forEach((sessionId) => {
                    reloadedSessionIds.delete(sessionId);
                });
                folderWide.reloadedSessionIds = reloadedSessionIds;
                if (folderWide.sessions) {
                    folderWide.sessions.lastScannedStatuses = undefined;
                }
            }
            if (reloadOrder == undefined || reloadOrder >= folderWide.lastAppliedOrder) {
                reportError(error);
            }
            return undefined;
        }
    }

    function reload(discoveredSessionIds?: ReadonlyArray<string>) {
        const reloadOrder = ++folderWide.updateOrder;
        return applySessions(
            discoveredSessionIds?.length
                ? queueFolderSessionRead(folder)
                : readFolderSessions(folder),
            reloadOrder,
            discoveredSessionIds,
        );
    }

    async function loadInitialSessions() {
        isLoadingInitialSessions = true;
        try {
            await applySessions(queueFolderSessionRead(folder), ++folderWide.updateOrder);
        } finally {
            isLoadingInitialSessions = false;
        }
    }

    void loadInitialSessions();

    return Object.assign(observable, {
        reportError,
        /** Picks up changes the server made on its own, like the AI a restarted tab launched with. */
        reload,
        /** Retries startup on a new folder poll and picks up newly live sessions and watch tabs. */
        sync({
            sessionStatuses,
            watchSessionId,
            folderListing,
        }: Readonly<{
            sessionStatuses: ReadonlyArray<Readonly<PaneSessionStatus>>;
            watchSessionId: string;
            folderListing?: NonNullable<FolderData['live']>['listing'] | undefined;
        }>) {
            const sessions = folderWide.sessions;
            if (watchSessionId !== folderWide.watchSessionId) {
                folderWide.watchSessionId = watchSessionId;
                if (sessions) {
                    update({
                        sessions: filterToScope(sessions.all),
                    });
                }
            }
            if (!sessions) {
                if (folderListing && !startupPolls.has(folderListing)) {
                    startupPolls.add(folderListing);
                    if (!isLoadingInitialSessions) {
                        void loadInitialSessions();
                    }
                }
                return;
            } else if (
                !sessionStatuses.length ||
                sessions.lastScannedStatuses === sessionStatuses
            ) {
                return;
            }
            const discoverySnapshot = folderListing || sessionStatuses;
            if (discoverySnapshots.has(discoverySnapshot)) {
                return;
            }
            /**
             * A tab the server opened on its own, like watch mode's, appears as a live session
             * first.
             */
            const missingIds = readMissingSessionIds({
                sessions: sessions.all,
                statuses: sessionStatuses,
            });
            const unlistedSessionIds = folderWide.reloadedSessionIds.size
                ? missingIds?.filter((id) => !folderWide.reloadedSessionIds.has(id))
                : missingIds;
            sessions.lastScannedStatuses = sessionStatuses;
            if (!unlistedSessionIds?.length) {
                return;
            }
            discoverySnapshots.add(discoverySnapshot);
            const reloadedSessionIds = new Set(folderWide.reloadedSessionIds);
            unlistedSessionIds.forEach((sessionId) => {
                reloadedSessionIds.add(sessionId);
            });
            folderWide.reloadedSessionIds = reloadedSessionIds;
            void reload(unlistedSessionIds);
        },
        create(kind: PaneKind) {
            return writeQueue.add(() => {
                return applySessions(
                    fetchApi(sessionCreateEndpoint, HttpMethod.Post, {
                        requestData: {
                            folder,
                            kind,
                            scope,
                        },
                    }),
                );
            });
        },
        rename(
            params: SessionRequest<
                EndpointRequestType<typeof sessionRenameEndpoint, typeof HttpMethod.Post>
            >,
        ) {
            return writeQueue.add(() => {
                return applySessions(
                    fetchApi(sessionRenameEndpoint, HttpMethod.Post, {
                        requestData: {
                            ...params,
                            folder,
                        },
                    }),
                );
            });
        },
        close(
            params: SessionRequest<
                EndpointRequestType<typeof sessionCloseEndpoint, typeof HttpMethod.Post>
            >,
        ) {
            return writeQueue.add(() => {
                return applySessions(
                    fetchApi(sessionCloseEndpoint, HttpMethod.Post, {
                        requestData: {
                            ...params,
                            folder,
                        },
                    }),
                );
            });
        },
    });
}
