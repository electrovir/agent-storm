import {
    folderInfoShape,
    foldersEndpoint,
    settingsEndpoint,
    settingsShape,
    SidebarSorting,
    updateCheckEndpoint,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, wait, type MaybePromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {client} from './api-client.js';
import {createFolderData} from './folder-data.js';
import {localStorageClient} from './local-storage-client.js';

function createListing({
    folderPath,
    settingsRevision,
}: Readonly<{
    folderPath: string;
    settingsRevision: number;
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
    };
}

describe(createFolderData.name, () => {
    it('keeps the newer folder snapshot when an older settings request finishes late', async () => {
        const originalFetch = client.fetchOverride;
        const originalSnapshot = localStorageClient.sidebarSnapshot.read();
        const initialized = new DeferredPromise<undefined>();
        const settingsRequested = new DeferredPromise<undefined>();
        const olderSettings = new DeferredPromise<Response>();
        let listing = createListing({
            folderPath: '/initial',
            settingsRevision: 1,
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
            });
            respondWithSettings = () => {
                settingsRequested.resolve(undefined);
                return olderSettings.promise;
            };
            const olderRefresh = folderData.refresh();
            await settingsRequested.promise;

            listing = createListing({
                folderPath: '/newer',
                settingsRevision: 3,
            });
            respondWithSettings = () => {
                return Response.json({
                    ...settingsShape.default,
                    sidebarSorting: SidebarSorting.Status,
                });
            };
            await folderData.refresh();
            olderSettings.resolve(Response.json(settingsShape.default));
            await olderRefresh;

            assert.deepEquals(
                {
                    paths: [...folderData.value.folderInfo.keys()],
                    liveSorting: folderData.value.live.settings.sidebarSorting,
                    savedSorting:
                        localStorageClient.sidebarSnapshot.read()?.settings.sidebarSorting,
                },
                {
                    paths: ['/newer'],
                    liveSorting: SidebarSorting.Status,
                    savedSorting: SidebarSorting.Status,
                },
            );
        } finally {
            folderData.destroy();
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
