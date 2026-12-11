import {
    type FolderSessions,
    PaneKind,
    type PaneSessionStatus,
    sessionCloseEndpoint,
    sessionCreateEndpoint,
    sessionListEndpoint,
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
    /** Matching folder polls can reuse the same cached status array. */
    const discoverySnapshots = new WeakSet<object>();

    /** Every pane group's sessions, so another group's live ones don't read as missing here. */
    const folderWide: {
        sessions:
            | {
                  all: FolderSessions;
                  idsByKind: Readonly<Record<PaneKind, ReadonlySet<string>>> | undefined;
                  lastKnownStatuses: ReadonlyArray<Readonly<PaneSessionStatus>> | undefined;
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
            return allSessions[kind].filter((session) => {
                return (
                    (session.scope || '') === (scope || '') ||
                    (!!folderWide.watchSessionId && session.id === folderWide.watchSessionId)
                );
            });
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
                idsByKind: undefined,
                lastKnownStatuses: undefined,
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
            fetchApi(sessionListEndpoint, HttpMethod.Post, {
                requestData: {
                    folder,
                },
            }),
            reloadOrder,
            discoveredSessionIds,
        );
    }

    void reload();

    return Object.assign(observable, {
        reportError,
        /** Picks up changes the server made on its own, like the AI a restarted tab launched with. */
        reload,
        /** Reloads the list for a live session it's missing, and lists watch mode's current tab. */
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
            const discoverySnapshot = folderListing ?? sessionStatuses;
            if (watchSessionId !== folderWide.watchSessionId) {
                folderWide.watchSessionId = watchSessionId;
                if (sessions) {
                    update({
                        sessions: filterToScope(sessions.all),
                    });
                }
            }
            if (
                !sessions ||
                !sessionStatuses.length ||
                discoverySnapshots.has(discoverySnapshot) ||
                sessions.lastKnownStatuses === sessionStatuses
            ) {
                return;
            }
            /** Built once and kept on `sessions`, so later renders reuse the id sets. */
            const idsByKind = (sessions.idsByKind ??= mapEnumToObject(PaneKind, (kind) => {
                /** Adds straight into the set, without an id array built first. */
                const ids = new Set<string>();
                sessions.all[kind].forEach(({id}) => {
                    ids.add(id);
                });
                return ids;
            }));
            /**
             * A tab the server opened on its own, like watch mode's, appears as a live session
             * first.
             */
            /**
             * One pass finds both whether any session is missing and which still need a reload.
             * This runs on every pane group render, so it avoids an array per question.
             */
            let unlistedSessionIds: string[] | undefined;
            const hasMissingSession = sessionStatuses.reduce(
                (foundMissingSession, {kind, sessionId}) => {
                    if (!sessionId || idsByKind[kind].has(sessionId)) {
                        return foundMissingSession;
                    }
                    if (!folderWide.reloadedSessionIds.has(sessionId)) {
                        unlistedSessionIds ??= [];
                        unlistedSessionIds.push(sessionId);
                    }
                    return true;
                },
                false,
            );
            if (!hasMissingSession) {
                sessions.lastKnownStatuses = sessionStatuses;
                return;
            } else if (!unlistedSessionIds) {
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
