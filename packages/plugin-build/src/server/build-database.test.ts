import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {applySqliteMigrations} from 'agent-storm-util';
import Database from 'better-sqlite3';
import {cp, mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const migrationsPath = resolve(import.meta.dirname, '..', '..', 'prisma', 'migrations');
const sidebarThreadsMigrationName = '20261231090000_sidebar_threads';

describe(sidebarThreadsMigrationName, () => {
    it('splits existing threads into sidebar threads and their chats', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'build-migration-'));
        const databasePath = join(dir, 'build.db');
        const migrationsDir = join(dir, 'migrations');
        async function migrate(names: ReadonlyArray<string>) {
            await Promise.all(
                names.map(async (name) => {
                    await cp(join(migrationsPath, name), join(migrationsDir, name), {
                        recursive: true,
                    });
                }),
            );
            await applySqliteMigrations({
                databasePath,
                migrationsDir,
            });
        }

        try {
            await migrate(
                (await readdir(migrationsPath)).filter((name) => {
                    return name < sidebarThreadsMigrationName;
                }),
            );
            const seedDatabase = new Database(databasePath);
            seedDatabase.exec(`
                INSERT INTO "Thread"
                    ("id", "repoPath", "cwd", "provider", "model", "status", "title", "origin", "parentThreadId", "deactivatedAt")
                VALUES
                    ('open', '/repo', '/repo', 'codex', 'model', 'idle', 'Open', 'user', NULL, NULL),
                    ('archived', '/repo', '/repo', 'codex', 'model', 'idle', 'Archived', 'user', NULL, '2026-01-01T00:00:00.000Z'),
                    ('side', '/repo', '/repo', 'codex', 'model', 'idle', 'Side', 'sideChat', 'archived', NULL),
                    ('review', '/repo', '/repo', 'codex', 'model', 'idle', 'Review', 'review', NULL, NULL)
            `);
            seedDatabase.close();

            await migrate([sidebarThreadsMigrationName]);

            const database = new Database(databasePath);
            assert.deepEquals(
                {
                    sidebarThreads: database
                        .prepare('SELECT "id", "title" FROM "SidebarThread" ORDER BY "id"')
                        .all(),
                    chats: database
                        .prepare(
                            'SELECT "id", "title", "origin", "sidebarThreadId", "deactivatedAt" FROM "Thread" ORDER BY "id"',
                        )
                        .all(),
                },
                {
                    sidebarThreads: [
                        {
                            id: 'archived',
                            title: 'Archived',
                        },
                        {
                            id: 'open',
                            title: 'Open',
                        },
                    ],
                    chats: [
                        {
                            id: 'archived',
                            title: 'AI Chat',
                            origin: 'user',
                            sidebarThreadId: 'archived',
                            deactivatedAt: '2026-01-01T00:00:00.000Z',
                        },
                        {
                            id: 'open',
                            title: 'AI Chat',
                            origin: 'user',
                            sidebarThreadId: 'open',
                            deactivatedAt: null,
                        },
                        {
                            id: 'review',
                            title: 'Review',
                            origin: 'review',
                            sidebarThreadId: null,
                            deactivatedAt: null,
                        },
                        {
                            id: 'side',
                            title: 'Side',
                            origin: 'user',
                            sidebarThreadId: 'archived',
                            deactivatedAt: '2026-01-01T00:00:00.000Z',
                        },
                    ],
                },
            );
            database.close();
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });
});
