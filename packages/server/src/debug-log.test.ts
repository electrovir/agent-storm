import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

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
const {pruneDebugLogs} = await import('./debug-log.js');
const {debugLogDir} = await import('./file-paths.js');
if (previousInstance == undefined) {
    delete process.env.AGENT_STORM_INSTANCE;
} else {
    process.env.AGENT_STORM_INSTANCE = previousInstance;
}

describe(pruneDebugLogs.name, () => {
    it('prunes expired log files when the log directory contains an old subfolder', async () => {
        assert.isTrue(debugLogDir.includes(testInstance));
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

            await pruneDebugLogs();

            assert.deepEquals((await readdir(debugLogDir)).toSorted(), [
                'archive',
                'recent.jsonl',
            ]);
        } finally {
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
