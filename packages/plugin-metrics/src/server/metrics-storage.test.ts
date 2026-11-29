import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MetricsSourceKind} from '../metrics-api.js';
import {createMetricsStorage} from './metrics-storage.js';

async function withDataDir(callback: (dataDir: string) => Promise<void>) {
    const dataDir = await mkdtemp(join(tmpdir(), 'metrics-storage-'));
    try {
        await callback(dataDir);
    } finally {
        await rm(dataDir, {
            recursive: true,
            force: true,
        });
    }
}

describe(createMetricsStorage.name, () => {
    it('writes a file that does not exist yet', async () => {
        await withDataDir(async (dataDir) => {
            const storage = createMetricsStorage(dataDir);
            const sources = await storage.updateSources((existing) => {
                return [
                    ...existing,
                    {
                        id: 'source-1',
                        kind: MetricsSourceKind.CloudWatch,
                        label: 'Prod',
                        secret: 'fake-secret',
                    },
                ];
            });
            assert.deepEquals(await storage.readSources(), sources);
        });
    });

    it('reads an invalid file as empty but refuses to write over it', async () => {
        await withDataDir(async (dataDir) => {
            const sourcesPath = join(dataDir, 'sources.json');
            const invalidContents = '{"sources": [{"id": 1}]}';
            await writeFile(sourcesPath, invalidContents);
            const storage = createMetricsStorage(dataDir);

            assert.deepEquals(await storage.readSources(), []);
            await assert.throws(() => storage.updateSources(() => []), {
                matchMessage: 'Refusing to overwrite',
            });
            assert.strictEquals(await readFile(sourcesPath, 'utf8'), invalidContents);
        });
    });
});
