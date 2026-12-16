import {assertWrap} from '@augment-vir/assert';
import {
    awaitedForEach,
    chunkArray,
    type MaybePromise,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {assertValidShape, defineShape} from 'object-shape-tester';
import {formatMemoryFile, type Memory, parseMemoryFile, parseTags} from './memory-file.js';
import {type MemoryStorage} from './memory-storage.js';

/**
 * The search index's file name in a bot's {@link MemoryStorage}, beside its memory files.
 *
 * @category Internal
 */
export const memoryIndexFileName = 'memory-index.sqlite';

/** Holds when the bot's memory was last cleaned up, beside its memory files. */
const cleanupFileName = 'memory-cleanup.json';

const cleanupFileShape = defineShape({
    cleanedUpAt: 0,
});

/** Bump whenever the schema changes, so every saved index is rebuilt instead of misread. */
const indexFormatVersion = 2;

const memoryFileNamePattern = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;

/**
 * The version of an index row whose file write hasn't finished. No stored file has it, so an index
 * saved with one re-reads that file the next time it opens.
 */
const pendingVersion = '';

const indexSchema = `
    create table memories (
        rowid integer primary key,
        id text not null unique,
        version text not null,
        useCount integer not null default 0
    );
    create virtual table memorySearch using fts5(title, tags, body, tokenize = 'porter unicode61');
    create table indexInfo (formatVersion integer not null);
    insert into indexInfo values (${indexFormatVersion});
`;

const memoryRowShape = defineShape({
    rowid: 0,
    id: '',
    version: '',
});

const listedRowShape = defineShape({
    id: '',
    title: '',
});

const searchRowShape = defineShape({
    id: '',
    title: '',
    tags: '',
    body: '',
});

/**
 * A bot's long-term memory, open for one run.
 *
 * @category Main
 */
export type BotMemory = Awaited<ReturnType<typeof openBotMemory>>;

function toFileName(id: string) {
    return `${id}.md`;
}

/** A file name's memory id, or `undefined` for any file that isn't a memory. */
function toMemoryId(fileName: string) {
    return memoryFileNamePattern.exec(fileName)?.[1];
}

/**
 * Each word as its own quoted term, joined by `OR`, so FTS5 operators and punctuation in a query
 * are searched for as text instead of being parsed.
 */
function toSearchQuery(text: string) {
    return (text.match(/[\p{L}\p{N}]+/gu) || []).map((word) => `"${word}"`).join(' OR ');
}

function toIdBase(title: string) {
    return (
        title
            .normalize('NFKD')
            .toLowerCase()
            .replaceAll(/[^a-z0-9]+/g, '-')
            .slice(0, 60)
            .replace(/^-/, '')
            .replace(/-$/, '') || 'memory'
    );
}

/**
 * When `storage`'s memory was last cleaned up, as a Unix timestamp in milliseconds. `undefined`
 * when it never was.
 *
 * @category Internal
 */
export async function readMemoryCleanedUpAt(storage: MemoryStorage) {
    const contents = await storage.read(cleanupFileName);
    if (!contents) {
        return undefined;
    }
    const cleanup: unknown = JSON.parse(new TextDecoder().decode(contents));
    assertValidShape(cleanup, cleanupFileShape);
    return cleanup.cleanedUpAt;
}

/**
 * Records that `storage`'s memory was cleaned up just now.
 *
 * @category Internal
 */
export async function saveMemoryCleanedUpAt(storage: MemoryStorage) {
    await storage.write(
        cleanupFileName,
        new TextEncoder().encode(
            JSON.stringify({
                cleanedUpAt: Date.now(),
            } satisfies typeof cleanupFileShape.runtimeType),
        ),
    );
}

/** `undefined` when the file is missing, isn't a database, or isn't an index. */
function readIndexFormatVersion(indexPath: string) {
    try {
        const database = new DatabaseSync(indexPath, {
            readOnly: true,
        });
        try {
            return database.prepare('select formatVersion from indexInfo').get()?.formatVersion;
        } finally {
            database.close();
        }
    } catch {
        return undefined;
    }
}

/**
 * Opens a bot's memory: downloads its search index from `storage` and brings it up to date with the
 * memory files there, re-reading only files whose version changed. Changes reach `storage` as they
 * are made, except the index, which `close` saves when anything changed.
 *
 * @category Main
 */
export async function openBotMemory({
    storage,
    onEmptySearch,
    isCleanupRun,
}: Readonly<
    {
        storage: MemoryStorage;
    } & PartialWithUndefined<{
        /** Called with the query of each search that finds nothing. */
        onEmptySearch: (query: string) => MaybePromise<void>;
        /** Opens the memory for a run that reviews every memory, whose searches don't count as uses. */
        isCleanupRun: boolean;
    }>
>) {
    const tempDirPath = await mkdtemp(join(tmpdir(), 'agent-storm-bot-memory-'));
    const indexPath = join(tempDirPath, memoryIndexFileName);
    const savedIndex = await storage.read(memoryIndexFileName).catch(async (error: unknown) => {
        await rm(tempDirPath, {
            recursive: true,
            force: true,
        });
        throw error;
    });
    if (savedIndex) {
        await writeFile(indexPath, savedIndex);
    }
    const isIndexCurrent = readIndexFormatVersion(indexPath) === indexFormatVersion;
    if (!isIndexCurrent) {
        await rm(indexPath, {
            force: true,
        });
    }
    const database = new DatabaseSync(indexPath);
    if (!isIndexCurrent) {
        database.exec(indexSchema);
    }
    const state = {
        isChanged: !isIndexCurrent,
    };
    /** Storage writes still going, which `close` waits for. */
    const pendingWrites = new Set<Promise<unknown>>();

    const statements = {
        selectRow: database.prepare('select rowid, id, version from memories where id = ?'),
        upsertRow: database.prepare(
            'insert into memories (id, version) values (?, ?) on conflict (id) do update set version = excluded.version returning rowid',
        ),
        setVersion: database.prepare('update memories set version = ? where id = ?'),
        deleteRow: database.prepare('delete from memories where rowid = ?'),
        insertSearchRow: database.prepare(
            'insert into memorySearch (rowid, title, tags, body) values (?, ?, ?, ?)',
        ),
        deleteSearchRow: database.prepare('delete from memorySearch where rowid = ?'),
        countUse: database.prepare('update memories set useCount = useCount + 1 where id = ?'),
        countMemories: database.prepare('select count(*) as count from memories'),
        listMostUsed: database.prepare(`
            select memories.id, memorySearch.title
            from memories join memorySearch on memories.rowid = memorySearch.rowid
            order by memories.useCount desc, memories.rowid
            limit ?
        `),
        search: database.prepare(`
            select memories.id, memorySearch.title, memorySearch.tags, memorySearch.body
            from memorySearch join memories on memories.rowid = memorySearch.rowid
            where memorySearch match ? and memories.id is not ?
            order by bm25(memorySearch, 5, 3, 1)
            limit ?
        `),
    };

    function findRow(id: string) {
        const row = statements.selectRow.get(id);
        if (row) {
            assertValidShape(row, memoryRowShape);
        }
        return row;
    }

    function indexMemory({memory, version}: Readonly<{memory: Readonly<Memory>; version: string}>) {
        const rowid = assertWrap.isNumber(statements.upsertRow.get(memory.id, version)?.rowid);
        statements.deleteSearchRow.run(rowid);
        statements.insertSearchRow.run(rowid, memory.title, memory.tags.join(', '), memory.body);
    }

    function unindexMemory(id: string) {
        const row = findRow(id);
        if (row) {
            statements.deleteSearchRow.run(row.rowid);
            statements.deleteRow.run(row.rowid);
        }
    }

    /** Annotated because it recurses. */
    function findFreeId(idBase: string, suffix = 1): string {
        const candidate = suffix > 1 ? `${idBase}-${suffix}` : idBase;
        return findRow(candidate) ? findFreeId(idBase, suffix + 1) : candidate;
    }

    function inTransaction(action: () => void) {
        database.exec('begin');
        try {
            action();
            database.exec('commit');
        } catch (error) {
            database.exec('rollback');
            throw error;
        }
    }

    function searchIndex({
        query,
        limit,
        excludedId,
    }: Readonly<{query: string; limit: number}> & PartialWithUndefined<{excludedId: string}>) {
        const searchQuery = toSearchQuery(query);
        return searchQuery
            ? statements.search.all(searchQuery, excludedId || null, limit).map((row): Memory => {
                  assertValidShape(row, searchRowShape);
                  return {
                      ...row,
                      tags: parseTags(row.tags),
                  };
              })
            : [];
    }

    async function trackWrite<T>(write: Promise<T>) {
        pendingWrites.add(write);
        try {
            return await write;
        } finally {
            pendingWrites.delete(write);
        }
    }

    async function reconcile() {
        const storedVersions = new Map(
            (await storage.list()).flatMap((file) => {
                const id = toMemoryId(file.name);
                return id
                    ? [
                          [
                              id,
                              file.version,
                          ] as const,
                      ]
                    : [];
            }),
        );
        const indexedRows = database.prepare('select rowid, id, version from memories').all();
        const indexedVersions = new Map(
            indexedRows.map((row) => {
                assertValidShape(row, memoryRowShape);
                return [
                    row.id,
                    row.version,
                ];
            }),
        );
        const removedIds = [
            ...indexedVersions.keys(),
        ].filter((id) => !storedVersions.has(id));
        const changedFiles = [
            ...storedVersions,
        ].filter(
            ([
                id,
                version,
            ]) => indexedVersions.get(id) !== version,
        );
        inTransaction(() => removedIds.forEach(unindexMemory));
        /** Chunked so a fresh index over thousands of memories doesn't open them all at once. */
        await awaitedForEach(
            chunkArray(changedFiles, {
                chunkSize: 50,
            }),
            async (chunk) => {
                const files = await Promise.all(
                    chunk.map(
                        async ([
                            id,
                            version,
                        ]) => {
                            return {
                                id,
                                version,
                                contents: await storage.read(toFileName(id)),
                            };
                        },
                    ),
                );
                inTransaction(() => {
                    files.forEach(({id, version, contents}) => {
                        if (contents) {
                            indexMemory({
                                memory: parseMemoryFile({
                                    id,
                                    contents: new TextDecoder().decode(contents),
                                }),
                                version,
                            });
                        } else {
                            unindexMemory(id);
                        }
                    });
                });
            },
        );
        state.isChanged ||= removedIds.length > 0 || changedFiles.length > 0;
    }

    try {
        await reconcile();
    } catch (error) {
        database.close();
        await rm(tempDirPath, {
            recursive: true,
            force: true,
        });
        throw error;
    }

    return {
        /** Memories that best match `query`'s words, best match first. */
        async search({query, limit}: Readonly<{query: string; limit: number}>) {
            const memories = searchIndex({
                query,
                limit,
            });
            if (!memories.length) {
                await onEmptySearch?.(query);
            } else if (!isCleanupRun) {
                inTransaction(() => memories.forEach(({id}) => statements.countUse.run(id)));
                state.isChanged = true;
            }
            return memories;
        },
        /**
         * The ids and titles of the memories searches have returned most, most first, and how many
         * memories there are in all.
         */
        listMostUsed(limit: number) {
            return {
                memories: statements.listMostUsed.all(limit).map((row) => {
                    assertValidShape(row, listedRowShape);
                    return row;
                }),
                totalCount: assertWrap.isNumber(statements.countMemories.get()?.count),
            };
        },
        /**
         * Saves a new memory, or replaces the one with `id`, which must exist.
         *
         * @returns The saved memory, and up to a few others that look like it.
         */
        async save({
            id,
            title,
            body,
            tags,
        }: Readonly<
            SelectFrom<
                Memory,
                {
                    title: true;
                    body: true;
                }
            > & {
                id?: string | undefined;
                tags?: ReadonlyArray<string> | undefined;
            }
        >) {
            if (id != undefined && !findRow(id)) {
                throw new Error(
                    `No memory has the id '${id}'. Leave out the id to save a new memory.`,
                );
            }
            const savedId = id || findFreeId(toIdBase(title));
            const contents = formatMemoryFile({
                title,
                body,
                tags: [
                    ...(tags || []),
                ],
            });
            const memory = parseMemoryFile({
                id: savedId,
                contents,
            });
            /** Indexed before the write, so a save running at the same time can't take this id. */
            indexMemory({
                memory,
                version: pendingVersion,
            });
            state.isChanged = true;
            try {
                const version = await trackWrite(
                    storage.write(toFileName(savedId), new TextEncoder().encode(contents)),
                );
                statements.setVersion.run(version, savedId);
            } catch (error) {
                if (id == undefined) {
                    unindexMemory(savedId);
                }
                throw error;
            }
            return {
                memory,
                similar: searchIndex({
                    query: [
                        memory.title,
                        ...memory.tags,
                    ].join(' '),
                    limit: 3,
                    excludedId: savedId,
                }),
            };
        },
        /** Deletes the memory with `id`, which must exist. */
        async remove(id: string) {
            if (!findRow(id)) {
                throw new Error(`No memory has the id '${id}'.`);
            }
            unindexMemory(id);
            state.isChanged = true;
            await trackWrite(storage.remove(toFileName(id)));
        },
        /** Waits for pending writes, then saves the index to storage if anything changed. */
        async close() {
            await Promise.allSettled(pendingWrites);
            database.close();
            try {
                if (state.isChanged) {
                    await storage.write(memoryIndexFileName, await readFile(indexPath));
                }
            } finally {
                await rm(tempDirPath, {
                    recursive: true,
                    force: true,
                });
            }
        },
    };
}
