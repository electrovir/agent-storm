import {InMemorySessionStore} from '@anthropic-ai/claude-agent-sdk';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isNewerClaudeSdk, openClaudeSdk} from './claude-sdk.js';

describe(isNewerClaudeSdk.name, () => {
    it('accepts only newer stable versions', () => {
        assert.deepEquals(
            [
                '0.2.10',
                '0.3.8',
                '0.3.9',
                '0.3.10',
                '0.3.11-beta.1',
                '0.4.0',
                '1.3.10',
                '../0.3.10',
            ].filter((version) => {
                return isNewerClaudeSdk({
                    installed: '0.3.9',
                    version,
                });
            }),
            [
                '0.3.10',
                '0.4.0',
                '1.3.10',
            ],
        );
    });
});

describe(openClaudeSdk.name, () => {
    it('deletes broken, outdated, and unfinished installs at startup', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'agent-storm-claude-sdk-'));
        try {
            const sdkDir = join(dataDir, 'claude-sdk');
            await Promise.all(
                [
                    '999.0.0',
                    '0.0.1',
                    'install-unfinished',
                ].map(async (folderName) => {
                    await mkdir(join(sdkDir, folderName), {
                        recursive: true,
                    });
                }),
            );
            const sdk = await openClaudeSdk({
                dataDir,
                sessionStore: Object.assign(new InMemorySessionStore(), {
                    loadSubagentTranscripts() {
                        return Promise.resolve(new Map());
                    },
                }),
                tempDir: dataDir,
            });

            assert.isDefined(sdk.provider);
            assert.isEmpty(await readdir(sdkDir));
        } finally {
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
