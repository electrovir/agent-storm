import {assertWrap} from '@augment-vir/assert';
import {type MaybePromise, type PartialWithUndefined} from '@augment-vir/common';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {chmod, mkdir, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, extname, join} from 'node:path';
import {text} from 'node:stream/consumers';
import {assertValidShape, defineShape, unknownShape} from 'object-shape-tester';
import {openBotMemory} from './bot-memory.js';
import {memoryConnectionEnvName, type memoryConnectionShape} from './memory-mcp-proxy.js';
import {type MemoryStorage} from './memory-storage.js';
import {callMemoryTool, createMemoryInstructions} from './memory-tools.js';

const toolCallShape = defineShape({
    name: '',
    input: unknownShape(),
});

/**
 * The same path for every run of a bot, so a model session that outlives one run still reaches the
 * next. Agent Storm also starts a bot's thread over whenever its MCP servers change.
 */
function getConnectionPath(botName: string) {
    return join(
        tmpdir(),
        'agent-storm-bot-memory',
        `${createHash('sha256')
            .update(
                JSON.stringify([
                    process.cwd(),
                    botName,
                ]),
            )
            .digest('hex')
            .slice(0, 32)}.json`,
    );
}

/**
 * Opens a bot's memory and serves its tools to the bot's AI runs: on a localhost port only this
 * bot's token can call, through an MCP server the model's CLI starts from `mcpServer`. A `GET`
 * answers with the model's instructions. Call `close` when the bot's run ends, which also saves the
 * memory's index.
 *
 * @category Main
 */
export async function startBotMemory({
    storage,
    botName,
    onEmptySearch,
    isCleanupRun,
}: Readonly<
    {
        storage: MemoryStorage;
        botName: string;
    } & PartialWithUndefined<{
        /** Called with the query of each search that finds nothing. */
        onEmptySearch: (query: string) => MaybePromise<void>;
        /** Serves a run that reviews every memory, whose searches don't count as uses. */
        isCleanupRun: boolean;
    }>
>) {
    const memory = await openBotMemory({
        storage,
        onEmptySearch,
        isCleanupRun,
    });
    const token = randomBytes(32).toString('hex');
    const authorization = Buffer.from(`Bearer ${token}`);
    const usage = {
        wasToolCalled: false,
    };
    const httpServer = createServer(async (request, response) => {
        const requestAuthorization = Buffer.from(request.headers.authorization || '');
        if (
            requestAuthorization.length !== authorization.length ||
            !timingSafeEqual(requestAuthorization, authorization)
        ) {
            response.writeHead(401).end();
        } else if (request.method === 'GET') {
            response
                .writeHead(200, {
                    'content-type': 'text/plain; charset=utf-8',
                })
                .end(createMemoryInstructions(memory));
        } else {
            try {
                const toolCall: unknown = JSON.parse(await text(request));
                assertValidShape(toolCall, toolCallShape);
                usage.wasToolCalled = true;
                response
                    .writeHead(200, {
                        'content-type': 'application/json',
                    })
                    .end(
                        JSON.stringify(
                            await callMemoryTool({
                                ...toolCall,
                                memory,
                            }),
                        ),
                    );
            } catch {
                response.writeHead(400).end();
            }
        }
    });
    const connectionPath = getConnectionPath(botName);
    try {
        await new Promise<void>((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(0, '127.0.0.1', resolve);
        });
        await mkdir(dirname(connectionPath), {
            recursive: true,
        });
        /** Fails on a folder another user made, which could otherwise read the token. */
        await chmod(dirname(connectionPath), 0o700);
        await writeFile(
            connectionPath,
            JSON.stringify({
                url: `http://127.0.0.1:${assertWrap.isDefined(assertWrap.isNotString(httpServer.address())).port}`,
                token,
            } satisfies typeof memoryConnectionShape.runtimeType),
            {
                mode: 0o600,
            },
        );
    } catch (error) {
        httpServer.close();
        await memory.close();
        throw error;
    }

    return {
        /** Add this to an AI run's `mcpServers` under `memoryMcpServerName`. */
        mcpServer: {
            command: process.execPath,
            args: [
                join(
                    import.meta.dirname,
                    `memory-mcp-proxy.script${extname(import.meta.filename)}`,
                ),
            ],
            env: {
                [memoryConnectionEnvName]: connectionPath,
            },
        },
        /** Whether the model has called any memory tool since this started. */
        wasUsed() {
            return usage.wasToolCalled;
        },
        /** Stops serving the tools, deletes the connection file, and saves the memory's index. */
        async close() {
            httpServer.closeAllConnections();
            await new Promise((resolve) => httpServer.close(resolve));
            await rm(connectionPath, {
                force: true,
            });
            await memory.close();
        },
    };
}
