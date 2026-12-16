import {extractErrorMessage} from '@augment-vir/common';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    CallToolResultSchema,
    ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {readFile} from 'node:fs/promises';
import {assertValidShape, defineShape} from 'object-shape-tester';
import {memoryInstructions, memoryMcpServerName, memoryTools} from './memory-tools.js';

/**
 * The environment variable that gives the proxy the path of its bot's connection file.
 *
 * @category Internal
 */
export const memoryConnectionEnvName = 'AGENT_STORM_BOT_MEMORY_CONNECTION';

/**
 * What a bot's connection file holds while the bot runs: where it serves memory tool calls and the
 * bearer token they need.
 *
 * @category Internal
 */
export const memoryConnectionShape = defineShape({
    url: '',
    token: '',
});

/**
 * Sends one request to the running bot. Re-reads the connection file on every call, since the
 * model's process, and so this proxy, can outlive the bot run that started it and see the next run
 * serve from a new port.
 */
async function requestBotMemory(body?: string | undefined) {
    const connectionPath = process.env[memoryConnectionEnvName];
    if (!connectionPath) {
        throw new Error(`${memoryConnectionEnvName} is not set.`);
    }
    const connection: unknown = JSON.parse(await readFile(connectionPath, 'utf8'));
    assertValidShape(connection, memoryConnectionShape);
    const response = await fetch(connection.url, {
        method: body == undefined ? 'GET' : 'POST',
        headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
        },
        body: body || null,
    });
    if (!response.ok) {
        throw new Error(`The bot answered with status ${response.status}.`);
    }
    return response;
}

/**
 * The bot's instructions, listing what its memory holds. They're read once, when the model's CLI
 * starts this proxy, so a model session that outlives a run keeps its first run's list.
 */
async function readInstructions() {
    try {
        return await (await requestBotMemory()).text();
    } catch {
        return memoryInstructions;
    }
}

async function callBotMemory({name, input}: Readonly<{name: string; input: unknown}>) {
    try {
        const response = await requestBotMemory(
            JSON.stringify({
                name,
                input,
            }),
        );
        return CallToolResultSchema.parse(await response.json());
    } catch (error) {
        return {
            isError: true,
            content: [
                {
                    type: 'text' as const,
                    text: `Memory is only available while the bot runs, and this call couldn't reach it: ${extractErrorMessage(error)}`,
                },
            ],
        };
    }
}

/**
 * Serves the memory tools over stdio, forwarding each call to the running bot that owns the memory.
 * The model's CLI starts this as an MCP server.
 *
 * @category Internal
 */
export async function runMemoryMcpProxy() {
    const mcpServer = new McpServer(
        {
            name: memoryMcpServerName,
            version: '0.0.0',
        },
        {
            capabilities: {
                tools: {},
            },
            instructions: await readInstructions(),
        },
    );
    /** The low-level handlers take JSON Schema, where `registerTool` takes zod schemas. */
    mcpServer.server.setRequestHandler(ListToolsRequestSchema, () => {
        return {
            tools: memoryTools.map((tool) => {
                return {
                    name: tool.name,
                    description: tool.description,
                    inputSchema: tool.inputSchema,
                    /**
                     * Codex asks the user before any tool without this hint, and nobody is there to
                     * answer during a bot's run.
                     */
                    annotations: {
                        readOnlyHint: true,
                    },
                };
            }),
        };
    });
    mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
        return await callBotMemory({
            name: request.params.name,
            input: request.params.arguments || {},
        });
    });
    await mcpServer.connect(new StdioServerTransport());
}
