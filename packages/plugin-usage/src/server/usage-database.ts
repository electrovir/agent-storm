import {
    applySqliteMigrationsInWorker,
    createSqliteWorkerAdapter,
    sqliteWorkerFileName,
} from 'agent-storm-util';
import {type AnyDuration} from 'date-vir';
import {resolve} from 'node:path';
import {PrismaClient} from './generated/client.js';

/**
 * Prisma's own limits are a few seconds, which a busy computer exceeds while the server starts. A
 * transaction that fails then keeps the whole plugin from starting.
 */
const transactionLimit = {
    milliseconds: 60_000,
} as const satisfies AnyDuration;

/**
 * Opens the plugin's database in `dataDir`, first applying the migrations the plugin build copies
 * beside the server bundle. Its queries run in the worker thread the build bundles there too.
 */
export async function openUsageDatabase(
    dataDir: string,
    /** Tests point this at the package's own migrations, since they run unbundled. */
    migrationsDir = resolve(import.meta.dirname, 'migrations'),
    /** Tests point this at a worker they bundle, for the same reason. */
    workerPath = resolve(import.meta.dirname, sqliteWorkerFileName),
) {
    const databasePath = resolve(dataDir, 'usage.db');
    await applySqliteMigrationsInWorker({
        databasePath,
        migrationsDir,
        workerPath,
    });
    return new PrismaClient({
        adapter: createSqliteWorkerAdapter({
            databasePath,
            workerPath,
        }),
        transactionOptions: {
            maxWait: transactionLimit.milliseconds,
            timeout: transactionLimit.milliseconds,
        },
    });
}
