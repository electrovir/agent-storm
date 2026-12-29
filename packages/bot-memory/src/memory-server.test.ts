import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {
    getDefaultEnvironment,
    StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {memoryConnectionEnvName} from './memory-mcp-proxy.js';
import {startBotMemory} from './memory-server.js';
import {createMockMemoryStorage} from './memory-storage.mock.js';
import {memoryInstructions} from './memory-tools.js';

/**
 * Runs `test` with `os.tmpdir()` pointing at a fresh folder, so the test's connection files never
 * touch those of bots running on this machine.
 */
async function withTempDir(test: (tempDirPath: string) => Promise<void>) {
    /** `os.tmpdir()` reads `TMPDIR` on macOS and Linux, and `TEMP` then `TMP` on Windows. */
    const tempDirEnvNames = [
        'TMPDIR',
        'TEMP',
        'TMP',
    ] as const;
    const originalEnv = tempDirEnvNames.map((name) => {
        return [
            name,
            process.env[name],
        ] as const;
    });
    const tempDirPath = await mkdtemp(join(tmpdir(), 'bot-memory-server-test-'));
    tempDirEnvNames.forEach((name) => {
        process.env[name] = tempDirPath;
    });
    try {
        await test(tempDirPath);
    } finally {
        originalEnv.forEach(
            ([
                name,
                value,
            ]) => {
                /** Assigning `undefined` would store the string `"undefined"`. */
                if (value == undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            },
        );
        await rm(tempDirPath, {
            recursive: true,
            force: true,
        });
    }
}

/** Starts the proxy as a model's CLI would, keeping coverage collection for the child process. */
async function connectClient({
    args,
    env,
}: Readonly<{
    args: ReadonlyArray<string>;
    env: Readonly<Record<string, string>>;
}>) {
    const client = new Client({
        name: 'bot-memory-test',
        version: '0.0.0',
    });
    await client.connect(
        new StdioClientTransport({
            command: process.execPath,
            args: [
                ...args,
            ],
            env: {
                ...getDefaultEnvironment(),
                ...(process.env.NODE_V8_COVERAGE
                    ? {
                          NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
                      }
                    : {}),
                ...env,
            },
        }),
    );
    return client;
}

function readText(result: Awaited<ReturnType<Client['callTool']>>) {
    const content = assertWrap.isDefined((result.content as {text: string}[] | undefined)?.[0]);
    return content.text;
}

describe(startBotMemory.name, () => {
    it('serves the memory tools to a model through the proxy until closed', async () => {
        await withTempDir(async () => {
            const emptySearches: string[] = [];
            const memory = await startBotMemory({
                storage: createMockMemoryStorage().storage,
                botName: 'test-bot',
                onEmptySearch(query) {
                    emptySearches.push(query);
                },
            });
            const client = await connectClient(memory.mcpServer);
            try {
                assert.strictEquals(client.getInstructions(), memoryInstructions);
                assert.deepEquals(
                    (await client.listTools()).tools.map((tool) => tool.name),
                    [
                        'search_memories',
                        'save_memory',
                        'delete_memory',
                    ],
                );
                await client.callTool({
                    name: 'save_memory',
                    arguments: {
                        title: 'Flaky test',
                        body: '`render.test.ts` fails when run alone.',
                    },
                });
                assert.isTrue(
                    readText(
                        await client.callTool({
                            name: 'search_memories',
                            arguments: {
                                query: 'flaky',
                            },
                        }),
                    ).includes('render.test.ts'),
                );
                await client.callTool({
                    name: 'search_memories',
                    arguments: {
                        query: 'unrelated',
                    },
                });
                assert.deepEquals(emptySearches, [
                    'unrelated',
                ]);
                const laterClient = await connectClient(memory.mcpServer);
                try {
                    assert.strictEquals(
                        laterClient.getInstructions(),
                        `${memoryInstructions}\n\nEvery memory you have, by id and title:\n- flaky-test: Flaky test`,
                    );
                } finally {
                    await laterClient.close();
                }

                await memory.close();
                const afterClose = await client.callTool({
                    name: 'search_memories',
                    arguments: {
                        query: 'flaky',
                    },
                });
                assert.isTrue(afterClose.isError);
                assert.isTrue(readText(afterClose).startsWith('Memory is only available'));
            } finally {
                await client.close();
            }
        });
    });
    it('reports being used only once the model calls a memory tool', async () => {
        await withTempDir(async () => {
            const memory = await startBotMemory({
                storage: createMockMemoryStorage().storage,
                botName: 'test-bot',
            });
            const client = await connectClient(memory.mcpServer);
            try {
                await client.listTools();
                assert.isFalse(memory.wasUsed());
                await client.callTool({
                    name: 'search_memories',
                    arguments: {
                        query: 'anything',
                    },
                });
                assert.isTrue(memory.wasUsed());
            } finally {
                await client.close();
                await memory.close();
            }
        });
    });
    it('rejects calls without the token or with a malformed body', async () => {
        await withTempDir(async () => {
            const memory = await startBotMemory({
                storage: createMockMemoryStorage().storage,
                botName: 'test-bot',
            });
            try {
                const connection = JSON.parse(
                    await readFile(memory.mcpServer.env[memoryConnectionEnvName], 'utf8'),
                ) as {url: string; token: string};
                const unauthorized = await fetch(connection.url, {
                    method: 'POST',
                    body: '{}',
                });
                const malformed = await fetch(connection.url, {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${connection.token}`,
                    },
                    body: 'not json',
                });
                assert.deepEquals(
                    [
                        unauthorized.status,
                        malformed.status,
                    ],
                    [
                        401,
                        400,
                    ],
                );
            } finally {
                await memory.close();
            }
        });
    });
    it('fails to start when it cannot write its connection file', async () => {
        await withTempDir(async (tempDirPath) => {
            await writeFile(join(tempDirPath, 'agent-storm-bot-memory'), '');
            await assert.throws(
                startBotMemory({
                    storage: createMockMemoryStorage().storage,
                    botName: 'test-bot',
                }),
            );
        });
    });
});

describe('memory MCP proxy', () => {
    it('answers with an error when it cannot reach the bot', async () => {
        await withTempDir(async (tempDirPath) => {
            const memory = await startBotMemory({
                storage: createMockMemoryStorage().storage,
                botName: 'test-bot',
            });
            const wrongTokenPath = join(tempDirPath, 'wrong-token.json');
            await writeFile(
                wrongTokenPath,
                JSON.stringify({
                    ...(JSON.parse(
                        await readFile(memory.mcpServer.env[memoryConnectionEnvName], 'utf8'),
                    ) as object),
                    token: 'wrong',
                }),
            );
            const clients = await Promise.all(
                [
                    {},
                    {
                        [memoryConnectionEnvName]: wrongTokenPath,
                    },
                ].map(async (env) => {
                    return await connectClient({
                        args: memory.mcpServer.args,
                        env,
                    });
                }),
            );
            try {
                assert.deepEquals(
                    await Promise.all(
                        clients.map(async (client) => {
                            return readText(
                                await client.callTool({
                                    name: 'search_memories',
                                }),
                            ).replace(/^.*: /, '');
                        }),
                    ),
                    [
                        `${memoryConnectionEnvName} is not set.`,
                        'The bot answered with status 401.',
                    ],
                );
            } finally {
                await Promise.all(clients.map(async (client) => await client.close()));
                await memory.close();
            }
        });
    });
});
