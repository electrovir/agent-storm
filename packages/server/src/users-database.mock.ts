import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {
    createUserStore,
    openUsersDatabase,
    setUserStore,
    type UserStore,
} from './users-database.js';

/** Runs `callback` with the user store answering from a real, temporary users database. */
export async function withTestUserStore(callback: (store: UserStore) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'users-database-'));
    const database = await openUsersDatabase({
        databasePath: join(dir, 'users.db'),
        migrationsDir: resolve(import.meta.dirname, '..', '..', 'common', 'prisma', 'migrations'),
        workerPath: await bundleSqliteWorker(dir),
    });
    try {
        const store = createUserStore(database);
        setUserStore(store);
        await callback(store);
    } finally {
        await database.$disconnect();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}
