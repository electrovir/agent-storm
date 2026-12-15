import {
    activityBarSaveEndpoint,
    foldersEndpoint,
    settingsShape,
    uiLayoutEndpoint,
    uiLayoutShape,
} from '@agent-storm/common';
import {assert, check, waitUntil} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {Observable} from 'element-vir';
import {client} from './api-client.js';
import {type FolderData} from './folder-data.js';
import {createUiLayout} from './ui-layout.js';

const newestLayout = {
    ...uiLayoutShape.default,
    mainTabOrder: [
        'second-activity',
        'first-activity',
    ],
};

function folderDataWithLayoutRevision(uiLayoutRevision: number): FolderData {
    return {
        folderInfo: new Map(),
        live: {
            listing: {
                ...foldersEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                    .default,
                uiLayoutRevision,
            },
            settings: settingsShape.default,
            updateStatus: undefined,
        },
    };
}

describe(createUiLayout.name, () => {
    [
        {
            outcome: 'answers late',
            body: {
                ...newestLayout,
                mainTabOrder: newestLayout.mainTabOrder.toReversed(),
            },
            status: HttpStatus.Ok,
        },
        {
            outcome: 'fails late',
            body: 'Layout temporarily unavailable.',
            status: HttpStatus.ServiceUnavailable,
        },
    ].forEach(({outcome, body, status}) => {
        it(`keeps the newer layout when an older request ${outcome}`, async () => {
            const originalFetch = client.fetchOverride;
            const olderResponse = new DeferredPromise<Response>();
            const layoutLoaded = new DeferredPromise<undefined>();
            let layoutReads = 0;
            client.fetchOverride = (_url, _request, {path}) => {
                assert.strictEquals(path, uiLayoutEndpoint.path);
                return ++layoutReads === 1 ? olderResponse.promise : Response.json(newestLayout);
            };
            const folderData = new Observable<FolderData>({
                equalityCheck: undefined,
                defaultValue: {
                    folderInfo: new Map(),
                },
            });
            const layout = createUiLayout(folderData);
            const stopListening = layout.listen(false, () => {
                layoutLoaded.resolve(undefined);
            });
            try {
                folderData.setValue(folderDataWithLayoutRevision(1));
                folderData.setValue(folderDataWithLayoutRevision(2));
                await layoutLoaded.promise;
                stopListening();

                olderResponse.resolve(
                    Response.json(body, {
                        status,
                    }),
                );
                await wait({
                    milliseconds: 1,
                });
                folderData.setValue(folderDataWithLayoutRevision(2));
                await wait({
                    milliseconds: 1,
                });

                assert.deepEquals(
                    {
                        layoutReads,
                        order: layout.value.layout?.mainTabOrder,
                    },
                    {
                        layoutReads: 2,
                        order: newestLayout.mainTabOrder,
                    },
                );
            } finally {
                layout.destroy();
                folderData.destroy();
                client.fetchOverride = originalFetch;
            }
        });
    });

    it('loads a newer revision on the next poll after a local save', async () => {
        const originalFetch = client.fetchOverride;
        const saveResponse = new DeferredPromise<Response>();
        const layoutLoaded = new DeferredPromise<undefined>();
        const savedLayout = {
            ...newestLayout,
            mainTabOrder: [
                'local-update',
            ],
        };
        let layoutReads = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            if (path === activityBarSaveEndpoint.path) {
                return saveResponse.promise;
            }
            assert.strictEquals(path, uiLayoutEndpoint.path);
            return Response.json(
                ++layoutReads === 1
                    ? {
                          ...newestLayout,
                          mainTabOrder: newestLayout.mainTabOrder.toReversed(),
                      }
                    : newestLayout,
            );
        };
        const folderData = new Observable<FolderData>({
            equalityCheck: undefined,
            defaultValue: folderDataWithLayoutRevision(1),
        });
        const layout = createUiLayout(folderData);
        const stopListening = layout.listen(false, () => {
            layoutLoaded.resolve(undefined);
        });
        try {
            await layoutLoaded.promise;
            stopListening();

            layout.setActivityBar({
                order: savedLayout.mainTabOrder,
            });
            folderData.setValue(folderDataWithLayoutRevision(3));
            await wait({
                milliseconds: 1,
            });
            const readsDuringSave = layoutReads;

            saveResponse.resolve(Response.json(savedLayout));
            /**
             * Polls until the layout loads, as the app does. A single poll after a fixed delay hung
             * when the save hadn't finished yet: that poll was skipped and none came after it.
             */
            await waitUntil.isTrue(
                () => {
                    folderData.setValue(folderDataWithLayoutRevision(3));
                    return check.deepEquals(
                        layout.value.layout?.mainTabOrder,
                        newestLayout.mainTabOrder,
                    );
                },
                {
                    interval: {
                        milliseconds: 1,
                    },
                    timeout: {
                        seconds: 10,
                    },
                },
            );

            assert.deepEquals(
                {
                    layoutReads,
                    readsDuringSave,
                    order: layout.value.layout?.mainTabOrder,
                },
                {
                    layoutReads: 2,
                    readsDuringSave: 1,
                    order: newestLayout.mainTabOrder,
                },
            );
        } finally {
            layout.destroy();
            folderData.destroy();
            client.fetchOverride = originalFetch;
        }
    });
});
