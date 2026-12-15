import {assert} from '@augment-vir/assert';
import {createArray, getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const testInstance = `perf-log-test-${randomUUID()}`;
/** Linux keeps the server's temp files in the data folder, so the test gets its own. */
const testDataDir = await mkdtemp(join(tmpdir(), `agent-storm-${testInstance}-`));
const previousEnv = {
    AGENT_STORM_INSTANCE: process.env.AGENT_STORM_INSTANCE,
    AGENT_STORM_DATA_DIR: process.env.AGENT_STORM_DATA_DIR,
};
process.env.AGENT_STORM_INSTANCE = testInstance;
process.env.AGENT_STORM_DATA_DIR = testDataDir;
const {appendPerfLog} = await import('./perf-log.js');
const {perfLogPath, userTempDir} = await import('./file-paths.js');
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

        /** The server makes its temp folder at startup, which the test skips. */
        await mkdir(userTempDir, {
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
                    testDataDir,
                ].map((logPath) => {
                    return rm(logPath, {
                        recursive: true,
                        force: true,
                    });
                }),
            );
        }
    });
});
