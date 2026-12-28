import {assert, assertWrap, waitUntil} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import fsPromises, {
    appendFile,
    mkdir,
    readFile,
    readdir,
    rm,
    utimes,
    writeFile,
} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {setImmediate as waitForImmediate} from 'node:timers/promises';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-debug-log-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const testInstance = `debug-log-test-${randomUUID()}`;
const previousInstance = process.env.AGENT_STORM_INSTANCE;
process.env.AGENT_STORM_INSTANCE = testInstance;
const {appendDebugLog} = await import('./debug-log.js');
const {debugLogDir} = await import('./file-paths.js');
if (previousInstance == undefined) {
    delete process.env.AGENT_STORM_INSTANCE;
} else {
    process.env.AGENT_STORM_INSTANCE = previousInstance;
}
assert.isTrue(debugLogDir.includes(testInstance));

const entry = {
    at: '2026-12-01T00:00:00.000Z',
    event: 'test event',
    details: {},
};

describe(appendDebugLog.name, () => {
    it('writes the batch before pruning expired log files and leaving old subfolders alone', async () => {
        const expiredLog = join(debugLogDir, 'expired.jsonl');
        const archivedLogs = join(debugLogDir, 'archive');
        /** Its parent is created by the server's startup, and the test runs without one. */
        await mkdir(debugLogDir, {
            recursive: true,
        });
        try {
            await Promise.all([
                writeFile(expiredLog, ''),
                mkdir(archivedLogs),
                writeFile(join(debugLogDir, 'recent.jsonl'), ''),
            ]);
            await Promise.all([
                utimes(expiredLog, 1, 1),
                utimes(archivedLogs, 1, 1),
            ]);

            const readDirectory = readdir;
            const pruningStarted = Promise.withResolvers<void>();
            const releasePruning = Promise.withResolvers<void>();
            const readDirectoryMock = mock.method(
                fsPromises,
                'readdir',
                (...args: Parameters<typeof readdir>) => {
                    if (args[0] !== debugLogDir) {
                        return readDirectory(...args);
                    }
                    pruningStarted.resolve();
                    return releasePruning.promise.then(() => readDirectory(...args));
                },
            );
            syncBuiltinESMExports();
            const metadata = {
                windowId: 'test-window',
                pageUrl: '',
            };
            const written = appendDebugLog({
                ...metadata,
                entries: [
                    entry,
                ],
            }).then(() => true);
            try {
                assert.isUndefined(
                    await Promise.race([
                        pruningStarted.promise,
                        written,
                    ]),
                );
                assert.isTrue(
                    await Promise.race([
                        written,
                        waitForImmediate(false),
                    ]),
                );
            } finally {
                releasePruning.resolve();
                await written;
                readDirectoryMock.mock.restore();
                syncBuiltinESMExports();
            }
            await waitUntil.isFalse(async () => {
                return (await readDirectory(debugLogDir)).includes('expired.jsonl');
            });
            const files = (await readDirectory(debugLogDir)).toSorted();
            const logFile = assertWrap.isDefined(files.find((name) => /^\d/.test(name)));
            assert.deepEquals(files, [
                logFile,
                'archive',
                'recent.jsonl',
            ]);
            assert.strictEquals(
                await readFile(join(debugLogDir, logFile), 'utf8'),
                `${JSON.stringify({
                    ...metadata,
                    ...entry,
                })}\n`,
            );
        } finally {
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('waits for the previous batch before appending the next one', async () => {
        await mkdir(debugLogDir, {
            recursive: true,
        });
        const writeLog = appendFile;
        const firstWriteStarted = Promise.withResolvers<void>();
        const releaseFirstWrite = Promise.withResolvers<void>();
        const writeMock = mock.method(
            fsPromises,
            'appendFile',
            async (...args: Parameters<typeof appendFile>) => {
                if (!writeMock.mock.callCount()) {
                    firstWriteStarted.resolve();
                    await releaseFirstWrite.promise;
                }
                await writeLog(...args);
            },
        );
        syncBuiltinESMExports();
        const windows = [
            'first-window',
            'second-window',
        ];
        const written = Promise.all(
            windows.map((windowId) => {
                return appendDebugLog({
                    windowId,
                    pageUrl: '',
                    entries: [
                        entry,
                    ],
                });
            }),
        );
        try {
            await Promise.race([
                firstWriteStarted.promise,
                written,
            ]);
            assert.strictEquals(writeMock.mock.callCount(), 1);
            releaseFirstWrite.resolve();
            await written;

            const files = (await readdir(debugLogDir)).toSorted();
            const contents = await Promise.all(
                files.map((file) => readFile(join(debugLogDir, file), 'utf8')),
            );
            assert.strictEquals(
                contents.join(''),
                windows
                    .map((windowId) => {
                        return `${JSON.stringify({
                            windowId,
                            pageUrl: '',
                            ...entry,
                        })}\n`;
                    })
                    .join(''),
            );
        } finally {
            releaseFirstWrite.resolve();
            await written;
            writeMock.mock.restore();
            syncBuiltinESMExports();
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
