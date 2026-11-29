import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createKeyUsageStore} from './key-usage-store.js';
import {openMetricsDatabase} from './metrics-database.js';

/** Runs `callback` with a store on a fresh database that is deleted after. */
export async function withKeyUsageStore(
    callback: (store: ReturnType<typeof createKeyUsageStore>) => Promise<void>,
) {
    const dir = await mkdtemp(join(tmpdir(), 'key-usage-store-'));
    const prismaClient = await openMetricsDatabase(
        dir,
        resolve(import.meta.dirname, '..', '..', 'prisma', 'migrations'),
        await bundleSqliteWorker(dir),
    );
    try {
        await callback(createKeyUsageStore(prismaClient));
    } finally {
        await prismaClient.$disconnect();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}
