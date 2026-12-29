import {assert} from '@augment-vir/assert';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agentStormUpdateConfig} from './update-config.js';

/**
 * Windows files have no execute bits, and node-pty only uses its spawn helper on macOS and Linux;
 * the `stat` still proves the helper was installed.
 */
const expectedExecuteBits = (
    {
        [OperatingSystem.Mac]: 0o111,
        [OperatingSystem.Linux]: 0o111,
        [OperatingSystem.Windows]: 0,
    } satisfies Record<OperatingSystem, number>
)[currentOperatingSystem];

describe('agentStormUpdateConfig.afterUnpack', () => {
    it('installs production dependencies and makes node-pty spawn helpers executable', async () => {
        const releaseDir = await mkdtemp(join(tmpdir(), 'agent-storm-after-unpack-'));
        try {
            const fakePtyDir = join(releaseDir, 'node-pty');
            await mkdir(join(fakePtyDir, 'prebuilds', 'fake-platform'), {
                recursive: true,
            });
            await writeFile(
                join(fakePtyDir, 'package.json'),
                JSON.stringify({
                    name: 'node-pty',
                    version: '1.0.0',
                }),
            );
            await writeFile(join(fakePtyDir, 'prebuilds', 'fake-platform', 'spawn-helper'), '', {
                mode: 0o644,
            });
            await writeFile(
                join(releaseDir, 'package.json'),
                JSON.stringify({
                    name: 'fake-release',
                    version: '1.0.0',
                    dependencies: {
                        'node-pty': 'file:node-pty',
                    },
                }),
            );
            await writeFile(
                join(releaseDir, 'package-lock.json'),
                JSON.stringify({
                    name: 'fake-release',
                    version: '1.0.0',
                    lockfileVersion: 3,
                    requires: true,
                    packages: {
                        '': {
                            name: 'fake-release',
                            version: '1.0.0',
                            dependencies: {
                                'node-pty': 'file:node-pty',
                            },
                        },
                        'node_modules/node-pty': {
                            resolved: 'node-pty',
                            link: true,
                        },
                        'node-pty': {
                            version: '1.0.0',
                        },
                    },
                }),
            );

            await agentStormUpdateConfig.afterUnpack?.({
                folder: 'app',
                dir: releaseDir,
            });

            assert.strictEquals(
                (
                    await stat(
                        join(
                            releaseDir,
                            'node_modules',
                            'node-pty',
                            'prebuilds',
                            'fake-platform',
                            'spawn-helper',
                        ),
                    )
                ).mode & 0o111,
                expectedExecuteBits,
            );
        } finally {
            await rm(releaseDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
