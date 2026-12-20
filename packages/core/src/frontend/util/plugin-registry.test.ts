import {
    foldersEndpoint,
    PluginDecision,
    pluginDecisionEndpoint,
    pluginEntryShape,
    pluginManifestShape,
    pluginsEndpoint,
    pluginsResponseShape,
    PluginStatus,
    settingsEndpoint,
    settingsShape,
    uiLayoutEndpoint,
    uiLayoutShape,
    updateCheckEndpoint,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise, HttpStatus, wait, type MaybePromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {ViraThemeClient} from 'vira';
import {client} from './api-client.js';
import {createFolderData} from './folder-data.js';
import {localStorageClient} from './local-storage-client.js';
import {createPaneRestarts} from './pane-restarts.js';
import {createPluginRegistry} from './plugin-registry.js';
import {createUiLayout} from './ui-layout.js';

function createCatalog(status: PluginStatus) {
    return {
        ...pluginsResponseShape.default,
        plugins: [
            {
                ...pluginEntryShape.default,
                id: 'fixture-plugin',
                status,
            },
        ],
        decisions: [],
    };
}

const startupRevision = 'current-revision';

function createRegistryFixture(
    readPluginResponse: (path: string) => MaybePromise<Response>,
    folderListingReady?: Promise<unknown>,
) {
    const originalFetch = client.fetchOverride;
    const originalSnapshot = localStorageClient.sidebarSnapshot.read();
    let pluginsRevision = startupRevision;
    client.fetchOverride = (_url, _request, {path}) => {
        if (path === foldersEndpoint.path) {
            const response = Response.json({
                ...foldersEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                    .default,
                pluginsRevision,
            });
            return folderListingReady ? folderListingReady.then(() => response) : response;
        } else if (path === settingsEndpoint.path) {
            return Response.json(settingsShape.default);
        } else if (path === updateCheckEndpoint.path) {
            return Response.json(
                updateCheckEndpoint.requests[HttpMethod.Get].responses[HttpStatus.Ok].responseData
                    .default,
            );
        } else if (path === uiLayoutEndpoint.path) {
            return Response.json(uiLayoutShape.default);
        } else {
            return readPluginResponse(path);
        }
    };
    const folderData = createFolderData();
    const uiLayout = createUiLayout(folderData);
    const paneRestarts = createPaneRestarts(folderData);
    const themeClient = new ViraThemeClient({
        applyTheme() {
            return undefined;
        },
    });
    const registry = createPluginRegistry({
        hostPanes: [],
        services: {
            folderData,
            uiLayout,
            paneRestarts,
            themeClient,
        },
        navigate() {
            return undefined;
        },
    });
    return {
        registry,
        async refresh(revision = pluginsRevision) {
            pluginsRevision = revision;
            await folderData.refresh();
        },
        destroy() {
            registry.destroy();
            themeClient.destroy();
            paneRestarts.destroy();
            uiLayout.destroy();
            folderData.destroy();
            client.fetchOverride = originalFetch;
            localStorageClient.sidebarSnapshot.write(originalSnapshot);
        },
    };
}

describe(createPluginRegistry.name, () => {
    it('lists only plugins with a manifest awaiting approval, in catalog order', async () => {
        const catalog = {
            ...pluginsResponseShape.default,
            revision: startupRevision,
            plugins: [
                PluginStatus.Changed,
                PluginStatus.Active,
                PluginStatus.Blocked,
                PluginStatus.NeedsApproval,
                PluginStatus.NeedsApproval,
            ].map((status, index) => {
                return {
                    ...pluginEntryShape.default,
                    id: `plugin-${index}`,
                    status,
                    manifest:
                        index === 4
                            ? undefined
                            : {
                                  ...pluginManifestShape.default,
                                  activities: [],
                                  panes: [],
                              },
                };
            }),
        };
        const fixture = createRegistryFixture((path) => {
            assert.strictEquals(path, pluginsEndpoint.path);
            return Response.json(catalog);
        });
        const loaded = new DeferredPromise<undefined>();
        const stopListening = fixture.registry.listen(true, ({response}) => {
            if (response) {
                loaded.resolve(undefined);
            }
        });
        try {
            await loaded.promise;
            assert.deepEquals(
                fixture.registry.value.pendingPlugins.map(({id}) => id),
                [
                    'plugin-0',
                    'plugin-3',
                ],
            );
        } finally {
            stopListening();
            fixture.destroy();
        }
    });

    it('reuses a catalog that already has the reported revision', async () => {
        const folderListingReady = new DeferredPromise<undefined>();
        const initialCatalog = {
            ...createCatalog(PluginStatus.Disabled),
            revision: startupRevision,
        };
        const changedCatalog = {
            ...createCatalog(PluginStatus.Blocked),
            revision: 'received-revision',
        };
        let catalogReads = 0;
        const fixture = createRegistryFixture((path) => {
            assert.strictEquals(path, pluginsEndpoint.path);
            return Response.json(++catalogReads === 1 ? initialCatalog : changedCatalog);
        }, folderListingReady.promise);
        const initialLoaded = new DeferredPromise<undefined>();
        const changedLoaded = new DeferredPromise<undefined>();
        const stopListening = fixture.registry.listen(true, ({response}) => {
            if (response?.revision === initialCatalog.revision) {
                initialLoaded.resolve(undefined);
            } else if (response?.revision === changedCatalog.revision) {
                changedLoaded.resolve(undefined);
            }
        });
        try {
            await initialLoaded.promise;
            folderListingReady.resolve(undefined);
            await fixture.refresh();
            const startupReads = catalogReads;

            await fixture.refresh('requested-revision');
            await changedLoaded.promise;
            await fixture.refresh(changedCatalog.revision);
            assert.deepEquals(
                {
                    startupReads,
                    catalogReads,
                },
                {
                    startupReads: 1,
                    catalogReads: 2,
                },
            );
        } finally {
            folderListingReady.resolve(undefined);
            stopListening();
            fixture.destroy();
        }
    });

    [
        {
            outcome: 'answers late',
            body: createCatalog(PluginStatus.Disabled),
            status: HttpStatus.Ok,
        },
        {
            outcome: 'fails late',
            body: 'Plugin catalog temporarily unavailable.',
            status: HttpStatus.ServiceUnavailable,
        },
    ].forEach(({outcome, body, status}) => {
        it(`keeps the newer catalog when the startup request ${outcome}`, async () => {
            const startupResponse = new DeferredPromise<Response>();
            const loaded = new DeferredPromise<undefined>();
            let catalogReads = 0;
            const fixture = createRegistryFixture((path) => {
                assert.strictEquals(path, pluginsEndpoint.path);
                return ++catalogReads === 1
                    ? startupResponse.promise
                    : Response.json(createCatalog(PluginStatus.Blocked));
            });
            const stopListening = fixture.registry.listen(false, () => {
                loaded.resolve(undefined);
            });
            try {
                await loaded.promise;
                stopListening();
                startupResponse.resolve(
                    Response.json(body, {
                        status,
                    }),
                );
                await wait({
                    milliseconds: 1,
                });
                await fixture.refresh();
                await wait({
                    milliseconds: 1,
                });

                assert.deepEquals(
                    {
                        catalogReads,
                        status: fixture.registry.value.response?.plugins[0]?.status,
                    },
                    {
                        catalogReads: 2,
                        status: PluginStatus.Blocked,
                    },
                );
            } finally {
                fixture.destroy();
            }
        });
    });

    it('keeps a saved decision when an earlier catalog read finishes late', async () => {
        const loaded = new DeferredPromise<undefined>();
        const olderResponse = new DeferredPromise<Response>();
        const decision = {
            pluginId: 'fixture-plugin',
            decision: PluginDecision.Blocked,
            contentHash: '',
        };
        const savedCatalog = {
            ...createCatalog(PluginStatus.Blocked),
            decisions: [
                decision,
            ],
        };
        let catalogReads = 0;
        const fixture = createRegistryFixture((path) => {
            if (path === pluginDecisionEndpoint.path) {
                return Response.json(savedCatalog);
            }
            assert.strictEquals(path, pluginsEndpoint.path);
            catalogReads++;
            if (catalogReads === 3) {
                return olderResponse.promise;
            }
            return Response.json(
                catalogReads < 3 ? createCatalog(PluginStatus.Disabled) : savedCatalog,
            );
        });
        const stopListening = fixture.registry.listen(false, () => {
            if (catalogReads === 2) {
                loaded.resolve(undefined);
            }
        });
        try {
            await loaded.promise;
            stopListening();
            await fixture.refresh('revision-during-save');
            await fixture.registry.saveDecision(decision);
            olderResponse.resolve(Response.json(createCatalog(PluginStatus.Disabled)));
            await wait({
                milliseconds: 1,
            });
            const catalogAfterLateRead = fixture.registry.value.response;

            await fixture.refresh();
            await wait({
                milliseconds: 1,
            });
            await fixture.registry.saveDecision(decision);
            await fixture.refresh();
            await wait({
                milliseconds: 1,
            });

            assert.deepEquals(
                {
                    statusAfterLateRead: catalogAfterLateRead?.plugins[0]?.status,
                    decisionsAfterLateRead: catalogAfterLateRead?.decisions,
                    catalogReads,
                },
                {
                    statusAfterLateRead: PluginStatus.Blocked,
                    decisionsAfterLateRead: [
                        decision,
                    ],
                    catalogReads: 4,
                },
            );
        } finally {
            fixture.destroy();
        }
    });

    it('keeps the last catalog when pending updates finish after destroy', async () => {
        const decisionReply = new DeferredPromise<Response>();
        const fixture = createRegistryFixture((path) => {
            if (path === pluginDecisionEndpoint.path) {
                return decisionReply.promise;
            }
            assert.strictEquals(path, pluginsEndpoint.path);
            return Response.json(createCatalog(PluginStatus.Disabled));
        });
        try {
            await fixture.refresh();
            await wait({
                milliseconds: 1,
            });
            assert.isDefined(fixture.registry.value.response);
            const initial = fixture.registry.value;

            fixture.registry.requestAll();
            const saving = fixture.registry.saveDecision({
                pluginId: 'fixture-plugin',
                decision: PluginDecision.Blocked,
                contentHash: '',
            });
            fixture.registry.destroy();
            await wait({
                milliseconds: 1,
            });
            const keptCatalogAfterReapply = fixture.registry.value === initial;

            decisionReply.resolve(Response.json(createCatalog(PluginStatus.Blocked)));
            await saving;

            assert.deepEquals(
                {
                    keptCatalogAfterReapply,
                    keptCatalogAfterSave: fixture.registry.value === initial,
                },
                {
                    keptCatalogAfterReapply: true,
                    keptCatalogAfterSave: true,
                },
            );
        } finally {
            fixture.destroy();
        }
    });
});
