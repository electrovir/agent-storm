import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
});
