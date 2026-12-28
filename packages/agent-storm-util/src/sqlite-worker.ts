/**
 * The worker side of `createSqliteWorkerAdapter`: runs each request against one better-sqlite3
 * connection and posts back its result. Given a `migrationsDir`, it applies those migrations for
 * `applySqliteMigrationsInWorker` instead.
 */

import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage, PromiseQueue} from '@augment-vir/common';
import {PrismaBetterSqlite3} from '@prisma/adapter-better-sqlite3';
import {
    isDriverAdapterError,
    type SqlQueryable,
    type Transaction,
} from '@prisma/driver-adapter-utils';
import {randomUUID} from 'node:crypto';
import {parentPort, workerData} from 'node:worker_threads';
import {assertWrapValidShape} from 'object-shape-tester';
import {applySqliteMigrations, type SqliteMigrationWorkerMessage} from './migrate-sqlite.js';
import {
    sqliteWorkerDataShape,
    SqliteWorkerMethod,
    type SqliteWorkerCalls,
    type SqliteWorkerRequest,
    type SqliteWorkerResponse,
} from './sqlite-worker-adapter.js';

const port = assertWrap.isDefined(parentPort);
const {databasePath, migrationsDir} = assertWrapValidShape(workerData, sqliteWorkerDataShape);

async function serveQueries() {
    const adapter = await new PrismaBetterSqlite3({
        url: `file:${databasePath}`,
    }).connect();
    /**
     * With WAL (set by `applySqliteMigrations`), this drops the disk sync on each commit. An OS
     * crash can lose the newest commits but can't corrupt the database.
     */
    await adapter.executeScript('PRAGMA synchronous = NORMAL');
    /** The native adapter runs standalone queries on the same connection as the open transaction. */
    const connectionQueue = new PromiseQueue();
    const transactions = new Map<
        string,
        {
            transaction: Transaction;
            finish: () => void;
        }
    >();

    function getTransaction(transactionId: string) {
        return assertWrap.isDefined(
            transactions.get(transactionId),
            `No open SQLite transaction ${transactionId}.`,
        );
    }

    function runQuery<Result>(
        transactionId: string | undefined,
        run: (queryable: Readonly<SqlQueryable>) => Promise<Result>,
    ) {
        return transactionId == undefined
            ? connectionQueue.add(async () => await run(adapter))
            : run(getTransaction(transactionId).transaction);
    }

    async function finishTransaction(
        transactionId: string,
        finish: (transaction: Readonly<Transaction>) => Promise<void>,
    ) {
        const openTransaction = getTransaction(transactionId);
        try {
            await finish(openTransaction.transaction);
        } finally {
            transactions.delete(transactionId);
            openTransaction.finish();
        }
    }

    const handlers: {
        [Method in SqliteWorkerMethod]: (
            params: SqliteWorkerCalls[Method]['params'],
        ) => Promise<SqliteWorkerCalls[Method]['result']>;
    } = {
        async [SqliteWorkerMethod.QueryRaw]({query, transactionId}) {
            return await runQuery(transactionId, (queryable) => queryable.queryRaw(query));
        },
        async [SqliteWorkerMethod.ExecuteRaw]({query, transactionId}) {
            return await runQuery(transactionId, (queryable) => queryable.executeRaw(query));
        },
        async [SqliteWorkerMethod.ExecuteScript]({script}) {
            await connectionQueue.add(async () => await adapter.executeScript(script));
        },
        async [SqliteWorkerMethod.StartTransaction]({isolationLevel}) {
            const started =
                Promise.withResolvers<
                    SqliteWorkerCalls[SqliteWorkerMethod.StartTransaction]['result']
                >();
            connectionQueue
                .add(async () => {
                    const transaction = await adapter.startTransaction(isolationLevel);
                    const transactionId = randomUUID();
                    const finished = Promise.withResolvers<void>();
                    transactions.set(transactionId, {
                        transaction,
                        finish: finished.resolve,
                    });
                    started.resolve({
                        transactionId,
                        options: transaction.options,
                    });
                    await finished.promise;
                })
                .catch(started.reject);
            return await started.promise;
        },
        async [SqliteWorkerMethod.Commit]({transactionId}) {
            await finishTransaction(transactionId, (transaction) => transaction.commit());
        },
        async [SqliteWorkerMethod.Rollback]({transactionId}) {
            await finishTransaction(transactionId, async (transaction) => {
                /** Prisma calls `rollback()` directly after a failed `COMMIT`. */
                try {
                    if (!transaction.options.usePhantomQuery) {
                        await transaction.executeRaw({
                            sql: 'ROLLBACK',
                            args: [],
                            argTypes: [],
                        });
                    }
                } catch (error) {
                    if (
                        !isDriverAdapterError(error) ||
                        error.cause.kind !== 'sqlite' ||
                        error.cause.message !== 'cannot rollback - no transaction is active'
                    ) {
                        throw error;
                    }
                } finally {
                    await transaction.rollback();
                }
            });
        },
        async [SqliteWorkerMethod.Dispose]() {
            await adapter.dispose();
        },
    };

    port.on('message', async (request: SqliteWorkerRequest) => {
        try {
            const result = await (
                handlers[request.method] satisfies (params: never) => Promise<unknown> as (
                    params: SqliteWorkerRequest['params'],
                ) => Promise<unknown>
            )(request.params);
            port.postMessage({
                id: request.id,
                result,
            } satisfies SqliteWorkerResponse);
        } catch (error) {
            port.postMessage(
                (isDriverAdapterError(error)
                    ? {
                          id: request.id,
                          driverAdapterError: error.cause,
                      }
                    : {
                          id: request.id,
                          errorMessage: extractErrorMessage(error),
                      }) satisfies SqliteWorkerResponse,
            );
        }
    });
}

if (migrationsDir) {
    port.postMessage({
        appliedNames: await applySqliteMigrations({
            databasePath,
            migrationsDir,
            onMigrating() {
                port.postMessage({
                    isMigrating: true,
                } satisfies SqliteMigrationWorkerMessage);
            },
        }),
    } satisfies SqliteMigrationWorkerMessage);
} else {
    await serveQueries();
}
