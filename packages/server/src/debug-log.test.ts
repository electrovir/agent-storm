import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const testInstance = `debug-log-test-${randomUUID()}`;
/** Linux keeps the server's temp files in the data folder, so the test gets its own. */
const testDataDir = await mkdtemp(join(tmpdir(), `agent-storm-${testInstance}-`));
const previousEnv = {
    AGENT_STORM_INSTANCE: process.env.AGENT_STORM_INSTANCE,
    AGENT_STORM_DATA_DIR: process.env.AGENT_STORM_DATA_DIR,
};
process.env.AGENT_STORM_INSTANCE = testInstance;
process.env.AGENT_STORM_DATA_DIR = testDataDir;
const {pruneDebugLogs} = await import('./debug-log.js');
const {debugLogDir, userTempDir} = await import('./file-paths.js');
getObjectTypedEntries(previousEnv).forEach(
    ([
        key,
        value,
    ]) => {
        if (value == undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    },
);

describe(pruneDebugLogs.name, () => {
    it('prunes expired log files when the log directory contains an old subfolder', async () => {
        assert.isTrue(debugLogDir.includes(testInstance));
        const expiredLog = join(debugLogDir, 'expired.jsonl');
        const archivedLogs = join(debugLogDir, 'archive');
        /** The server makes its temp folder at startup, which the test skips. */
        await mkdir(userTempDir, {
            recursive: true,
        });
        await mkdir(debugLogDir);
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

            await pruneDebugLogs();

            assert.deepEquals((await readdir(debugLogDir)).toSorted(), [
                'archive',
                'recent.jsonl',
            ]);
        } finally {
            await Promise.all(
                [
                    debugLogDir,
                    testDataDir,
                ].map((dir) => {
                    return rm(dir, {
                        recursive: true,
                        force: true,
                    });
                }),
            );
        }
    });
});
