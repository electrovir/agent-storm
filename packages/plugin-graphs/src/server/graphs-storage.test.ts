import {assert} from '@augment-vir/assert';
import {createArray, DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import fsPromises, {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {GraphsSourceKind} from '../graphs-api.js';
import {createGraphsStorage} from './graphs-storage.js';

async function withDataDir(callback: (dataDir: string) => Promise<void>) {
    const dataDir = await mkdtemp(join(tmpdir(), 'graphs-storage-'));
    try {
        await callback(dataDir);
    } finally {
        await rm(dataDir, {
            recursive: true,
            force: true,
        });
    }
}

describe(createGraphsStorage.name, () => {
    it('writes a file that does not exist yet', async () => {
        await withDataDir(async (dataDir) => {
            const storage = createGraphsStorage(dataDir);
            const sources = await storage.updateSources((existing) => {
                return [
                    ...existing,
                    {
                        id: 'source-1',
                        kind: GraphsSourceKind.CloudWatch,
                        label: 'Prod',
                        secret: 'fake-secret',
                    },
                ];
            });
            assert.deepEquals(await storage.readSources(), sources);
        });
    });

    it('shares source listings and lookups and reads again after saving a change', async () => {
        await withDataDir(async (dataDir) => {
            const storage = createGraphsStorage(dataDir);
            const initialSources = await storage.updateSources(() => {
                return [
                    {
                        id: 'source-1',
                        kind: GraphsSourceKind.CloudWatch,
                        label: 'Original',
                        secret: '',
                    },
                ];
            });
            const sourcesPath = join(dataDir, 'sources.json');
            const initialContents = await readFile(sourcesPath, 'utf8');
            const pendingContents = new DeferredPromise<string>();
            const readSourceFile = readFile;
            const readMock = mock.method(
                fsPromises,
                'readFile',
                (...args: Parameters<typeof readFile>) => {
                    return readMock.mock.callCount()
                        ? readSourceFile(...args)
                        : pendingContents.promise;
                },
            );
            syncBuiltinESMExports();
            const panelCount = 16;
            const reads = createArray(panelCount, storage.readSources);
            const matches = createArray(panelCount, () => storage.findSource('source-1'));
            const missing = storage.findSource('missing');
            try {
                assert.strictEquals(readMock.mock.callCount(), 1);
                const updatedSources = await storage.updateSources((sources) => {
                    return sources.map((source) => {
                        return {
                            ...source,
                            label: 'Updated',
                        };
                    });
                });
                const refreshed = storage.readSources();
                const refreshedMatch = storage.findSource('source-1');
                assert.strictEquals(readMock.mock.callCount(), 3);
                assert.deepEquals(
                    await Promise.all([
                        refreshed,
                        refreshedMatch,
                    ]),
                    [
                        updatedSources,
                        updatedSources[0],
                    ],
                );

                pendingContents.resolve(initialContents);
                assert.deepEquals(
                    await reads,
                    createArray(panelCount, () => initialSources),
                );
                assert.deepEquals(
                    await matches,
                    createArray(panelCount, () => initialSources[0]),
                );
                assert.isUndefined(await missing);
                await writeFile(sourcesPath, initialContents);
                assert.deepEquals(await storage.findSource('source-1'), initialSources[0]);
            } finally {
                pendingContents.resolve(initialContents);
                readMock.mock.restore();
                syncBuiltinESMExports();
                await Promise.all([
                    reads,
                    matches,
                    missing,
                ]);
            }
        });
    });

    it('reads an invalid file as empty but refuses to write over it', async () => {
        await withDataDir(async (dataDir) => {
            const sourcesPath = join(dataDir, 'sources.json');
            const invalidContents = '{"sources": [{"id": 1}]}';
            await writeFile(sourcesPath, invalidContents);
            const storage = createGraphsStorage(dataDir);

            assert.deepEquals(await storage.readSources(), []);
            await assert.throws(() => storage.updateSources(() => []), {
                matchMessage: 'Refusing to overwrite',
            });
            assert.strictEquals(await readFile(sourcesPath, 'utf8'), invalidContents);
        });
    });

    it('shares dashboard reads until a save changes the file', async () => {
        await withDataDir(async (dataDir) => {
            const storage = createGraphsStorage(dataDir);
            const original = await storage.readDashboards();
            const originalContents = JSON.stringify({
                dashboards: original,
            });
            const pendingContents = new DeferredPromise<string>();
            const readDashboardFile = readFile;
            const readMock = mock.method(
                fsPromises,
                'readFile',
                (...args: Parameters<typeof readFile>) => {
                    return readMock.mock.callCount()
                        ? readDashboardFile(...args)
                        : pendingContents.promise;
                },
            );
            syncBuiltinESMExports();
            const windowCount = 16;
            const reads = createArray(windowCount, storage.readDashboards);
            try {
                assert.strictEquals(readMock.mock.callCount(), 1);
                const saved = await storage.updateDashboards(() => {
                    return [
                        {
                            id: 'main',
                            name: 'Updated',
                            panels: [],
                        },
                    ];
                });
                assert.deepEquals(await storage.readDashboards(), saved);

                pendingContents.resolve(originalContents);
                assert.deepEquals(
                    await reads,
                    createArray(windowCount, () => original),
                );
                await writeFile(join(dataDir, 'dashboards.json'), originalContents);
                assert.deepEquals(await storage.readDashboards(), original);
            } finally {
                pendingContents.resolve(originalContents);
                readMock.mock.restore();
                syncBuiltinESMExports();
                await reads;
            }
        });
    });
});
