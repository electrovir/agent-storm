import {applySqliteMigrations, createSqliteWorkerAdapter} from 'agent-storm-util';
import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {PrismaClient} from './generated/client.js';

/** Runs `callback` against a freshly migrated build database, deleted afterwards. */
export async function withBuildDatabase(callback: (prismaClient: PrismaClient) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'build-database-'));
    const databasePath = join(dir, 'build.db');
    await applySqliteMigrations({
        databasePath,
        migrationsDir: resolve(import.meta.dirname, '..', '..', 'prisma', 'migrations'),
    });
    const prismaClient = new PrismaClient({
        adapter: createSqliteWorkerAdapter({
            databasePath,
            workerPath: await bundleSqliteWorker(dir),
        }),
    });
    try {
        await callback(prismaClient);
    } finally {
        await prismaClient.$disconnect();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}
