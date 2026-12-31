import {
    folderInfoShape,
    foldersEndpoint,
    PaneKind,
    PaneStatus,
    settingsEndpoint,
    settingsShape,
    updateCheckEndpoint,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, wait, type MaybePromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {convertDuration} from 'date-vir';
import {client} from './api-client.js';
import {createFolderData, isServedBuildOutdated} from './folder-data.js';
import {localStorageClient} from './local-storage-client.js';

function createListing({
    folderPath,
    settingsRevision,
    accountSettingsRevision,
}: Readonly<{
    folderPath: string;
    settingsRevision: number;
    accountSettingsRevision?: number | undefined;
}>) {
    return {
        ...foldersEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData.default,
        folders: [
            {
                ...folderInfoShape.default,
                path: folderPath,
            },
        ],
        repos: [],
        settingsRevision,
        accountSettingsRevision,
    };
}

describe(createFolderData.name, () => {
    it('retains equal nested folder status and publishes Git and session changes', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const folderPath = '/checkout';
        const listing = createListing({
            folderPath,
            settingsRevision: 1,
        });
        let dirty = false;
        let sessionStatus = PaneStatus.Idle;
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                return Response.json({
                    ...listing,
                    folders: listing.folders.map((folder) => {
                        return {
                            ...folder,
                            git: {
                                ...folder.git,
                                dirty,
                            },
                            sessionStatuses: [
                                {
                                    kind: PaneKind.Shell,
                                    sessionId: 'shell-1',
                                    status: sessionStatus,
                                },
                            ],
                        };
                    }),
                });
            } else if (path === updateCheckEndpoint.path) {
                return Response.json(
                    updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok]
                        .responseData.default,
                );
            }
            assert.strictEquals(path, settingsEndpoint.path);
            return Response.json(settingsShape.default);
        };

        const folderData = createFolderData();
        try {
            await folderData.refresh();
            const original = folderData.value.folderInfo.get(folderPath);
            assert.isDefined(original);
            await folderData.refresh();
            assert.strictEquals(folderData.value.folderInfo.get(folderPath), original);

            dirty = true;
            await folderData.refresh();
            assert.strictEquals(
                folderData.value.folderInfo.get(folderPath)?.sessionStatuses,
                original.sessionStatuses,
            );
            assert.deepEquals(
                {
                    live: folderData.value.folderInfo.get(folderPath)?.git.dirty,
                    saved: localStorageClient.sidebarSnapshot.read()?.folders[0]?.git.dirty,
                },
                {
                    live: true,
                    saved: true,
                },
            );

            sessionStatus = PaneStatus.Busy;
            await folderData.refresh();
            assert.deepEquals(
                {
                    live: folderData.value.folderInfo.get(folderPath)?.sessionStatuses[0]?.status,
                    saved: localStorageClient.sidebarSnapshot.read()?.folders[0]?.sessionStatuses[0]
                        ?.status,
                    previous: original.sessionStatuses[0]?.status,
                },
                {
                    live: PaneStatus.Busy,
                    saved: PaneStatus.Busy,
                    previous: PaneStatus.Idle,
                },
            );
        } finally {
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });

    it('shares the settings read when overlapping listings report the same revisions', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const settingsRequested = new DeferredPromise<undefined>();
        const releaseSettings = new DeferredPromise<undefined>();
        const tracking = {
            settingsRequests: 0,
            folderPath: '/initial',
        };
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                return Response.json(
                    createListing({
                        folderPath: tracking.folderPath,
                        settingsRevision: 1,
                        accountSettingsRevision: 1,
                    }),
                );
            } else if (path === updateCheckEndpoint.path) {
                return Response.json(
                    updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok]
                        .responseData.default,
                );
            }
            assert.strictEquals(path, settingsEndpoint.path);
            tracking.settingsRequests++;
            settingsRequested.resolve(undefined);
            return releaseSettings.promise.then(() => Response.json(settingsShape.default));
        };

        const folderData = createFolderData();
        try {
            await settingsRequested.promise;
            tracking.folderPath = '/latest';
            const refresh = folderData.refresh();
            await wait({
                milliseconds: 1,
            });
            releaseSettings.resolve(undefined);
            await refresh;
            assert.deepEquals(
                {
                    requests: tracking.settingsRequests,
                    paths: [...folderData.value.folderInfo.keys()],
                },
                {
                    requests: 1,
                    paths: ['/latest'],
                },
            );
        } finally {
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });

    it('shares a pending settings read across a listing that uses cached settings', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const initialized = new DeferredPromise<undefined>();
        const cachedListing = new DeferredPromise<Response>();
        const settingsRequested = new DeferredPromise<undefined>();
        const releaseSettings = new DeferredPromise<undefined>();
        const listings = [
            Response.json(
                createListing({
                    folderPath: '/initial',
                    settingsRevision: 1,
                    accountSettingsRevision: 1,
                }),
            ),
            cachedListing.promise,
            ...[
                '/newer',
                '/latest',
            ].map((folderPath) => {
                return Response.json(
                    createListing({
                        folderPath,
                        settingsRevision: 1,
                        accountSettingsRevision: 2,
                    }),
                );
            }),
        ];
        let folderReads = 0;
        let settingsReads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                const listing = listings[folderReads++];
                assert.isDefined(listing);
                return listing;
            } else if (path === updateCheckEndpoint.path) {
                return Response.json(
                    updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok]
                        .responseData.default,
                );
            } else {
                assert.strictEquals(path, settingsEndpoint.path);
                if (++settingsReads === 1) {
                    return Response.json({
                        ...settingsShape.default,
                        onlyShowRecent: false,
                    });
                } else {
                    settingsRequested.resolve(undefined);
                    return releaseSettings.promise.then(() => {
                        return Response.json({
                            ...settingsShape.default,
                            onlyShowRecent: true,
                        });
                    });
                }
            }
        };
        const folderData = createFolderData();
        const stopListening = folderData.listen(false, () => {
            initialized.resolve(undefined);
        });
        try {
            await initialized.promise;
            stopListening();
            const cachedRefresh = folderData.refresh();
            const newerRefresh = folderData.refresh();
            await settingsRequested.promise;
            cachedListing.resolve(
                Response.json(
                    createListing({
                        folderPath: '/cached',
                        settingsRevision: 1,
                        accountSettingsRevision: 1,
                    }),
                ),
            );
            await cachedRefresh;

            const latestRefresh = folderData.refresh();
            await wait({
                milliseconds: 1,
            });
            releaseSettings.resolve(undefined);
            await Promise.all([
                newerRefresh,
                latestRefresh,
            ]);

            assert.deepEquals(
                {
                    settingsReads,
                    paths: [...folderData.value.folderInfo.keys()],
                    onlyShowRecent: folderData.value.live?.settings.onlyShowRecent,
                },
                {
                    settingsReads: 2,
                    paths: ['/latest'],
                    onlyShowRecent: true,
                },
            );
        } finally {
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });

    it('shares a settings read while a different revision is also pending', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const firstRead = new DeferredPromise<undefined>();
        const otherRead = new DeferredPromise<undefined>();
        const firstReply = new DeferredPromise<undefined>();
        const otherReply = new DeferredPromise<undefined>();
        let listing = createListing({
            folderPath: '/initial',
            settingsRevision: 1,
            accountSettingsRevision: 1,
        });
        let settingsReads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                return Response.json(listing);
            } else if (path === updateCheckEndpoint.path) {
                return Response.json(
                    updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok]
                        .responseData.default,
                );
            }
            assert.strictEquals(path, settingsEndpoint.path);
            if (++settingsReads === 2) {
                otherRead.resolve(undefined);
                return otherReply.promise.then(() => Response.json(settingsShape.default));
            }
            firstRead.resolve(undefined);
            return firstReply.promise.then(() => {
                return Response.json({
                    ...settingsShape.default,
                    onlyShowRecent: true,
                });
            });
        };
        const folderData = createFolderData();
        try {
            await firstRead.promise;
            listing = createListing({
                folderPath: '/other',
                settingsRevision: 1,
                accountSettingsRevision: 2,
            });
            const otherRefresh = folderData.refresh();
            await otherRead.promise;
            listing = createListing({
                folderPath: '/latest',
                settingsRevision: 1,
                accountSettingsRevision: 1,
            });
            const latestRefresh = folderData.refresh();
            await wait({
                milliseconds: 1,
            });
            firstReply.resolve(undefined);
            await latestRefresh;
            otherReply.resolve(undefined);
            await otherRefresh;

            assert.deepEquals(
                {
                    settingsReads,
                    paths: [...folderData.value.folderInfo.keys()],
                    onlyShowRecent: folderData.value.live?.settings.onlyShowRecent,
                },
                {
                    settingsReads: 2,
                    paths: ['/latest'],
                    onlyShowRecent: true,
                },
            );
        } finally {
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });

    it('keeps the newer folder snapshot when an older settings request finishes late', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const initialized = new DeferredPromise<undefined>();
        const settingsRequested = new DeferredPromise<undefined>();
        const olderSettings = new DeferredPromise<Response>();
        let listing = createListing({
            folderPath: '/initial',
            settingsRevision: 1,
            accountSettingsRevision: 1,
        });
        let respondWithSettings: () => MaybePromise<Response> = () => {
            return Response.json(settingsShape.default);
        };
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                return Response.json(listing);
            } else if (path === updateCheckEndpoint.path) {
                return Response.json(
                    updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok]
                        .responseData.default,
                );
            }
            assert.strictEquals(path, settingsEndpoint.path);
            return respondWithSettings();
        };

        const folderData = createFolderData();
        const stopListening = folderData.listen(false, () => {
            initialized.resolve(undefined);
        });
        try {
            await initialized.promise;
            stopListening();
            assert.isDefined(folderData.value.live);

            listing = createListing({
                folderPath: '/older',
                settingsRevision: 2,
                accountSettingsRevision: 1,
            });
            respondWithSettings = () => {
                settingsRequested.resolve(undefined);
                return olderSettings.promise;
            };
            const olderRefresh = folderData.refresh();
            await settingsRequested.promise;

            listing = createListing({
                folderPath: '/newer',
                settingsRevision: 1,
                accountSettingsRevision: 2,
            });
            respondWithSettings = () => {
                return Response.json({
                    ...settingsShape.default,
                    onlyShowRecent: true,
                });
            };
            await folderData.refresh();
            olderSettings.resolve(Response.json(settingsShape.default));
            await olderRefresh;

            assert.deepEquals(
                {
                    paths: [...folderData.value.folderInfo.keys()],
                    liveHideInactive: folderData.value.live.settings.onlyShowRecent,
                    savedHideInactive:
                        localStorageClient.sidebarSnapshot.read()?.settings.onlyShowRecent,
                },
                {
                    paths: ['/newer'],
                    liveHideInactive: true,
                    savedHideInactive: true,
                },
            );
        } finally {
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });

    it('checks for updates after the clock moves back and ignores an older reply from the same time', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const originalNow = Date.now;
        const startedAtMs = originalNow();
        const replies = {
            initial: new DeferredPromise<Response>(),
            later: new DeferredPromise<Response>(),
            current: new DeferredPromise<Response>(),
        };
        const pendingReplies = [
            replies.initial,
            replies.later,
            replies.current,
        ];
        const updateStatus =
            updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                .default;
        let updateReads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                return Response.json(
                    createListing({
                        folderPath: '/fixture',
                        settingsRevision: 1,
                    }),
                );
            } else if (path === updateCheckEndpoint.path) {
                const reply = pendingReplies[updateReads++];
                assert.isDefined(reply);
                return reply.promise;
            } else {
                assert.strictEquals(path, settingsEndpoint.path);
                return Response.json(settingsShape.default);
            }
        };

        Date.now = () => startedAtMs;
        const folderData = createFolderData();
        try {
            await folderData.refresh();
            Date.now = () => {
                return (
                    startedAtMs +
                    convertDuration(
                        {
                            minutes: 5,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds
                );
            };
            await folderData.refresh();
            Date.now = () => startedAtMs;
            await folderData.refresh();
            assert.strictEquals(updateReads, 3);

            replies.current.resolve(
                Response.json({
                    ...updateStatus,
                    currentVersion: 'current',
                }),
            );
            await wait({
                milliseconds: 1,
            });
            assert.strictEquals(folderData.value.live?.updateStatus?.currentVersion, 'current');

            replies.initial.resolve(
                Response.json({
                    ...updateStatus,
                    currentVersion: 'initial',
                }),
            );
            replies.later.resolve(
                Response.json({
                    ...updateStatus,
                    currentVersion: 'later',
                }),
            );
            await wait({
                milliseconds: 1,
            });
            assert.strictEquals(folderData.value.live.updateStatus.currentVersion, 'current');
        } finally {
            folderData.destroy();
            Date.now = originalNow;
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });

    it('keeps the saved snapshot when settings arrive after cleanup', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const settingsRequested = new DeferredPromise<undefined>();
        const settingsReply = new DeferredPromise<Response>();
        localStorageClient.sidebarSnapshot.write({
            folders: createListing({
                folderPath: '/saved',
                settingsRevision: 1,
            }).folders,
            repos: [],
            settings: settingsShape.default,
        });
        let folderReads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === foldersEndpoint.path) {
                folderReads++;
                return Response.json(
                    createListing({
                        folderPath: '/late',
                        settingsRevision: 2,
                    }),
                );
            } else if (path === updateCheckEndpoint.path) {
                return Response.json(
                    updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok]
                        .responseData.default,
                );
            } else {
                assert.strictEquals(path, settingsEndpoint.path);
                settingsRequested.resolve(undefined);
                return settingsReply.promise;
            }
        };
        const folderData = createFolderData();
        try {
            await settingsRequested.promise;
            const initial = folderData.value;
            folderData.destroy();
            settingsReply.resolve(Response.json(settingsShape.default));
            await wait({
                milliseconds: 1,
            });
            await folderData.refresh();

            assert.deepEquals(
                {
                    folderReads,
                    keptInitialValue: folderData.value === initial,
                    savedPaths: localStorageClient.sidebarSnapshot
                        .read()
                        ?.folders.map(({path}) => path),
                },
                {
                    folderReads: 1,
                    keptInitialValue: true,
                    savedPaths: [
                        '/saved',
                    ],
                },
            );
        } finally {
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        }
    });
});

describe(isServedBuildOutdated.name, () => {
    it('compares the build that index.html serves and skips a failed read', async () => {
        const originalFetch = globalThis.fetch;
        function serve(response: Response) {
            globalThis.fetch = () => Promise.resolve(response);
        }
        function servePage(buildId: string) {
            serve(
                new Response(
                    `<!doctype html><html><head><script type="module" src="${buildId}"></script></head></html>`,
                ),
            );
        }
        try {
            servePage('/index-old.js');
            const isSameBuildOutdated = await isServedBuildOutdated('/index-old.js');
            servePage('/index-new.js');
            const isNewBuildOutdated = await isServedBuildOutdated('/index-old.js');
            const isTestPageOutdated = await isServedBuildOutdated(undefined);
            serve(
                new Response('', {
                    status: HttpStatus.BadGateway,
                }),
            );
            const isFailedReadOutdated = await isServedBuildOutdated('/index-old.js');

            assert.deepEquals(
                {
                    isSameBuildOutdated,
                    isNewBuildOutdated,
                    isTestPageOutdated,
                    isFailedReadOutdated,
                },
                {
                    isSameBuildOutdated: false,
                    isNewBuildOutdated: true,
                    isTestPageOutdated: false,
                    isFailedReadOutdated: false,
                },
            );
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});
