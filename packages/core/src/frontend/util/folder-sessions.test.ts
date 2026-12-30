import {
    type FolderSessions,
    folderInfoShape,
    foldersEndpoint,
    PaneKind,
    PaneStatus,
    sessionCloseEndpoint,
    sessionCreateEndpoint,
    sessionListEndpoint,
} from '@agent-storm/common';
import {assert, waitUntil} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, selectFrom, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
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

    it('shares a startup read across pane scopes and reads again after dispatch', async () => {
        const scopedSession = {
            id: 'review',
            name: 'Review tab',
            scope: 'review',
        };
        const sessions = {
            [PaneKind.Shell]: [
                ...initialSessions[PaneKind.Shell],
                scopedSession,
            ],
        };
        const originalFetch = client.fetchOverride;
        const startupResponse = new DeferredPromise<Response>();
        let reads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            assert.strictEquals(path, sessionListEndpoint.path);
            return ++reads === 1 ? startupResponse.promise : Response.json(initialSessions);
        };
        const scoped = createFolderSessions({
            folder: '/repo',
            scope: scopedSession.scope,
        });
        const peer = createFolderSessions({
            folder: '/repo',
            scope: scopedSession.scope,
        });
        const unscoped = createFolderSessions({
            folder: '/repo',
        });
        try {
            await waitUntil(() => !!reads);
            const readsBeforeLaterMount = reads;
            const later = createFolderSessions({
                folder: '/repo',
            });
            try {
                await waitUntil(() => !!later.value.sessions);
                startupResponse.resolve(Response.json(sessions));
                await waitUntil(() => {
                    return (
                        !!unscoped.value.sessions &&
                        !!scoped.value.sessions &&
                        !!peer.value.sessions
                    );
                });

                assert.deepEquals(peer.value.sessions, scoped.value.sessions);
                assert.notStrictEquals(
                    peer.value.sessions?.[PaneKind.Shell],
                    scoped.value.sessions?.[PaneKind.Shell],
                );

                assert.deepEquals(
                    {
                        reads,
                        readsBeforeLaterMount,
                        unscoped: unscoped.value.sessions,
                        scoped: scoped.value.sessions,
                        later: later.value.sessions,
                    },
                    {
                        reads: 2,
                        readsBeforeLaterMount: 1,
                        unscoped: initialSessions,
                        scoped: {
                            [PaneKind.Shell]: [
                                scopedSession,
                            ],
                        },
                        later: initialSessions,
                    },
                );
            } finally {
                later.destroy();
            }
        } finally {
            unscoped.destroy();
            scoped.destroy();
            peer.destroy();
            client.fetchOverride = originalFetch;
        }
    });

    it('shares queued discovery reads across scopes and reads again after dispatch', async () => {
        const watchSession = {
            id: 'watch',
            name: 'Watch tab',
            scope: 'watch',
        };
        const discoveredSessions = {
            [PaneKind.Shell]: [
                ...initialSessions[PaneKind.Shell],
                watchSession,
            ],
        };
        const originalFetch = client.fetchOverride;
        client.fetchOverride = () => Response.json(initialSessions);
        const unscoped = createFolderSessions({
            folder: '/repo',
        });
        const watching = createFolderSessions({
            folder: '/repo',
            scope: 'watch',
        });
        const later = createFolderSessions({
            folder: '/repo',
        });

        try {
            await waitUntil(() => {
                return (
                    !!unscoped.value.sessions && !!watching.value.sessions && !!later.value.sessions
                );
            });
            const firstRead = new DeferredPromise<Response>();
            let reads = 0;
            client.fetchOverride = (_url, _request, {path}) => {
                assert.strictEquals(path, sessionListEndpoint.path);
                return ++reads === 1 ? firstRead.promise : Response.json(discoveredSessions);
            };
            const syncInput = {
                sessionStatuses: [
                    {
                        kind: PaneKind.Shell,
                        sessionId: watchSession.id,
                        status: PaneStatus.Idle,
                    },
                ],
                watchSessionId: watchSession.id,
            };
            unscoped.sync(syncInput);
            watching.sync(syncInput);
            await waitUntil(() => reads > 0);
            const readsBeforeLaterSync = reads;
            later.sync(syncInput);
            await waitUntil(() => {
                return later.value.sessions?.[PaneKind.Shell].some(
                    ({id}) => id === watchSession.id,
                );
            });
            firstRead.resolve(Response.json(discoveredSessions));
            await waitUntil(() => {
                return (
                    unscoped.value.sessions?.[PaneKind.Shell].some(
                        ({id}) => id === watchSession.id,
                    ) && !!watching.value.sessions?.[PaneKind.Shell].length
                );
            });
            assert.deepEquals(
                {
                    readsBeforeLaterSync,
                    reads,
                    unscoped: unscoped.value.sessions,
                    watching: watching.value.sessions,
                },
                {
                    readsBeforeLaterSync: 1,
                    reads: 2,
                    unscoped: discoveredSessions,
                    watching: {
                        [PaneKind.Shell]: [
                            watchSession,
                        ],
                    },
                },
            );
        } finally {
            unscoped.destroy();
            watching.destroy();
            later.destroy();
            client.fetchOverride = originalFetch;
        }
    });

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

    it('recovers a failed startup session read on a fresh folder poll', async () => {
        const originalFetch = client.fetchOverride;
        const startupResponse = new DeferredPromise<Response>();
        const retryResponse = new DeferredPromise<Response>();
        const folderListing = {
            ...foldersEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                .default,
        };
        const startupPoll = {
            sessionStatuses: [],
            watchSessionId: '',
            folderListing,
        };
        let reads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            assert.strictEquals(path, sessionListEndpoint.path);
            return ++reads === 1 ? startupResponse.promise : retryResponse.promise;
        };
        const folderSessions = createFolderSessions({
            folder: '/repo',
        });
        try {
            await waitUntil(() => reads === 1);
            folderSessions.sync(startupPoll);
            await wait({
                milliseconds: 1,
            });
            const readsDuringStartup = reads;

            startupResponse.resolve(
                Response.json('Session list temporarily unavailable.', {
                    status: HttpStatus.ServiceUnavailable,
                }),
            );
            await waitUntil(() => !!folderSessions.value.error);
            folderSessions.sync(startupPoll);
            await wait({
                milliseconds: 1,
            });
            const readsAfterRedraw = reads;

            const nextPoll = {
                ...startupPoll,
                folderListing: {
                    ...folderListing,
                },
            };
            folderSessions.sync(nextPoll);
            folderSessions.sync(nextPoll);
            await wait({
                milliseconds: 1,
            });
            assert.deepEquals(
                {
                    readsDuringStartup,
                    readsAfterRedraw,
                    reads,
                },
                {
                    readsDuringStartup: 1,
                    readsAfterRedraw: 1,
                    reads: 2,
                },
            );

            retryResponse.resolve(Response.json(initialSessions));
            await waitUntil(() => !!folderSessions.value.sessions);
            assert.deepEquals(
                selectFrom(folderSessions.value, {
                    sessions: true,
                    error: true,
                }),
                {
                    sessions: initialSessions,
                    error: undefined,
                },
            );
        } finally {
            folderSessions.destroy();
            client.fetchOverride = originalFetch;
        }
    });

    it('retries failed session discovery on a new poll with the same cached statuses', async () => {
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
        let liveStatusReads = 0;
        const liveStatus = {
            kind: PaneKind.Shell,
            get sessionId() {
                liveStatusReads++;
                return newSession.id;
            },
            status: PaneStatus.Idle,
        };
        const sessionStatuses = [
            liveStatus,
        ];
        const syncInput = {
            sessionStatuses,
            watchSessionId: '',
            folderListing: {
                ...foldersEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                    .default,
                folders: [
                    {
                        ...folderInfoShape.default,
                        path: '/repo',
                        sessionStatuses,
                    },
                ],
            },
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
            const newPoll = {
                ...syncInput,
                folderListing: {
                    ...syncInput.folderListing,
                },
            };
            const publishedFailure = new DeferredPromise<undefined>();
            let readsBeforeNextPoll = 0;
            const stopListening = folderSessions.listen(false, () => {
                if (folderSessions.value.error) {
                    folderSessions.sync(syncInput);
                    readsBeforeNextPoll ||= discoveryReads;
                    folderSessions.sync(newPoll);
                    publishedFailure.resolve(undefined);
                }
            });
            folderSessions.sync(syncInput);
            folderSessions.sync(syncInput);
            folderSessions.sync(newPoll);
            assert.strictEquals(liveStatusReads, 1);
            await publishedFailure.promise;
            assert.strictEquals(discoveryReads, 2);
            await waitUntil(() => !folderSessions.value.error);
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
