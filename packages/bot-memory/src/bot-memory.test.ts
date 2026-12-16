import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {openBotMemory, readMemoryCleanedUpAt, saveMemoryCleanedUpAt} from './bot-memory.js';
import {formatMemoryFile} from './memory-file.js';
import {createMockMemoryStorage} from './memory-storage.mock.js';

const deployMemory = {
    title: 'Deploying the staging server',
    body: 'Run `npm run deploy` with `STAGE=1`.',
    tags: [
        'infra',
    ],
};

describe(openBotMemory.name, () => {
    it('saves memories and finds them by any word form', async () => {
        const {storage, files} = createMockMemoryStorage();
        const emptySearches: string[] = [];
        const memory = await openBotMemory({
            storage,
            onEmptySearch(query) {
                emptySearches.push(query);
            },
        });
        const saved = await memory.save(deployMemory);

        assert.deepEquals(saved, {
            memory: {
                ...deployMemory,
                id: 'deploying-the-staging-server',
            },
            similar: [],
        });
        assert.deepEquals(
            await memory.search({
                query: 'deploys',
                limit: 5,
            }),
            [
                saved.memory,
            ],
        );
        assert.deepEquals(
            await memory.search({
                query: 'INFRA!',
                limit: 5,
            }),
            [
                saved.memory,
            ],
        );
        assert.deepEquals(
            await memory.search({
                query: 'kubernetes',
                limit: 5,
            }),
            [],
        );
        assert.deepEquals(
            await memory.search({
                query: '"*" -',
                limit: 5,
            }),
            [],
        );
        assert.deepEquals(emptySearches, [
            'kubernetes',
            '"*" -',
        ]);
        assert.isTrue(files.has('deploying-the-staging-server.md'));
        await memory.close();
    });
    it('numbers repeated titles, returns similar memories, and replaces by id', async () => {
        const {storage} = createMockMemoryStorage();
        const memory = await openBotMemory({
            storage,
        });
        const first = await memory.save(deployMemory);
        const second = await memory.save(deployMemory);
        const third = await memory.save({
            title: '!!!',
            body: 'Untitled.',
        });

        assert.strictEquals(second.memory.id, 'deploying-the-staging-server-2');
        assert.strictEquals(third.memory.id, 'memory');
        assert.deepEquals(second.similar, [
            first.memory,
        ]);

        const replaced = await memory.save({
            id: second.memory.id,
            title: 'Staging deploys need a token',
            body: 'Set `DEPLOY_TOKEN`.',
        });
        assert.deepEquals(
            (
                await memory.search({
                    query: 'token',
                    limit: 5,
                })
            ).map((found) => found.id),
            [
                second.memory.id,
            ],
        );
        assert.deepEquals(replaced.similar, [
            first.memory,
        ]);
        await assert.throws(
            memory.save({
                id: 'missing',
                title: 'Missing',
                body: '',
            }),
            {
                matchMessage: "No memory has the id 'missing'.",
            },
        );
        await memory.close();
    });
    it('removes memories', async () => {
        const {storage, files} = createMockMemoryStorage();
        const memory = await openBotMemory({
            storage,
        });
        const saved = await memory.save(deployMemory);
        await memory.remove(saved.memory.id);

        assert.deepEquals(
            await memory.search({
                query: 'deploy',
                limit: 5,
            }),
            [],
        );
        assert.isFalse(files.has(`${saved.memory.id}.md`));
        await assert.throws(memory.remove(saved.memory.id), {
            matchMessage: "No memory has the id 'deploying-the-staging-server'.",
        });
        await memory.close();
    });
    it('reopens from the saved index, re-reading only files that changed', async () => {
        const {storage, files, reads} = createMockMemoryStorage();
        const firstRun = await openBotMemory({
            storage,
        });
        const kept = await firstRun.save(deployMemory);
        const edited = await firstRun.save({
            title: 'Release day',
            body: 'Releases go out on Tuesdays.',
        });
        const deleted = await firstRun.save({
            title: 'Old fact',
            body: 'No longer true.',
        });
        await firstRun.close();

        await storage.write(
            `${edited.memory.id}.md`,
            new TextEncoder().encode(
                formatMemoryFile({
                    title: 'Release day',
                    body: 'Releases go out on Thursdays.',
                    tags: [],
                }),
            ),
        );
        await storage.remove(`${deleted.memory.id}.md`);
        await storage.write('Added By Hand.md', new Uint8Array());
        await storage.write('added-by-hand.md', new TextEncoder().encode('Written by hand.'));
        reads.length = 0;

        const secondRun = await openBotMemory({
            storage,
        });
        assert.deepEquals(reads.toSorted(), [
            'added-by-hand.md',
            'memory-index.sqlite',
            'release-day.md',
        ]);
        assert.deepEquals(
            (
                await secondRun.search({
                    query: 'thursdays hand fact',
                    limit: 5,
                })
            )
                .map((found) => found.id)
                .toSorted(),
            [
                'added-by-hand',
                'release-day',
            ],
        );
        assert.deepEquals(
            (
                await secondRun.search({
                    query: 'deploying',
                    limit: 5,
                })
            ).map((found) => found.id),
            [
                kept.memory.id,
            ],
        );
        await secondRun.close();

        const savedIndexVersion = files.get('memory-index.sqlite')?.version;
        const unchangedRun = await openBotMemory({
            storage,
        });
        await unchangedRun.close();
        assert.strictEquals(files.get('memory-index.sqlite')?.version, savedIndexVersion);
    });
    it('rebuilds an index that is corrupt or missing', async () => {
        const {storage} = createMockMemoryStorage();
        const firstRun = await openBotMemory({
            storage,
        });
        await firstRun.save(deployMemory);
        await firstRun.close();
        await storage.write('memory-index.sqlite', new TextEncoder().encode('not a database'));

        const secondRun = await openBotMemory({
            storage,
        });
        assert.isLengthExactly(
            await secondRun.search({
                query: 'deploy',
                limit: 5,
            }),
            1,
        );
        await secondRun.close();
    });
    it('drops a listed file that is gone by the time it is read', async () => {
        const {storage} = createMockMemoryStorage();
        const memory = await openBotMemory({
            storage: {
                ...storage,
                list() {
                    return Promise.resolve([
                        {
                            name: 'vanished.md',
                            version: 'v1',
                        },
                    ]);
                },
            },
        });
        assert.deepEquals(
            await memory.search({
                query: 'vanished',
                limit: 5,
            }),
            [],
        );
        await memory.close();
    });
    it('forgets a new memory whose write fails, and keeps a replaced one pending', async () => {
        const {storage} = createMockMemoryStorage();
        const failingWrites = {
            isEnabled: false,
        };
        const memory = await openBotMemory({
            storage: {
                ...storage,
                async write(name, contents) {
                    if (failingWrites.isEnabled && name.endsWith('.md')) {
                        throw new Error('Write failed.');
                    }
                    return await storage.write(name, contents);
                },
            },
        });
        const saved = await memory.save(deployMemory);
        failingWrites.isEnabled = true;

        await assert.throws(
            memory.save({
                title: 'Never saved',
                body: '',
            }),
            {
                matchMessage: 'Write failed.',
            },
        );
        await assert.throws(
            memory.save({
                ...deployMemory,
                id: saved.memory.id,
            }),
        );
        assert.deepEquals(
            await memory.search({
                query: 'never',
                limit: 5,
            }),
            [],
        );
        assert.isLengthExactly(
            await memory.search({
                query: 'deploy',
                limit: 5,
            }),
            1,
        );
        await memory.close();
    });
    it('fails to open when storage fails, and rolls back a failed index update', async () => {
        const {storage} = createMockMemoryStorage();
        await assert.throws(
            openBotMemory({
                storage: {
                    ...storage,
                    read() {
                        return Promise.reject(new Error('Read failed.'));
                    },
                },
            }),
            {
                matchMessage: 'Read failed.',
            },
        );
        await assert.throws(
            openBotMemory({
                storage: {
                    ...storage,
                    list() {
                        return Promise.reject(new Error('List failed.'));
                    },
                },
            }),
            {
                matchMessage: 'List failed.',
            },
        );
        await assert.throws(
            openBotMemory({
                storage: {
                    ...storage,
                    list() {
                        return Promise.resolve([
                            {
                                name: 'bad.md',
                                version: 'v1',
                            },
                        ]);
                    },
                    read(name) {
                        return name.endsWith('.md')
                            ? Promise.resolve(
                                  new Proxy(new Uint8Array(), {
                                      get(target, key) {
                                          if (key === 'then') {
                                              return undefined;
                                          }
                                          throw new Error('Unreadable.');
                                      },
                                  }),
                              )
                            : storage.read(name);
                    },
                },
            }),
        );
    });
    it('lists the memories searches return most, without counting cleanup searches', async () => {
        const {storage} = createMockMemoryStorage();
        const memory = await openBotMemory({
            storage,
        });
        await memory.save(deployMemory);
        await memory.save({
            title: 'Linting',
            body: 'Run `npm run lint` before pushing.',
        });
        await memory.search({
            query: 'lint',
            limit: 5,
        });
        await memory.close();

        const cleanupMemory = await openBotMemory({
            storage,
            isCleanupRun: true,
        });
        await cleanupMemory.search({
            query: 'deploying',
            limit: 5,
        });
        await cleanupMemory.search({
            query: 'deploying',
            limit: 5,
        });
        await cleanupMemory.close();

        const reopened = await openBotMemory({
            storage,
        });
        assert.deepEquals(reopened.listMostUsed(1), {
            memories: [
                {
                    id: 'linting',
                    title: 'Linting',
                },
            ],
            totalCount: 2,
        });
        await reopened.close();
    });
});

describe(readMemoryCleanedUpAt.name, () => {
    it('reads the time saveMemoryCleanedUpAt saved', async () => {
        const {storage} = createMockMemoryStorage();
        const neverCleanedUpAt = await readMemoryCleanedUpAt(storage);
        const before = Date.now();
        await saveMemoryCleanedUpAt(storage);
        const cleanedUpAt = await readMemoryCleanedUpAt(storage);

        assert.isUndefined(neverCleanedUpAt);
        assert.isAtLeast(assertWrap.isDefined(cleanedUpAt), before);
    });
});
