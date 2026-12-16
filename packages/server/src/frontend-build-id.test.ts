import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import fsPromises, {mkdtemp, rename, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {frontendIndexPath} from './file-paths.js';
import {readFrontendBuildId} from './frontend-build-id.js';

describe(readFrontendBuildId.name, () => {
    it('shares lookups, detects rebuilds, and reuses a stable empty build ID', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'agent-storm-build-id-'));
        const indexPath = join(directory, 'index.html');
        const rebuiltPath = join(directory, 'rebuilt.html');
        const firstIndex = '<script type="module" src="/first.js"></script>';
        const firstReadStarted = Promise.withResolvers<void>();
        const releaseFirstRead = Promise.withResolvers<void>();
        const {readFile, stat} = fsPromises;
        const mockedStat = mock.method(
            fsPromises,
            'stat',
            (
                ...[
                    path,
                    options,
                ]: Parameters<typeof stat>
            ) => {
                return stat(path === frontendIndexPath ? indexPath : path, options);
            },
        );
        const mockedRead = mock.method(
            fsPromises,
            'readFile',
            (
                ...[
                    path,
                    options,
                ]: Parameters<typeof readFile>
            ) => {
                if (path !== frontendIndexPath) {
                    return readFile(path, options);
                }
                return readFile(indexPath, 'utf8').then(async (index) => {
                    if (index === firstIndex) {
                        firstReadStarted.resolve();
                        await releaseFirstRead.promise;
                    }
                    return index;
                });
            },
        );
        syncBuiltinESMExports();
        try {
            await writeFile(indexPath, firstIndex);
            const first = readFrontendBuildId();
            const overlapping = readFrontendBuildId();
            await firstReadStarted.promise;

            await writeFile(rebuiltPath, '<script type="module" src="/rebuilt.js"></script>');
            await rename(rebuiltPath, indexPath);
            const afterRebuild = readFrontendBuildId();
            releaseFirstRead.resolve();
            assert.deepEquals(
                await Promise.all([
                    first,
                    overlapping,
                    afterRebuild,
                ]),
                [
                    '',
                    '',
                    '/rebuilt.js',
                ],
            );
            assert.strictEquals(first, overlapping);

            await writeFile(indexPath, '<html></html>');
            const readsBeforePlaceholder = mockedRead.mock.callCount();
            assert.deepEquals(
                [
                    await readFrontendBuildId(),
                    await readFrontendBuildId(),
                ],
                [
                    '',
                    '',
                ],
            );
            assert.strictEquals(mockedRead.mock.callCount(), readsBeforePlaceholder + 1);

            await writeFile(indexPath, '<script type="module" src="/ready.js"></script>');
            assert.strictEquals(await readFrontendBuildId(), '/ready.js');
        } finally {
            releaseFirstRead.resolve();
            mockedRead.mock.restore();
            mockedStat.mock.restore();
            syncBuiltinESMExports();
            await rm(directory, {
                recursive: true,
                force: true,
            });
        }
    });
});
