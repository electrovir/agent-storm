import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findLaneThread, pruneAiThreads, splitRunEnv} from './bot-ai-threads.js';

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
