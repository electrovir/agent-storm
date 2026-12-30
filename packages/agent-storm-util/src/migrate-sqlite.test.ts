// cspell:word freelist randomblob
import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import Database from 'better-sqlite3';
import {convertDuration} from 'date-vir';
import {mkdir, mkdtemp, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applySqliteMigrations, applySqliteMigrationsInWorker} from './migrate-sqlite.js';
import {bundleSqliteWorker} from './sqlite-worker.mock.js';

async function createMigrationsFixture(migrations: Readonly<Record<string, string>>) {
    const dir = await mkdtemp(join(tmpdir(), 'migrate-sqlite-'));
    const migrationsDir = join(dir, 'migrations');
    await Promise.all(
        getObjectTypedEntries(migrations).map(
            async ([
                name,
                sql,
            ]) => {
                await mkdir(join(migrationsDir, name), {
                    recursive: true,
                });
                await writeFile(join(migrationsDir, name, 'migration.sql'), sql);
            },
        ),
    );
    return {
        dir,
        migrationsDir,
        databasePath: join(dir, 'test.db'),
    };
}

function readColumn({
    databasePath,
    sql,
}: Readonly<{
    databasePath: string;
    sql: string;
}>) {
    const database = new Database(databasePath);
    try {
        return database.prepare(sql).pluck().all();
    } finally {
        database.close();
    }
}

function readTableNames(databasePath: string) {
    const database = new Database(databasePath);
    try {
        return database
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .pluck()
            .all();
    } finally {
        database.close();
    }
}

describe(applySqliteMigrations.name, () => {
    it('creates the database and applies every migration in order', async () => {
        const fixture = await createMigrationsFixture({
            '2_add_column': 'ALTER TABLE "First" ADD COLUMN "label" TEXT;',
            '1_init': 'CREATE TABLE "First" ("id" TEXT NOT NULL PRIMARY KEY);',
        });
        try {
            assert.deepEquals(await applySqliteMigrations(fixture), [
                '1_init',
                '2_add_column',
            ]);
            assert.deepEquals(readTableNames(fixture.databasePath), [
                'First',
                '_applied_migrations',
            ]);
            assert.deepEquals(
                readColumn({
                    databasePath: fixture.databasePath,
                    sql: 'PRAGMA journal_mode',
                }),
                [
                    'wal',
                ],
            );
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('skips migrations the database already has', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': 'CREATE TABLE "First" ("id" TEXT NOT NULL PRIMARY KEY);',
        });
        try {
            await applySqliteMigrations(fixture);
            await mkdir(join(fixture.migrationsDir, '2_second'));
            await writeFile(
                join(fixture.migrationsDir, '2_second', 'migration.sql'),
                'CREATE TABLE "Second" ("id" TEXT NOT NULL PRIMARY KEY);',
            );
            assert.deepEquals(await applySqliteMigrations(fixture), [
                '2_second',
            ]);
            assert.deepEquals(await applySqliteMigrations(fixture), []);
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('keeps rows that cascade from a table a migration redefines', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': [
                'CREATE TABLE "Parent" ("id" TEXT NOT NULL PRIMARY KEY);',
                'CREATE TABLE "Child" ("id" TEXT NOT NULL PRIMARY KEY, "parentId" TEXT NOT NULL REFERENCES "Parent" ("id") ON DELETE CASCADE);',
            ].join('\n'),
            '2_seed': [
                'INSERT INTO "Parent" ("id") VALUES (\'parent\');',
                'INSERT INTO "Child" ("id", "parentId") VALUES (\'child\', \'parent\');',
            ].join('\n'),
            /** What `prisma migrate dev` writes to add a column SQLite can't add in place. */
            '3_redefine': [
                'PRAGMA defer_foreign_keys=ON;',
                'PRAGMA foreign_keys=OFF;',
                'CREATE TABLE "new_Parent" ("id" TEXT NOT NULL PRIMARY KEY, "label" TEXT NOT NULL DEFAULT \'\');',
                'INSERT INTO "new_Parent" ("id") SELECT "id" FROM "Parent";',
                'DROP TABLE "Parent";',
                'ALTER TABLE "new_Parent" RENAME TO "Parent";',
                'PRAGMA foreign_keys=ON;',
                'PRAGMA defer_foreign_keys=OFF;',
            ].join('\n'),
        });
        try {
            await applySqliteMigrations(fixture);
            assert.deepEquals(
                readColumn({
                    databasePath: fixture.databasePath,
                    sql: 'SELECT "id" FROM "Child"',
                }),
                [
                    'child',
                ],
            );
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('shrinks the file after redefining a large table', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': [
                'CREATE TABLE "Item" ("id" INTEGER NOT NULL PRIMARY KEY, "data" BLOB NOT NULL);',
                'WITH RECURSIVE "count"("id") AS (SELECT 1 UNION ALL SELECT "id" + 1 FROM "count" WHERE "id" < 500) INSERT INTO "Item" ("id", "data") SELECT "id", randomblob(4000) FROM "count";',
            ].join('\n'),
            '2_redefine': [
                'CREATE TABLE "new_Item" ("id" INTEGER NOT NULL PRIMARY KEY, "data" BLOB NOT NULL, "label" TEXT);',
                'INSERT INTO "new_Item" ("id", "data") SELECT "id", "data" FROM "Item";',
                'DROP TABLE "Item";',
                'ALTER TABLE "new_Item" RENAME TO "Item";',
            ].join('\n'),
        });
        try {
            await applySqliteMigrations(fixture);
            assert.deepEquals(
                readColumn({
                    databasePath: fixture.databasePath,
                    sql: 'PRAGMA freelist_count',
                }),
                [
                    0,
                ],
            );
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });
    it('rolls back a migration that deletes rows, after backing up the database', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': [
                'CREATE TABLE "First" ("id" TEXT NOT NULL PRIMARY KEY);',
                'INSERT INTO "First" ("id") VALUES (\'kept\');',
            ].join('\n'),
        });
        try {
            await applySqliteMigrations(fixture);
            await mkdir(join(fixture.migrationsDir, '2_delete'));
            await writeFile(
                join(fixture.migrationsDir, '2_delete', 'migration.sql'),
                'DELETE FROM "First";',
            );
            await assert.throws(applySqliteMigrations(fixture), {
                matchMessage: 'deleted rows from First',
            });
            assert.deepEquals(
                readColumn({
                    databasePath: fixture.databasePath,
                    sql: 'SELECT "id" FROM "First"',
                }),
                [
                    'kept',
                ],
            );
            assert.deepEquals(
                readColumn({
                    databasePath: fixture.databasePath,
                    sql: 'SELECT "name" FROM "_applied_migrations"',
                }),
                [
                    '1_init',
                ],
            );
            assert.deepEquals(await readdir(join(fixture.dir, 'migration-backups')), [
                'test.db.before-2_delete.bak',
            ]);
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('skips the backup when the migrations only create indexes', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': 'CREATE TABLE "First" ("id" TEXT NOT NULL PRIMARY KEY, "label" TEXT);',
        });
        try {
            await applySqliteMigrations(fixture);
            await mkdir(join(fixture.migrationsDir, '2_index'));
            await writeFile(
                join(fixture.migrationsDir, '2_index', 'migration.sql'),
                [
                    '-- CreateIndex',
                    'CREATE INDEX "First_label_idx" ON "First"("label") WHERE "label" = \'kept\';',
                    'CREATE UNIQUE INDEX "First_id_label_key" ON "First"("id", "label");',
                ].join('\n'),
            );
            assert.deepEquals(await applySqliteMigrations(fixture), [
                '2_index',
            ]);
            assert.isFalse((await readdir(fixture.dir)).includes('migration-backups'));
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('deletes backups more than a few days old', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': 'CREATE TABLE "First" ("id" TEXT NOT NULL PRIMARY KEY);',
        });
        try {
            await applySqliteMigrations(fixture);
            const backupsDir = join(fixture.dir, 'migration-backups');
            await mkdir(backupsDir);
            await writeFile(join(backupsDir, 'test.db.before-old.bak'), '');
            await writeFile(join(backupsDir, 'test.db.before-recent.bak'), '');
            await writeFile(join(backupsDir, 'other.db.before-old.bak'), '');
            /** `utimes` takes a number as seconds. */
            const oldTime =
                (Date.now() -
                    convertDuration(
                        {
                            days: 5,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds) /
                1000;
            await utimes(join(backupsDir, 'test.db.before-old.bak'), oldTime, oldTime);
            await utimes(join(backupsDir, 'other.db.before-old.bak'), oldTime, oldTime);
            await applySqliteMigrations(fixture);
            assert.deepEquals((await readdir(backupsDir)).toSorted(), [
                'other.db.before-old.bak',
                'test.db.before-recent.bak',
            ]);
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(applySqliteMigrationsInWorker.name, () => {
    it('applies migrations in the worker, saying so before migrating an existing database', async () => {
        const fixture = await createMigrationsFixture({
            '1_init': 'CREATE TABLE "First" ("id" TEXT NOT NULL PRIMARY KEY);',
        });
        try {
            new Database(fixture.databasePath).close();
            const migrating = Promise.withResolvers<void>();
            assert.deepEquals(
                await applySqliteMigrationsInWorker({
                    ...fixture,
                    workerPath: await bundleSqliteWorker(fixture.dir),
                    onMigrating: migrating.resolve,
                }),
                [
                    '1_init',
                ],
            );
            await migrating.promise;
            assert.deepEquals(readTableNames(fixture.databasePath), [
                'First',
                '_applied_migrations',
            ]);
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });
    it("rejects with a failing migration's error", async () => {
        const fixture = await createMigrationsFixture({
            '1_broken': 'CREATE TABLE;',
        });
        try {
            await assert.throws(
                applySqliteMigrationsInWorker({
                    ...fixture,
                    workerPath: await bundleSqliteWorker(fixture.dir),
                }),
                {
                    matchMessage: 'syntax error',
                },
            );
        } finally {
            await rm(fixture.dir, {
                recursive: true,
                force: true,
            });
        }
    });
});
