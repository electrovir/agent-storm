import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createFolderMemoryStorage} from './memory-storage.js';

describe(createFolderMemoryStorage.name, () => {
    it('creates its folder on first write and lists only files', async () => {
        const tempDirPath = await mkdtemp(join(tmpdir(), 'bot-memory-storage-test-'));
        try {
            const storage = createFolderMemoryStorage(join(tempDirPath, 'memories'));
            assert.deepEquals(await storage.list(), []);
            assert.isUndefined(await storage.read('missing.md'));

            const version = await storage.write('a.md', new TextEncoder().encode('hello'));
            await mkdir(join(tempDirPath, 'memories', 'folder.md'));

            assert.deepEquals(await storage.list(), [
                {
                    name: 'a.md',
                    version,
                },
            ]);
            assert.strictEquals(new TextDecoder().decode(await storage.read('a.md')), 'hello');

            await storage.remove('a.md');
            await storage.remove('a.md');
            assert.isUndefined(await storage.read('a.md'));
        } finally {
            await rm(tempDirPath, {
                recursive: true,
                force: true,
            });
        }
    });
    it('rethrows errors other than a missing file', async () => {
        const tempDirPath = await mkdtemp(join(tmpdir(), 'bot-memory-storage-test-'));
        try {
            const filePath = join(tempDirPath, 'not-a-folder');
            await writeFile(filePath, '');
            const storage = createFolderMemoryStorage(filePath);
            await assert.throws(storage.list());
            await assert.throws(createFolderMemoryStorage(tempDirPath).read('.'));
        } finally {
            await rm(tempDirPath, {
                recursive: true,
                force: true,
            });
        }
    });
});
