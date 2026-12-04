import {
    type FolderSessions,
    PaneKind,
    PaneStatus,
    sessionCloseEndpoint,
    sessionCreateEndpoint,
    sessionListEndpoint,
} from '@agent-storm/common';
import {assert, waitUntil} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, selectFrom, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {client} from './api-client.js';
import {createFolderSessions} from './folder-sessions.js';

describe(createFolderSessions.name, () => {
    const initialSessions: FolderSessions = {
        [PaneKind.Shell]: [
            {
                id: 'original',
                name: 'Original tab',
            },
        ],
    };

    it('keeps a tab closed when a create response is delayed', async () => {
        const newSession = {
            id: 'created',
            name: '',
        };
        const createdSessions: FolderSessions = {
            [PaneKind.Shell]: [
                ...initialSessions[PaneKind.Shell],
                newSession,
            ],
        };
        const closedSessions: FolderSessions = {
            [PaneKind.Shell]: [
                newSession,
            ],
        };
        const originalFetch = client.fetchOverride;
        client.fetchOverride = () => Response.json(initialSessions);
        const folderSessions = createFolderSessions({
            folder: '/repo',
        });
        try {
            await folderSessions.reload();
            const createResponse = new DeferredPromise<Response>();
            client.fetchOverride = (_url, _request, {path}) => {
                if (path === sessionCreateEndpoint.path) {
                    return createResponse.promise;
                }
                assert.strictEquals(path, sessionCloseEndpoint.path);
                return Response.json(closedSessions);
            };
            const creating = folderSessions.create(PaneKind.Shell);
            const closing = folderSessions.close({
                kind: PaneKind.Shell,
                sessionId: 'original',
            });
            await wait({
                milliseconds: 1,
            });
            createResponse.resolve(Response.json(createdSessions));

            assert.deepEquals(
                {
                    created: await creating,
                    closed: await closing,
                    displayed: folderSessions.value.sessions,
                },
                {
                    created: createdSessions,
                    closed: closedSessions,
                    displayed: closedSessions,
                },
            );
        } finally {
            folderSessions.destroy();
            client.fetchOverride = originalFetch;
        }
    });

    it('keeps a newly created tab when an earlier reload finishes late', async () => {
        const updatedSessions: FolderSessions = {
            ...initialSessions,
            [PaneKind.Shell]: [
                ...initialSessions[PaneKind.Shell],
                {
                    id: 'created',
                    name: '',
                },
            ],
        };
        const originalFetch = client.fetchOverride;
        client.fetchOverride = () => Response.json(initialSessions);
        const folderSessions = createFolderSessions({
            folder: '/repo',
        });
        try {
            await folderSessions.reload();
            const staleResponse = new DeferredPromise<Response>();
            client.fetchOverride = (_url, _request, endpoint) => {
                if (endpoint.path === sessionListEndpoint.path) {
                    return staleResponse.promise;
                }
                assert.strictEquals(endpoint.path, sessionCreateEndpoint.path);
                return Response.json(updatedSessions);
            };
            const reload = folderSessions.reload();
            const created = await folderSessions.create(PaneKind.Shell);
            staleResponse.resolve(Response.json(initialSessions));
            await reload;

            assert.deepEquals(
                {
                    created,
                    displayed: folderSessions.value.sessions,
                },
                {
                    created: updatedSessions,
                    displayed: updatedSessions,
                },
            );
        } finally {
            folderSessions.destroy();
            client.fetchOverride = originalFetch;
        }
    });

    [
        {
            outcome: 'answers late',
            body: initialSessions,
            status: HttpStatus.Ok,
        },
        {
            outcome: 'fails late',
            body: 'Session list temporarily unavailable.',
            status: HttpStatus.ServiceUnavailable,
        },
    ].forEach(({outcome, body, status}) => {
        it(`keeps the newer pane list when an earlier reload ${outcome}`, async () => {
            const newerSessions: FolderSessions = {
                [PaneKind.Shell]: [
                    {
                        id: 'replacement',
                        name: 'Replacement tab',
                    },
                ],
            };
            const originalFetch = client.fetchOverride;
            client.fetchOverride = () => Response.json(initialSessions);
            const folderSessions = createFolderSessions({
                folder: '/repo',
            });
            try {
                await folderSessions.reload();
                const olderResponse = new DeferredPromise<Response>();
                let reloadReads = 0;
                client.fetchOverride = () => {
                    return ++reloadReads === 1
                        ? olderResponse.promise
                        : Response.json(newerSessions);
                };
                const olderReload = folderSessions.reload();
                await folderSessions.reload();
                olderResponse.resolve(
                    Response.json(body, {
                        status,
                    }),
                );
                await olderReload;

                assert.deepEquals(
                    selectFrom(folderSessions.value, {
                        sessions: true,
                        error: true,
                    }),
                    {
                        sessions: newerSessions,
                        error: undefined,
                    },
                );
            } finally {
                folderSessions.destroy();
                client.fetchOverride = originalFetch;
            }
        });
    });

    it('checks the same live statuses again after the saved session list changes', async () => {
        const originalFetch = client.fetchOverride;
        client.fetchOverride = () => Response.json(initialSessions);
        const folderSessions = createFolderSessions({
            folder: '/repo',
        });
        try {
            await folderSessions.reload();
            const syncInput = {
                sessionStatuses: [
                    {
                        kind: PaneKind.Shell,
                        sessionId: 'original',
                        status: PaneStatus.Idle,
                    },
                ],
                watchSessionId: '',
            };
            folderSessions.sync(syncInput);

            let sessionReads = 0;
            client.fetchOverride = (_url, _request, {path}) => {
                assert.strictEquals(path, sessionListEndpoint.path);
                return Response.json(
                    ++sessionReads === 1
                        ? {
                              [PaneKind.Shell]: [],
                          }
                        : initialSessions,
                );
            };
            await folderSessions.reload();
            const beforeDiscovery = folderSessions.value;
            folderSessions.sync(syncInput);
            assert.strictEquals(folderSessions.value, beforeDiscovery);
            await waitUntil(() => {
                return (
                    sessionReads === 2 && !!folderSessions.value.sessions?.[PaneKind.Shell].length
                );
            });
            assert.deepEquals(folderSessions.value.sessions, initialSessions);
        } finally {
            folderSessions.destroy();
            client.fetchOverride = originalFetch;
        }
    });

    it('retries a failed session discovery when a newer folder poll arrives as the error publishes', async () => {
        const newSession = {
            id: 'discovered',
            name: 'Discovered tab',
        };
        const updatedSessions: FolderSessions = {
            [PaneKind.Shell]: [
                ...initialSessions[PaneKind.Shell],
                newSession,
            ],
        };
        const liveStatus = {
            kind: PaneKind.Shell,
            sessionId: newSession.id,
            status: PaneStatus.Idle,
        };
        const syncInput = {
            sessionStatuses: [
                liveStatus,
            ],
            watchSessionId: '',
        };
        const originalFetch = client.fetchOverride;
        client.fetchOverride = () => Response.json(initialSessions);
        const folderSessions = createFolderSessions({
            folder: '/repo',
        });
        try {
            await folderSessions.reload();
            let discoveryReads = 0;
            client.fetchOverride = (_url, _request, {path}) => {
                assert.strictEquals(path, sessionListEndpoint.path);
                return ++discoveryReads === 1
                    ? Response.json('Session list temporarily unavailable.', {
                          status: HttpStatus.ServiceUnavailable,
                      })
                    : Response.json(updatedSessions);
            };
            const newerStatuses = {
                ...syncInput,
                sessionStatuses: [
                    {
                        ...liveStatus,
                        status: PaneStatus.Busy,
                    },
                ],
            };
            let readsBeforeNextPoll = 0;
            const stopListening = folderSessions.listen(false, () => {
                if (folderSessions.value.error) {
                    folderSessions.sync(syncInput);
                    readsBeforeNextPoll ||= discoveryReads;
                    folderSessions.sync(newerStatuses);
                }
            });
            folderSessions.sync(syncInput);
            folderSessions.sync(syncInput);
            await waitUntil(() => discoveryReads === 2 && !folderSessions.value.error);
            stopListening();
            assert.deepEquals(
                {
                    readsBeforeNextPoll,
                    discoveryReads,
                    ...selectFrom(folderSessions.value, {
                        sessions: true,
                        error: true,
                    }),
                },
                {
                    readsBeforeNextPoll: 1,
                    discoveryReads: 2,
                    sessions: updatedSessions,
                    error: undefined,
                },
            );
        } finally {
            folderSessions.destroy();
            client.fetchOverride = originalFetch;
        }
    });
});
