import {assert, assertWrap, waitUntil} from '@augment-vir/assert';
import {wrapPromiseInTimeout} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import fsPromises, {
    appendFile,
    mkdir,
    open,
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
const {appendDebugLog, startGhCallDebugLog} = await import('./debug-log.js');
const {debugLogDir, settingsJsonPath} = await import('./file-paths.js');
const {runGh, setGhCallLogger} = await import('agent-storm-util');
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

describe(startGhCallDebugLog.name, () => {
    it('returns the command result while its log write is pending', async () => {
        const {PATH: originalPath} = process.env;
        const commandDir = join(dataDir, 'commands');
        await mkdir(commandDir, {
            recursive: true,
        });
        await writeFile(
            join(commandDir, 'gh'),
            [
                '#!/bin/sh',
                "printf '%s' 'fixture result'",
                String.raw`printf '%s\n' '* Request at fixture' '< HTTP/2 200' '< X-Ratelimit-Resource: core' '< X-Ratelimit-Used: 10' '< X-Ratelimit-Remaining: 4990' '< X-Ratelimit-Reset: 2200000000' '* Request took 1ms' 'fixture notice' >&2`,
            ].join('\n'),
            {
                mode: 0o700,
            },
        );
        await writeFile(
            settingsJsonPath,
            JSON.stringify({
                enableDebugLogs: true,
            }),
        );
        const writeLog = appendFile;
        const writeStarted = Promise.withResolvers<void>();
        const releaseWrite = Promise.withResolvers<void>();
        const clockMock = mock.method(Date, 'now', () => Date.parse(entry.at));
        const writeMock = mock.method(
            fsPromises,
            'appendFile',
            async (...args: Parameters<typeof appendFile>) => {
                writeStarted.resolve();
                await releaseWrite.promise;
                await writeLog(...args);
            },
        );
        syncBuiltinESMExports();
        process.env.PATH = commandDir;
        startGhCallDebugLog();
        const result = runGh([
            'fixture   query',
        ]);
        try {
            await wrapPromiseInTimeout(
                {
                    seconds: 3,
                },
                writeStarted.promise,
            );
            assert.strictEquals(writeMock.mock.callCount(), 1);
            assert.deepEquals(
                await Promise.race([
                    result,
                    waitForImmediate(undefined),
                ]),
                {
                    stdout: 'fixture result',
                    stderr: 'fixture notice',
                    exitCode: 0,
                },
            );
            releaseWrite.resolve();
            await Promise.all(writeMock.mock.calls.map(({result}) => assertWrap.isDefined(result)));
            assert.deepEquals(
                JSON.parse(await readFile(join(debugLogDir, '2026-12-01T00.jsonl'), 'utf8')),
                {
                    windowId: 'server',
                    pageUrl: '',
                    at: entry.at,
                    event: 'gh-call',
                    details: {
                        args: ['fixture query'],
                        exitCode: 0,
                        durationMs: 0,
                        httpStatuses: [200],
                        requests: [
                            {
                                resource: 'core',
                                used: 10,
                                remaining: 4990,
                                resetAt: 2_200_000_000,
                            },
                        ],
                    },
                },
            );
        } finally {
            releaseWrite.resolve();
            await result;
            await Promise.all(writeMock.mock.calls.map(({result}) => assertWrap.isDefined(result)));
            setGhCallLogger(undefined);
            if (originalPath == undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
            writeMock.mock.restore();
            clockMock.mock.restore();
            syncBuiltinESMExports();
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });
});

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

    it('combines waiting batches and finishes uploads while the idle file closes', async () => {
        await mkdir(debugLogDir, {
            recursive: true,
        });
        const writeLog = appendFile;
        const openLog = open;
        const clockMock = mock.method(Date, 'now', () => Date.parse(entry.at));
        const closeStarted = Promise.withResolvers<void>();
        const releaseClose = Promise.withResolvers<void>();
        const closingFiles: Promise<void>[] = [];
        const openMock = mock.method(
            fsPromises,
            'open',
            async (...args: Parameters<typeof open>) => {
                const handle = await openLog(...args);
                const close = handle.close.bind(handle);
                mock.method(handle, 'close', () => {
                    const closing = releaseClose.promise.then(close);
                    closingFiles.push(closing);
                    closeStarted.resolve();
                    return closing;
                });
                return handle;
            },
        );
        const firstWriteStarted = Promise.withResolvers<void>();
        const releaseFirstWrite = Promise.withResolvers<void>();
        const secondWriteStarted = Promise.withResolvers<void>();
        const releaseSecondWrite = Promise.withResolvers<void>();
        const writeMock = mock.method(
            fsPromises,
            'appendFile',
            async (...args: Parameters<typeof appendFile>) => {
                if (!writeMock.mock.callCount()) {
                    firstWriteStarted.resolve();
                    await releaseFirstWrite.promise;
                } else if (writeMock.mock.callCount() === 1) {
                    secondWriteStarted.resolve();
                    await releaseSecondWrite.promise;
                }
                await writeLog(...args);
            },
        );
        syncBuiltinESMExports();
        const windows = [
            'first-window',
            'second-window',
            'third-window',
            'fourth-window',
            'later-window',
        ] as const;
        function writeWindow(windowId: string) {
            return appendDebugLog({
                windowId,
                pageUrl: '',
                entries: [
                    entry,
                ],
            });
        }
        const firstWrite = writeWindow(windows[0]);
        const waitingWrites = Promise.all([
            writeWindow(windows[1]),
            writeWindow(windows[2]),
        ]);
        const written = Promise.all([
            firstWrite,
            waitingWrites,
            firstWrite.then(() => writeWindow(windows[3])),
        ]);
        try {
            await Promise.race([
                firstWriteStarted.promise,
                written,
            ]);
            assert.strictEquals(writeMock.mock.callCount(), 1);
            releaseFirstWrite.resolve();
            await Promise.race([
                secondWriteStarted.promise,
                written,
            ]);
            assert.isFalse(
                await Promise.race([
                    waitingWrites.then(() => true),
                    waitForImmediate(false),
                ]),
            );
            assert.strictEquals(writeMock.mock.callCount(), 2);
            releaseSecondWrite.resolve();
            await Promise.race([
                closeStarted.promise,
                written,
            ]);
            assert.isTrue(
                await Promise.race([
                    written.then(() => true),
                    waitForImmediate(false),
                ]),
            );

            assert.strictEquals(writeMock.mock.callCount(), 3);
            assert.strictEquals(openMock.mock.callCount(), 1);
            assert.isLengthExactly(closingFiles, 1);
            await writeWindow(windows[4]);
            assert.strictEquals(writeMock.mock.callCount(), 4);
            assert.strictEquals(openMock.mock.callCount(), 2);
            releaseClose.resolve();
            await Promise.all(closingFiles);
            assert.deepEquals(
                await Promise.all(openMock.mock.calls.map(async ({result}) => (await result)?.fd)),
                [
                    -1,
                    -1,
                ],
            );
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
            releaseSecondWrite.resolve();
            releaseClose.resolve();
            await written;
            await Promise.all(closingFiles);
            writeMock.mock.restore();
            openMock.mock.restore();
            clockMock.mock.restore();
            syncBuiltinESMExports();
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('appends the queued batch after an earlier write fails', async () => {
        await mkdir(debugLogDir, {
            recursive: true,
        });
        const writeLog = appendFile;
        const writeMock = mock.method(
            fsPromises,
            'appendFile',
            async (...args: Parameters<typeof appendFile>) => {
                if (!writeMock.mock.callCount()) {
                    throw new Error('Fixture append failed.');
                }
                await writeLog(...args);
            },
        );
        syncBuiltinESMExports();
        try {
            const metadata = {
                windowId: 'test-window',
                pageUrl: '',
            };
            await Promise.all([
                appendDebugLog({
                    ...metadata,
                    entries: [
                        {
                            ...entry,
                            event: 'failed write',
                        },
                    ],
                }),
                appendDebugLog({
                    ...metadata,
                    entries: [
                        entry,
                    ],
                }),
            ]);

            const files = await readdir(debugLogDir);
            assert.isLengthExactly(files, 1);
            assert.strictEquals(
                await readFile(join(debugLogDir, files[0]), 'utf8'),
                `${JSON.stringify({
                    ...metadata,
                    ...entry,
                })}\n`,
            );
        } finally {
            writeMock.mock.restore();
            syncBuiltinESMExports();
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
