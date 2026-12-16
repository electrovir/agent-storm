import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    readReleaseCoreVersion,
    readReleaseDaemonProtocolVersion,
    writeReleaseCoreVersion,
    writeReleaseDaemonProtocolVersion,
} from './versions.js';

describe(readReleaseCoreVersion.name, () => {
    it('reads what writeReleaseCoreVersion recorded', async () => {
        const releaseDir = await mkdtemp(join(tmpdir(), 'agent-storm-core-version-'));
        await writeReleaseCoreVersion({
            releaseDir,
            coreVersion: '1.2.3',
        });

        assert.strictEquals(await readReleaseCoreVersion(releaseDir), '1.2.3');
    });
    it('is undefined for a folder with no recorded version', async () => {
        assert.isUndefined(
            await readReleaseCoreVersion(await mkdtemp(join(tmpdir(), 'agent-storm-empty-'))),
        );
    });
});

describe(readReleaseDaemonProtocolVersion.name, () => {
    it('reads what writeReleaseDaemonProtocolVersion recorded', async () => {
        const releaseDir = await mkdtemp(join(tmpdir(), 'agent-storm-daemon-protocol-'));
        await writeReleaseDaemonProtocolVersion({
            releaseDir,
            daemonProtocolVersion: 6,
        });

        assert.strictEquals(await readReleaseDaemonProtocolVersion(releaseDir), 6);
    });
    it('is undefined for a release that never recorded one', async () => {
        assert.isUndefined(
            await readReleaseDaemonProtocolVersion(
                await mkdtemp(join(tmpdir(), 'agent-storm-empty-')),
            ),
        );
    });
});
