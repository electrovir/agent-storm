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
        /** Live sessions already checked or waiting for a reload to finish. */
        reloadedSessionIds: ReadonlyArray<string>;
    }>({
        defaultValue: {
            sessions: undefined,
            error: undefined,
            reloadedSessionIds: [],
        },
    });
    const writeQueue = new PromiseQueue();

    /** Every pane group's sessions, so another group's live ones don't read as missing here. */
    const folderWide: {
        sessions:
            | {
                  all: FolderSessions;
                  idsByKind: Readonly<Record<PaneKind, ReadonlySet<string>>>;
              }
            | undefined;
        updateOrder: number;
        lastAppliedOrder: number;
        /** Pane group renders reuse each folder poll's status array. */
        lastDiscoveryStatuses: ReadonlyArray<Readonly<PaneSessionStatus>> | undefined;
        /** Watch mode's tab, which every pane group of the folder lists whatever its scope. */
        watchSessionId: string;
    } = {
        sessions: undefined,
        updateOrder: 0,
        lastAppliedOrder: 0,
        lastDiscoveryStatuses: undefined,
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

    async function applySessions(request: Promise<FolderSessions>, reloadOrder?: number) {
        try {
            const allSessions = await request;
            const sessions = filterToScope(allSessions);
            if (reloadOrder != undefined && reloadOrder < folderWide.lastAppliedOrder) {
                return sessions;
            }
            folderWide.lastAppliedOrder = reloadOrder ?? ++folderWide.updateOrder;
            folderWide.sessions = {
                all: allSessions,
                idsByKind: mapEnumToObject(PaneKind, (kind) => {
                    return new Set(allSessions[kind].map(({id}) => id));
                }),
            };
            update({
                sessions,
                error: undefined,
            });
            return sessions;
        } catch (error) {
            if (reloadOrder == undefined || reloadOrder >= folderWide.lastAppliedOrder) {
                reportError(error);
            }
            return undefined;
        }
    }

    function reload() {
        const reloadOrder = ++folderWide.updateOrder;
        return applySessions(
            fetchApi(sessionListEndpoint, HttpMethod.Post, {
                requestData: {
                    folder,
                },
            }),
            reloadOrder,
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
        }: Readonly<{
            sessionStatuses: ReadonlyArray<Readonly<PaneSessionStatus>>;
            watchSessionId: string;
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
            if (!sessions || folderWide.lastDiscoveryStatuses === sessionStatuses) {
                return;
            }
            const {reloadedSessionIds} = observable.value;
            /**
             * A tab the server opened on its own, like watch mode's, appears as a live session
             * first.
             */
            const unlistedSessionIds = sessionStatuses
                .filter(({kind, sessionId}) => {
                    return (
                        !!sessionId &&
                        !sessions.idsByKind[kind].has(sessionId) &&
                        !reloadedSessionIds.includes(sessionId)
                    );
                })
                .map(({sessionId}) => sessionId);
            if (!unlistedSessionIds.length) {
                return;
            }
            folderWide.lastDiscoveryStatuses = sessionStatuses;
            update({
                reloadedSessionIds: [
                    ...reloadedSessionIds,
                    ...unlistedSessionIds,
                ],
            });
            void reload().then((updatedSessions) => {
                if (!updatedSessions) {
                    update({
                        reloadedSessionIds: observable.value.reloadedSessionIds.filter(
                            (sessionId) => !unlistedSessionIds.includes(sessionId),
                        ),
                    });
                }
            });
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
