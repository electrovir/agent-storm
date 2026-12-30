import {assert} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {defineShape} from 'object-shape-tester';
import {createPrCacheFile} from './pr-cache-file.js';

function createTestCacheFile(cache: ReadonlyMap<string, {fetching: DeferredPromise<string>}>) {
    return createPrCacheFile({
        fileName: 'test-prs.json',
        savedShape: defineShape({
            title: '',
        }),
        cache,
        toSaved(entry, title) {
            return {
                title,
            };
        },
    });
}

async function withDataDir(callback: (dataDir: string) => Promise<void>) {
    const dataDir = await mkdtemp(join(tmpdir(), 'pr-cache-file-'));
    try {
        await callback(dataDir);
    } finally {
        await rm(dataDir, {
            recursive: true,
            force: true,
        });
    }
}

describe(createPrCacheFile.name, () => {
    it('loads the settled fetches an earlier server saved', async () => {
        await withDataDir(async (dataDir) => {
            const settled = new DeferredPromise<string>();
            settled.resolve('Add caching');
            const cacheFile = createTestCacheFile(
                new Map([
                    [
                        'settled',
                        {
                            fetching: settled,
                        },
                    ],
                    [
                        'pending',
                        {
                            fetching: new DeferredPromise<string>(),
                        },
                    ],
                ]),
            );
            assert.isLengthExactly(await cacheFile.load(dataDir), 0);
            await cacheFile.save();

            assert.deepEquals(await createTestCacheFile(new Map()).load(dataDir), [
                [
                    'settled',
                    {
                        title: 'Add caching',
                    },
                ],
            ]);
        });
    });
    it('drops only the saved entries that no longer match the shape', async () => {
        await withDataDir(async (dataDir) => {
            await writeFile(
                join(dataDir, 'test-prs.json'),
                JSON.stringify({
                    entries: [
                        [
                            'old',
                            {
                                name: 'Add caching',
                            },
                        ],
                        [
                            'current',
                            {
                                title: 'Fix login',
                            },
                        ],
                    ],
                }),
            );

            assert.deepEquals(await createTestCacheFile(new Map()).load(dataDir), [
                [
                    'current',
                    {
                        title: 'Fix login',
                    },
                ],
            ]);
        });
    });
});
