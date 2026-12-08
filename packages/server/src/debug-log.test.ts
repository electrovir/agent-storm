import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdir, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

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
            await rm(debugLogDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
