// cspell:word freelist fullfsync
import {assertWrap, check} from '@augment-vir/assert';
import Database from 'better-sqlite3';
import {convertDuration, getNowInIsoString} from 'date-vir';
import {mkdir, readdir, readFile, rm, stat} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {type sqliteWorkerDataShape} from './sqlite-worker-adapter.js';

function toBackupLocation(databasePath: string) {
    return {
        backupsDir: join(dirname(databasePath), 'migration-backups'),
        namePrefix: `${basename(databasePath)}.before-`,
    };
}

/**
 * Copies the database into a `migration-backups` folder beside it, named after the first migration
 * the copy precedes.
 */
async function backUpDatabase({
    database,
    databasePath,
    nextMigrationName,
}: Readonly<{
    database: Database.Database;
    databasePath: string;
    nextMigrationName: string;
}>) {
    const {backupsDir, namePrefix} = toBackupLocation(databasePath);
    await mkdir(backupsDir, {
        recursive: true,
    });
    await database.backup(join(backupsDir, `${namePrefix}${nextMigrationName}.bak`));
}

/**
 * Deletes the database's backups in its `migration-backups` folder that are more than a few days
 * old.
 */
async function deleteOldBackups(databasePath: string) {
    const {backupsDir, namePrefix} = toBackupLocation(databasePath);
    const oldestKeptTime =
        Date.now() -
        convertDuration(
            {
                days: 4,
            },
            {
                milliseconds: true,
            },
        ).milliseconds;
    await Promise.all(
        (await readdir(backupsDir).catch((): string[] => []))
            .filter((fileName) => fileName.startsWith(namePrefix))
            .map(async (fileName) => {
                const path = join(backupsDir, fileName);
                if ((await stat(path)).mtimeMs < oldestKeptTime) {
                    await rm(path);
                }
            }),
    );
}

/**
 * Whether every statement in a migration creates an index. Those can't lose data, so they skip the
 * backup, which on a big database takes far longer than the index.
 */
function isIndexOnlyMigration(sql: string) {
    return sql
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .split(';')
        .map((statement) => statement.trim())
        .filter(Boolean)
        .every((statement) => {
            const words = statement.toUpperCase().split(/\s+/);
            return words[0] === 'CREATE' && words[words[1] === 'UNIQUE' ? 2 : 1] === 'INDEX';
        });
}

function countTableRows(database: Readonly<Database.Database>) {
    return database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .pluck()
        .all()
        .filter(check.isString)
        .map((tableName) => {
            return {
                tableName,
                rowCount: assertWrap.isNumber(
                    database.prepare(`SELECT COUNT(*) FROM "${tableName}"`).pluck().get(),
                ),
            };
        });
}

/**
 * Applies the migrations in `migrationsDir` that the SQLite database at `databasePath` doesn't have
 * yet, creating the file when it's missing. Reads the layout `prisma migrate dev` writes: one
 * folder per migration holding a `migration.sql`, named so they sort in order. Each migration runs
 * in its own transaction and is recorded in the database's `_applied_migrations` table, so one that
 * fails leaves nothing behind and runs again next time. Resolves to the names of the migrations it
 * applied.
 *
 * Before applying any to an existing database, copies it into a `migration-backups` folder beside
 * it, unless they only create indexes. Every run deletes copies more than a few days old. A
 * migration that leaves fewer rows in a table that still exists is rolled back and throws, because
 * a schema change never means to delete data. A migration that deletes rows on purpose can't run
 * here. After applying any that leave much of the file empty, runs `VACUUM`, since a migration that
 * redefines a table otherwise leaves the file as big as both copies. `onMigrating` runs before that
 * backup, so a caller can say why it's busy.
 *
 * Unlike `prisma migrate deploy`, this needs neither the Prisma CLI nor its schema engine, so it
 * works from a bundled app.
 *
 * @category Util
 */
export async function applySqliteMigrations({
    databasePath,
    migrationsDir,
    onMigrating,
}: Readonly<{
    databasePath: string;
    migrationsDir: string;
    onMigrating?: (() => void) | undefined;
}>) {
    const migrations = await Promise.all(
        (
            await readdir(migrationsDir, {
                withFileTypes: true,
            })
        )
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .toSorted()
            .map(async (name) => {
                return {
                    name,
                    sql: await readFile(join(migrationsDir, name, 'migration.sql'), 'utf8'),
                };
            }),
    );
    const isExistingDatabase = !!(await stat(databasePath).catch(() => undefined));
    const database = new Database(databasePath);
    try {
        /**
         * The default rollback journal syncs the disk on every commit, and better-sqlite3 runs
         * synchronously, so each write would freeze the whole server for as long as a busy disk
         * takes. WAL is stored in the file, so the Prisma connection opened after this uses it
         * too.
         */
        database.pragma('journal_mode = WAL');
        /** The query worker in `sqlite-worker.ts` explains why. */
        database.pragma('fullfsync = ON');
        database.exec(
            'CREATE TABLE IF NOT EXISTS "_applied_migrations" ("name" TEXT NOT NULL PRIMARY KEY, "appliedAt" TEXT NOT NULL)',
        );
        const appliedNames = database
            .prepare('SELECT "name" FROM "_applied_migrations"')
            .pluck()
            .all()
            .filter(check.isString);
        const recordMigration = database.prepare(
            'INSERT INTO "_applied_migrations" ("name", "appliedAt") VALUES (?, ?)',
        );
        const pending = migrations.filter((migration) => !appliedNames.includes(migration.name));
        if (isExistingDatabase && pending[0]) {
            onMigrating?.();
            if (!pending.every((migration) => isIndexOnlyMigration(migration.sql))) {
                await backUpDatabase({
                    database,
                    databasePath,
                    nextMigrationName: pending[0].name,
                });
            }
        }
        await deleteOldBackups(databasePath);
        /**
         * SQLite ignores `PRAGMA foreign_keys` inside a transaction, so the `foreign_keys=OFF` that
         * Prisma writes around a redefined table does nothing there. With foreign keys on, that
         * table's `DROP TABLE` cascade-deletes every row referencing it.
         */
        database.pragma('foreign_keys = OFF');
        pending.forEach((migration) => {
            database.transaction(() => {
                const rowCountsBefore = countTableRows(database);
                database.exec(migration.sql);
                if (database.prepare('PRAGMA foreign_key_check').all().length) {
                    throw new Error(
                        `Migration ${migration.name} left rows whose foreign keys match no row.`,
                    );
                }
                const rowCountsAfter = countTableRows(database);
                const shrunkTableNames = rowCountsBefore
                    .filter((before) => {
                        const after = rowCountsAfter.find(
                            (counts) => counts.tableName === before.tableName,
                        );
                        return after && after.rowCount < before.rowCount;
                    })
                    .map((before) => before.tableName);
                if (shrunkTableNames.length) {
                    throw new Error(
                        `Migration ${migration.name} deleted rows from ${shrunkTableNames.join(', ')}, so it was rolled back.`,
                    );
                }
                recordMigration.run(migration.name, getNowInIsoString());
            })();
        });
        /**
         * `VACUUM` rewrites the whole file, needing as much free disk again, so a migration that
         * only adds an index to a big database shouldn't pay for it.
         */
        if (
            pending.length &&
            assertWrap.isNumber(
                database.pragma('freelist_count', {
                    simple: true,
                }),
            ) *
                4 >
                assertWrap.isNumber(
                    database.pragma('page_count', {
                        simple: true,
                    }),
                )
        ) {
            database.exec('VACUUM');
        }
        return pending.map((migration) => migration.name);
    } finally {
        database.close();
    }
}

/**
 * What the worker {@link applySqliteMigrationsInWorker} starts posts back.
 *
 * @category Internal
 */
export type SqliteMigrationWorkerMessage =
    | {
          isMigrating: true;
      }
    | {
          appliedNames: string[];
      };

/**
 * Same as {@link applySqliteMigrations}, but run in a thread of the bundled worker
 * `createSqliteWorkerAdapter` takes. better-sqlite3 blocks while a migration rewrites a table, so
 * on the main thread a big database freezes the whole server until it's done.
 *
 * @category Util
 */
export function applySqliteMigrationsInWorker({
    workerPath,
    onMigrating,
    ...workerData
}: Readonly<{
    databasePath: string;
    migrationsDir: string;
    workerPath: string;
    onMigrating?: (() => void) | undefined;
}>) {
    return new Promise<string[]>((resolve, reject) => {
        const worker = new Worker(workerPath, {
            workerData: workerData satisfies typeof sqliteWorkerDataShape.runtimeType,
        });
        worker.on('message', (message: SqliteMigrationWorkerMessage) => {
            if ('appliedNames' in message) {
                resolve(message.appliedNames);
            } else {
                onMigrating?.();
            }
        });
        worker.on('error', reject);
        worker.on('exit', (exitCode) => {
            reject(
                new Error(`SQLite migration worker exited with code ${exitCode} before finishing.`),
            );
        });
    });
}
