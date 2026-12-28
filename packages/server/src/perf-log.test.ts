import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, readFile, rm, stat, truncate, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-perf-log-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const testInstance = `perf-log-test-${randomUUID()}`;
const previousInstance = process.env.AGENT_STORM_INSTANCE;
process.env.AGENT_STORM_INSTANCE = testInstance;
const {appendPerfLog} = await import('./perf-log.js');
const {perfLogPath} = await import('./file-paths.js');
if (previousInstance == undefined) {
    delete process.env.AGENT_STORM_INSTANCE;
} else {
    process.env.AGENT_STORM_INSTANCE = previousInstance;
}

describe(appendPerfLog.name, () => {
    it('keeps every concurrent report when the log rotates', async () => {
        assert.isTrue(perfLogPath.includes(testInstance));
        const rotatedPath = `${perfLogPath}.old`;
        const originalSize = 32_000_000;
        const reports = createArray(16, (reportNumber) => {
            return {
                at: '2026-12-04T00:00:00.000Z',
                reportNumber,
            };
        });

        /** The server's startup creates this folder, and the test runs without one. */
        await mkdir(dirname(perfLogPath), {
            recursive: true,
        });
        await writeFile(perfLogPath, '', {
            flag: 'wx',
        });
        try {
            await truncate(perfLogPath, originalSize);
            await Promise.all(reports.map((report) => appendPerfLog(report)));

            assert.deepEquals(
                {
                    rotatedSize: (await stat(rotatedPath)).size,
                    reports: (await readFile(perfLogPath, 'utf8')).trimEnd().split('\n'),
                },
                {
                    rotatedSize: originalSize,
                    reports: reports.map((report) => JSON.stringify(report)),
                },
            );
        } finally {
            await Promise.all(
                [
                    perfLogPath,
                    rotatedPath,
                ].map((logPath) => {
                    return rm(logPath, {
                        force: true,
                    });
                }),
            );
        }
    });
});
