import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agentStormUpdateConfig} from './update-config.js';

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
                0o111,
            );
        } finally {
            await rm(releaseDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
