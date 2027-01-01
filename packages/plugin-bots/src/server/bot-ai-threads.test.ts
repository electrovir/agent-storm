import {ThreadOrigin} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    findAiThreadStartedAt,
    findLaneThread,
    listBotAiThreadIds,
    pruneAiThreads,
    resolveThreadLocation,
    splitRunEnv,
} from './bot-ai-threads.js';

describe(resolveThreadLocation.name, () => {
    const defaults = {
        repoPath: '/bots',
        origin: ThreadOrigin.User,
        findFolderRepoPath(folder: string) {
            return folder === '/target' || folder === '/target/feature' ? '/target' : undefined;
        },
        assertTrusted(folder: string) {
            if (folder !== '/target') {
                throw new Error('Untrusted folder.');
            }
            return Promise.resolve();
        },
    };

    it('uses a listed folder as the sidebar and worktree base', async () => {
        assert.deepEquals(
            await resolveThreadLocation({
                ...defaults,
                workingDirectory: '/target',
            }),
            {
                cwd: '/target',
                workingDirectory: undefined,
            },
        );
    });

    it('checks the selected checkout even when its repo is listed', async () => {
        await assert.throws(
            resolveThreadLocation({
                ...defaults,
                workingDirectory: '/target/feature',
            }),
            {
                matchMessage: 'Untrusted folder.',
            },
        );
    });

    it('keeps defaults, scratch directories and internal lanes under the bot repo', async () => {
        await Promise.all(
            [
                {
                    workingDirectory: undefined,
                },
                {
                    workingDirectory: '/target/scratch',
                },
                {
                    workingDirectory: '/target',
                    origin: ThreadOrigin.Bot,
                },
            ].map(async (params) => {
                assert.deepEquals(
                    await resolveThreadLocation({
                        ...defaults,
                        ...params,
                    }),
                    {
                        cwd: defaults.repoPath,
                        workingDirectory: params.workingDirectory,
                    },
                );
            }),
        );
    });
});

function createThread({
    threadId,
    startedAt,
    lane,
}: Readonly<{
    threadId: string;
    startedAt: number;
    lane?: string;
}>) {
    return {
        botId: 'bot-a',
        threadId,
        startedAt,
        launchKey: 'launch',
        lane,
    };
}

const threads = [
    createThread({
        threadId: 'default-old',
        startedAt: 1,
    }),
    createThread({
        threadId: 'lane-old',
        startedAt: 2,
        lane: 'build',
    }),
    createThread({
        threadId: 'default-new',
        startedAt: 3,
    }),
];

describe(findAiThreadStartedAt.name, () => {
    it('uses the last recorded start time from the current history', () => {
        const threadId = 'default-new';
        const newHistory = [
            ...threads,
            createThread({
                threadId,
                startedAt: 0,
            }),
        ];
        assert.deepEquals(
            [
                findAiThreadStartedAt({
                    threads,
                    threadId,
                }),
                findAiThreadStartedAt({
                    threads: newHistory,
                    threadId,
                }),
                findAiThreadStartedAt({
                    threads: newHistory,
                    threadId: 'missing',
                }),
                findAiThreadStartedAt({
                    threads,
                    threadId,
                }),
            ],
            [
                3,
                0,
                undefined,
                3,
            ],
        );
    });
});

describe(listBotAiThreadIds.name, () => {
    it('lists each thread by its latest message for that bot', () => {
        const snapshot = [
            ...threads,
            {
                ...createThread({
                    threadId: 'other-thread',
                    startedAt: 4,
                }),
                botId: 'bot-b',
            },
            createThread({
                threadId: 'default-old',
                startedAt: 5,
            }),
        ];
        assert.deepEquals(
            [
                'bot-a',
                'bot-b',
                'missing',
            ].map((botId) => {
                return listBotAiThreadIds({
                    threads: snapshot,
                    botId,
                });
            }),
            [
                [
                    'default-old',
                    'default-new',
                    'lane-old',
                ],
                ['other-thread'],
                [],
            ],
        );
    });

    it('reads a replacement snapshot and returns independent arrays', () => {
        listBotAiThreadIds({
            threads,
            botId: 'bot-a',
        }).pop();
        assert.deepEquals(
            [
                listBotAiThreadIds({
                    threads,
                    botId: 'bot-a',
                }),
                listBotAiThreadIds({
                    threads: threads.slice(1),
                    botId: 'bot-a',
                }),
            ],
            [
                [
                    'default-new',
                    'lane-old',
                    'default-old',
                ],
                [
                    'default-new',
                    'lane-old',
                ],
            ],
        );
    });
});

describe(findLaneThread.name, () => {
    it('keeps each lane of one bot on its own thread', () => {
        assert.deepEquals(
            [
                undefined,
                null,
                'build',
                'other',
            ].map((lane) => {
                return findLaneThread({
                    threads,
                    botId: 'bot-a',
                    lane,
                })?.threadId;
            }),
            [
                'default-new',
                'default-new',
                'lane-old',
                undefined,
            ],
        );
    });
});

describe(pruneAiThreads.name, () => {
    it('keeps the latest message of every lane once all of them are old', () => {
        assert.deepEquals(
            pruneAiThreads({
                threads,
                oldestMessageAt: 10,
            }).map((thread) => thread.threadId),
            [
                'lane-old',
                'default-new',
            ],
        );
    });

    it('keeps recent messages and the last saved message of each bot lane in order', () => {
        assert.deepEquals(
            pruneAiThreads({
                threads: [
                    ...threads,
                    createThread({
                        threadId: 'recent',
                        startedAt: 6,
                    }),
                    {
                        ...createThread({
                            threadId: 'other-bot',
                            startedAt: 4,
                        }),
                        botId: 'bot-b',
                        lane: null,
                    },
                    createThread({
                        threadId: 'at-cutoff',
                        startedAt: 5,
                    }),
                    createThread({
                        threadId: 'empty-lane',
                        startedAt: 4,
                        lane: '',
                    }),
                ],
                oldestMessageAt: 5,
            }).map((thread) => thread.threadId),
            [
                'lane-old',
                'recent',
                'other-bot',
                'empty-lane',
            ],
        );
    });
});

describe(splitRunEnv.name, () => {
    it("keeps every variable out of the tools Build saves with the run's thread", () => {
        const tools = {
            allowedTools: [
                'Read',
            ],
            disallowedTools: [],
            additionalDirectories: [],
        };
        assert.deepEquals(
            splitRunEnv({
                env: {
                    BOT_RUN: '1',
                },
                tools: {
                    ...tools,
                    mcpServers: {
                        github: {
                            command: 'node',
                            args: [
                                'server.js',
                            ],
                            env: {
                                GITHUB_TOKEN: 'secret',
                            },
                        },
                    },
                },
            }),
            {
                threadEnv: {
                    env: {
                        BOT_RUN: '1',
                    },
                    mcpServerEnvs: {
                        github: {
                            GITHUB_TOKEN: 'secret',
                        },
                    },
                },
                tools: {
                    ...tools,
                    mcpServers: {
                        github: {
                            command: 'node',
                            args: [
                                'server.js',
                            ],
                        },
                    },
                },
            },
        );
    });
    it('gives no MCP server variables to a run from a bot CLI too old to send tools', () => {
        assert.deepEquals(
            splitRunEnv({
                env: {},
                tools: undefined,
            }),
            {
                threadEnv: {
                    env: {},
                    mcpServerEnvs: {},
                },
                tools: undefined,
            },
        );
    });
});
