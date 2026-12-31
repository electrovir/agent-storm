import {
    activityBarSaveEndpoint,
    foldersEndpoint,
    hiddenPullRequestSaveEndpoint,
    publicUserShape,
    settingsShape,
    tabLayoutSaveEndpoint,
    uiLayoutEndpoint,
    uiLayoutShape,
    UserRole,
    type PublicUser,
} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {Observable} from 'element-vir';
import {client} from './api-client.js';
import {type FolderData} from './folder-data.js';
import {defineRememberedSelection} from './local-storage-client.js';
import {createTabLayout, splitTabLayout} from './tab-layout.js';
import {createUiLayout} from './ui-layout.js';

const newestLayout = {
    ...uiLayoutShape.default,
    mainTabOrder: [
        'second-activity',
        'first-activity',
    ],
};

function folderDataWithLayoutRevision(
    uiLayoutRevision: number,
    user?: PublicUser | undefined,
): FolderData {
    return {
        folderInfo: new Map(),
        live: {
            listing: {
                ...foldersEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                    .default,
                uiLayoutRevision,
                user,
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
            await wait({
                milliseconds: 1,
            });
            const newerLayoutLoaded = new DeferredPromise<undefined>();
            const stopWaiting = layout.listen(false, () => {
                newerLayoutLoaded.resolve(undefined);
            });
            folderData.setValue(folderDataWithLayoutRevision(3));
            /** Waits on the layout itself: a fixed delay lost the race on a busy machine. */
            await newerLayoutLoaded.promise;
            stopWaiting();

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

    [
        {
            reason: 'a newer revision',
            nextPoll: folderDataWithLayoutRevision(3),
        },
        {
            reason: 'restricted folder access',
            nextPoll: folderDataWithLayoutRevision(2, {
                ...publicUserShape.default,
                role: UserRole.Restricted,
            }),
        },
    ].forEach(({reason, nextPoll}) => {
        it(`reuses a tab save response and fetches again for ${reason}`, async () => {
            const originalFetch = client.fetchOverride;
            const folder = '/fixture';
            const {shared, selection} = splitTabLayout(createTabLayout([]));
            const initial = {
                ...newestLayout,
                tabLayouts: {
                    [folder]: shared,
                },
                tabSelections: {
                    [folder]: selection,
                },
            };
            const saved = {
                ...initial,
                mainTabOrder: ['saved-tab'],
                tabLayouts: {
                    [folder]: {
                        ...shared,
                        nextNodeId: shared.nextNodeId + 1,
                    },
                },
            };
            const remote = {
                ...saved,
                mainTabOrder: ['remote-tab'],
            };
            let layoutReads = 0;
            client.fetchOverride = (_url, _request, {path}) => {
                if (path === tabLayoutSaveEndpoint.path) {
                    return Response.json({
                        ...saved,
                        uiLayoutRevision: 2,
                    });
                }
                assert.strictEquals(path, uiLayoutEndpoint.path);
                return Response.json(++layoutReads === 1 ? initial : remote);
            };
            const folderData = new Observable<FolderData>({
                equalityCheck: undefined,
                defaultValue: folderDataWithLayoutRevision(1),
            });
            const layout = createUiLayout(folderData);
            function waitForFirstTab(tab: string) {
                const loaded = new DeferredPromise<undefined>();
                const stop = layout.listen(true, ({layout}) => {
                    if (layout?.mainTabOrder[0] === tab) {
                        loaded.resolve(undefined);
                    }
                });
                return loaded.promise.finally(stop);
            }
            try {
                await waitForFirstTab(assertWrap.isDefined(initial.mainTabOrder[0]));
                layout.updateTabLayout({
                    folder,
                    update(current) {
                        return {
                            ...assertWrap.isDefined(current),
                            nextNodeId: saved.tabLayouts[folder].nextNodeId,
                        };
                    },
                });
                await waitForFirstTab('saved-tab');
                folderData.setValue(folderDataWithLayoutRevision(2));
                await wait({
                    milliseconds: 1,
                });
                const readsAfterMatchingPoll = layoutReads;
                assert.deepEquals(layout.value.layout, saved);

                folderData.setValue(nextPoll);
                await waitForFirstTab('remote-tab');
                assert.deepEquals(
                    {
                        readsAfterMatchingPoll,
                        layoutReads,
                    },
                    {
                        readsAfterMatchingPoll: 1,
                        layoutReads: 2,
                    },
                );
            } finally {
                layout.destroy();
                folderData.destroy();
                client.fetchOverride = originalFetch;
            }
        });
    });

    it('saves a write that a listener makes after the write it heard', async () => {
        const originalFetch = client.fetchOverride;
        const folder = '/fixture';
        const {shared} = splitTabLayout(createTabLayout([]));
        const initial = {
            ...newestLayout,
            tabLayouts: {
                [folder]: shared,
            },
        };
        const layoutLoaded = new DeferredPromise<undefined>();
        const bothSaved = new DeferredPromise<undefined>();
        const savedNodeIds: number[] = [];
        client.fetchOverride = (_url, request, {path}) => {
            if (path === uiLayoutEndpoint.path) {
                return Response.json(initial);
            }
            assert.strictEquals(path, tabLayoutSaveEndpoint.path);
            assert.isString(request.body);
            savedNodeIds.push(JSON.parse(request.body).layout.nextNodeId);
            if (savedNodeIds.length === 2) {
                bothSaved.resolve(undefined);
            }
            return Response.json(initial);
        };
        const folderData = new Observable<FolderData>({
            equalityCheck: undefined,
            defaultValue: folderDataWithLayoutRevision(1),
        });
        const layout = createUiLayout(folderData);
        function addNode() {
            layout.updateTabLayout({
                folder,
                update(current) {
                    const existing = assertWrap.isDefined(current);
                    return {
                        ...existing,
                        nextNodeId: existing.nextNodeId + 1,
                    };
                },
            });
        }
        const stopLoading = layout.listen(false, () => {
            layoutLoaded.resolve(undefined);
        });
        try {
            await layoutLoaded.promise;
            stopLoading();
            let hasWritten = false;
            layout.listen(false, () => {
                if (!hasWritten) {
                    hasWritten = true;
                    addNode();
                }
            });
            addNode();
            await bothSaved.promise;

            assert.deepEquals(savedNodeIds, [
                shared.nextNodeId + 1,
                shared.nextNodeId + 2,
            ]);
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

    it('hides a PR right away, then shows the PRs another window hid too', async () => {
        const originalFetch = client.fetchOverride;
        const layoutLoaded = new DeferredPromise<undefined>();
        const saveBody = new DeferredPromise<unknown>();
        const saveResponse = new DeferredPromise<Response>();
        client.fetchOverride = (_url, request, {path}) => {
            if (path === uiLayoutEndpoint.path) {
                return Response.json(newestLayout);
            }
            assert.strictEquals(path, hiddenPullRequestSaveEndpoint.path);
            assert.isString(request.body);
            saveBody.resolve(JSON.parse(request.body));
            return saveResponse.promise;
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
            layout.setPullRequestHidden({
                key: 'owner/repo/1',
                isHidden: true,
            });
            const hiddenBeforeSave = layout.value.layout?.hiddenPullRequests;
            const savedBody = await saveBody.promise;

            const saveApplied = new DeferredPromise<undefined>();
            const stopWaiting = layout.listen(false, () => {
                saveApplied.resolve(undefined);
            });
            const savedHidden = [
                'owner/other-window/2',
                'owner/repo/1',
            ];
            saveResponse.resolve(
                Response.json({
                    ...newestLayout,
                    hiddenPullRequests: savedHidden,
                }),
            );
            await saveApplied.promise;
            stopWaiting();

            assert.deepEquals(
                {
                    hiddenBeforeSave,
                    savedBody,
                    hiddenAfterSave: layout.value.layout?.hiddenPullRequests,
                },
                {
                    hiddenBeforeSave: ['owner/repo/1'],
                    savedBody: {
                        key: 'owner/repo/1',
                        isHidden: true,
                    },
                    hiddenAfterSave: savedHidden,
                },
            );
        } finally {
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
