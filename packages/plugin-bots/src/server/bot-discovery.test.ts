import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBotId, createRepoId, readRepoConfig} from './bot-discovery.js';

describe(createBotId.name, () => {
    it('keeps a bot id across calls and tells bots and repos apart', () => {
        const repoPath = '/repos/example';
        const botId = createBotId({
            repoPath,
            name: 'watch-slack',
        });

        assert.deepEquals(
            [
                createBotId({
                    repoPath,
                    name: 'watch-slack',
                }),
                botId ===
                    createBotId({
                        repoPath,
                        name: 'release',
                    }),
                botId ===
                    createBotId({
                        repoPath: '/repos/other',
                        name: 'watch-slack',
                    }),
                botId === createRepoId(repoPath),
            ],
            [
                botId,
                false,
                false,
                false,
            ],
        );
    });
});

describe(readRepoConfig.name, () => {
    it('knows the bot names of a TS config only from its approved settings', async () => {
        const repoPath = await mkdtemp(join(tmpdir(), 'agent-storm-bot-config-'));
        try {
            await mkdir(join(repoPath, '.agent-storm'));
            await writeFile(
                join(repoPath, '.agent-storm', 'agent-storm.config.ts'),
                'export default {bots: {}};',
            );

            assert.deepEquals(
                [
                    (await readRepoConfig(repoPath))?.botNames,
                    (await readRepoConfig(repoPath, () => Promise.resolve([])))?.botNames,
                    (
                        await readRepoConfig(repoPath, () => {
                            return Promise.resolve([
                                {
                                    bots: {
                                        release: './release.bot.ts',
                                    },
                                },
                            ]);
                        })
                    )?.botNames?.map(String),
                ],
                [
                    undefined,
                    undefined,
                    [
                        'release',
                    ],
                ],
            );
        } finally {
            await rm(repoPath, {
                recursive: true,
                force: true,
            });
        }
    });
});
