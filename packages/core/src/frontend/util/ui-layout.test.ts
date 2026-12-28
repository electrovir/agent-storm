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
import {defineRememberedSelection} from './local-storage-client.js';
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

            const initialVisibility = layout.value.layout?.enabledActivities;
            assert.isDefined(initialVisibility);
            layout.setActivityBar({
                order: savedLayout.mainTabOrder,
            });
            assert.strictEquals(layout.value.layout?.enabledActivities, initialVisibility);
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
                    order: layout.value.layout.mainTabOrder,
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

    it('saves the activity bar values applied before a queued write starts', async () => {
        const originalFetch = client.fetchOverride;
        const layoutLoaded = new DeferredPromise<undefined>();
        const firstSaveStarted = new DeferredPromise<undefined>();
        const firstSaveResponse = new DeferredPromise<Response>();
        const secondSaveBody = new DeferredPromise<unknown>();
        client.fetchOverride = (_url, request, {path}) => {
            if (path === uiLayoutEndpoint.path) {
                return Response.json(newestLayout);
            }
            assert.strictEquals(path, activityBarSaveEndpoint.path);
            if (!firstSaveStarted.isSettled) {
                firstSaveStarted.resolve(undefined);
                return firstSaveResponse.promise;
            }
            assert.isString(request.body);
            secondSaveBody.resolve(JSON.parse(request.body));
            return Response.json(newestLayout);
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
                order: ['first-write'],
            });
            await firstSaveStarted.promise;

            const order = [...newestLayout.mainTabOrder];
            const enabledActivities = {
                'first-activity': false,
            };
            layout.setActivityBar({
                order,
                enabledActivities,
            });
            order.push('late-activity');
            enabledActivities['first-activity'] = true;
            firstSaveResponse.resolve(Response.json(newestLayout));

            assert.deepEquals(await secondSaveBody.promise, {
                order: newestLayout.mainTabOrder,
                enabledActivities: {
                    'first-activity': false,
                },
            });
        } finally {
            firstSaveResponse.resolve(Response.json(newestLayout));
            layout.destroy();
            folderData.destroy();
            client.fetchOverride = originalFetch;
        }
    });

    it('reads the browser selection only when the window has no usable selection', () => {
        const folderData = new Observable<FolderData>({
            defaultValue: {
                folderInfo: new Map(),
            },
        });
        const layout = createUiLayout(folderData);
        const memory = defineRememberedSelection('fixture');
        const reads = {
            browser: 0,
        };
        const selection = {
            ...memory,
            window: {
                ...memory.window,
                read() {
                    return 'window-selection';
                },
            },
            browser: {
                ...memory.browser,
                read() {
                    reads.browser++;
                    return 'browser-selection';
                },
            },
        };
        try {
            const windowMatch = layout.findRemembered(selection, (value) => value);
            const browserReadsAfterWindow = reads.browser;
            const browserMatch = layout.findRemembered(selection, (value) => {
                return value === 'browser-selection' ? value : undefined;
            });
            assert.deepEquals(
                {
                    windowMatch,
                    browserReadsAfterWindow,
                    browserMatch,
                    browserReads: reads.browser,
                },
                {
                    windowMatch: 'window-selection',
                    browserReadsAfterWindow: 0,
                    browserMatch: 'browser-selection',
                    browserReads: 1,
                },
            );
        } finally {
            layout.destroy();
            folderData.destroy();
        }
    });
});
