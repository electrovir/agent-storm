import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
import {mock} from 'node:test';
import {readRunningCoreVersion} from './core-version.js';
import {monorepoRoot} from './file-paths.js';

describe(readRunningCoreVersion.name, () => {
    it('retries a failed shared read and keeps the recovered version', async () => {
        const versionPath = resolve(monorepoRoot, 'packages', 'core', 'package.json');
        const firstRead = Promise.withResolvers<string>();
        const versionFile = {
            contents: firstRead.promise,
        };
        const readFile = fsPromises.readFile;
        const mockedRead = mock.method(
            fsPromises,
            'readFile',
            (...args: Parameters<typeof readFile>) => {
                return args[0] === versionPath ? versionFile.contents : readFile(...args);
            },
        );
        syncBuiltinESMExports();
        try {
            const failure = new Error('The core version file could not be read.');
            const failedReads = Promise.allSettled([
                readRunningCoreVersion(),
                readRunningCoreVersion(),
            ]);
            firstRead.reject(failure);
            assert.deepEquals(await failedReads, [
                {
                    status: 'rejected',
                    reason: failure,
                },
                {
                    status: 'rejected',
                    reason: failure,
                },
            ]);

            versionFile.contents = Promise.resolve('{"version":"1.2.3"}');
            const recovered = readRunningCoreVersion();
            assert.strictEquals(await recovered, '1.2.3');
            assert.strictEquals(readRunningCoreVersion(), recovered);
            assert.isLengthExactly(
                mockedRead.mock.calls.filter(({arguments: [path]}) => path === versionPath),
                2,
            );
        } finally {
            mockedRead.mock.restore();
            syncBuiltinESMExports();
        }
    });
});
