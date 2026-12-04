import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {randomUUID} from 'node:crypto';
import {readFile, rm, stat, truncate, writeFile} from 'node:fs/promises';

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
