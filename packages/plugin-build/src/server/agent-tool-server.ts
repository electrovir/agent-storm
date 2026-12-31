// cspell:word streamable
import {check} from '@augment-vir/assert';
import {arrayToObject, extractErrorMessage, log} from '@augment-vir/common';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema, ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {type AnyDuration} from 'date-vir';
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import {join} from 'node:path';
import {checkValidShape, defineShape} from 'object-shape-tester';
import {isFolderMcpTargetKey, type ChatThreadId} from '../build-api.js';
import {type AgentTool, type AgentToolContext} from './agent-tools.js';
import {type McpHub} from './mcp-hub.js';

/** The MCP server name both providers list Agent Storm's tools under. */
export const agentToolServerName = 'agent-storm';

/**
 * Long enough for a tool that asks the user to approve something to wait until they come back to
 * it. A timeout cancels the call, which declines the request.
 */
export const agentToolTimeout = {
    days: 7,
} as const satisfies AnyDuration;

/** How one thread's provider session reaches the tool server as that thread. */
export type AgentToolConnection = Readonly<{
    url: string;
    /** Identifies the calling thread. Sent as a bearer token. */
    token: string;
    mcpHub: McpHub;
    /**
     * Each of the hub's servers by the URL on this server that reaches it with the hub's login,
     * which takes the same token. Read again for servers added or removed since.
     */
    readMcpHubUrls(): Record<string, string>;
}>;

/**
 * What lets a provider process started before a restart keep reaching the tools: the port it was
 * given and the secret its token was signed with.
 */
const savedServerShape = defineShape({
    port: 0,
    secret: '',
});

async function readSavedServer(path: string) {
    try {
        const saved: unknown = JSON.parse(await readFile(path, 'utf-8'));
        return checkValidShape(saved, savedServerShape) ? saved : undefined;
    } catch {
        return undefined;
    }
}

async function listen(httpServer: Server, port: number) {
    await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', () => {
            httpServer.off('error', reject);
            resolve();
        });
    });
}

/**
 * Serves `tools` over MCP's streamable HTTP transport on localhost, on the same port as the last
 * run when it is still free. Each request's bearer token picks the thread the tools act as, and
 * stays valid across restarts.
 */
export async function startAgentToolServer({
    tools,
    context,
    instructions,
    dataDir,
    mcpHub,
}: Readonly<{
    tools: ReadonlyArray<AgentTool>;
    context: AgentToolContext;
    mcpHub: McpHub;
    /** What both providers show their agent about the tools as a whole. */
    instructions: string;
    /** Where the port and token secret are kept between runs. */
    dataDir: string;
}>) {
    const savedServerPath = join(dataDir, 'agent-tool-server.json');
    const savedServer = await readSavedServer(savedServerPath);
    const secret = savedServer?.secret || randomBytes(32).toString('hex');
    const toolList = {
        tools: tools.map((tool) => {
            return {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                /** Codex asks the user before any tool without this hint. */
                annotations: {
                    readOnlyHint: tool.isReadOnly || !!tool.asksForApproval,
                },
            };
        }),
    };

    function signThreadId(threadId: string) {
        return createHmac('sha256', secret).update(threadId).digest('hex');
    }

    /** The thread a `<thread id>.<signature>` token names, when its signature is valid. */
    function readTokenThreadId(token: string) {
        const separatorIndex = token.lastIndexOf('.');
        const threadId = token.slice(0, separatorIndex);
        const signature = Buffer.from(token.slice(separatorIndex + 1));
        const expected = Buffer.from(signThreadId(threadId));
        return separatorIndex > 0 &&
            signature.length === expected.length &&
            timingSafeEqual(signature, expected)
            ? (threadId satisfies string as ChatThreadId)
            : undefined;
    }

    function createMcpServer(callerId: ChatThreadId) {
        const mcpServer = new McpServer(
            {
                name: agentToolServerName,
                version: '0.0.0',
            },
            {
                capabilities: {
                    tools: {},
                },
                instructions,
            },
        );
        /** The low-level handlers take JSON Schema, where `registerTool` takes zod schemas. */
        mcpServer.server.setRequestHandler(ListToolsRequestSchema, () => {
            return toolList;
        });
        mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request, {signal}) => {
            const tool = tools.find((entry) => entry.name === request.params.name);
            try {
                if (!tool) {
                    throw new Error(`Agent Storm has no tool named ${request.params.name}.`);
                }
                const {ownerUserId} = await context.findThread(callerId);
                const input = request.params.arguments || {};
                /**
                 * As the caller's account, so the tool sees and starts only that account's threads,
                 * and every thread it names must be one that account can see.
                 */
                const result = await context.runAsOwner(ownerUserId || undefined, async () => {
                    if (check.isString(input.threadId)) {
                        await context.assertThreadVisible(input.threadId);
                    }
                    return await tool.run({
                        callerId,
                        input,
                        context,
                        signal,
                    });
                });
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(result, undefined, 4),
                        },
                    ],
                };
            } catch (error) {
                return {
                    isError: true,
                    content: [
                        {
                            type: 'text',
                            text: extractErrorMessage(error),
                        },
                    ],
                };
            }
        });
        return mcpServer;
    }

    const httpServer = createServer(async (request, response) => {
        const token = request.headers.authorization?.replace(/^Bearer /, '');
        const callerId = token ? readTokenThreadId(token) : undefined;
        const hubServerName = /^\/mcp-hub\/([^/?]+)/.exec(request.url || '')?.[1];
        if (hubServerName != undefined) {
            /**
             * A provider listing its MCP servers without a thread reaches the hub with its folder's
             * token, which has no thread to check.
             */
            if (
                !callerId ||
                (!isFolderMcpTargetKey(callerId) && !(await context.isThreadActive(callerId)))
            ) {
                response.writeHead(401).end();
                return;
            }
            try {
                await mcpHub.proxy({
                    serverName: decodeURIComponent(hubServerName),
                    request,
                    response,
                });
            } catch (error) {
                log.warning(`An MCP hub request failed: ${extractErrorMessage(error)}`);
                if (!response.headersSent) {
                    response.writeHead(400).end();
                }
            }
            return;
        }
        /**
         * An archived or deleted thread's token stops working. Claude's MCP client sends several
         * requests a second even while its thread is idle, so this check must stay cheap.
         */
        const isCallerActive = !!callerId && (await context.isThreadActive(callerId));
        if (!callerId || !isCallerActive) {
            response.writeHead(401).end();
            return;
        }
        const mcpServer = createMcpServer(callerId);
        /** Stateless: each request gets its own server, bound to the caller's thread. */
        const transport = new StreamableHTTPServerTransport({
            enableJsonResponse: true,
        });
        response.on('close', async () => {
            await transport.close();
            await mcpServer.close();
        });
        try {
            await mcpServer.connect(transport);
            await transport.handleRequest(request, response);
        } catch (error) {
            log.warning(`An Agent Storm tool request failed: ${extractErrorMessage(error)}`);
            if (!response.headersSent) {
                response.writeHead(500).end();
            }
        }
    });

    try {
        await listen(httpServer, savedServer?.port || 0);
    } catch {
        /** Something else took the port, so sessions from the last run lose the tools. */
        await listen(httpServer, 0);
    }
    const address = httpServer.address();
    if (!address || check.isString(address)) {
        throw new Error('The Agent Storm tool server did not get a port.');
    }
    await writeFile(
        savedServerPath,
        JSON.stringify({
            port: address.port,
            secret,
        }),
        {
            mode: 0o600,
        },
    );
    const origin = `http://127.0.0.1:${address.port}`;

    return {
        /** The connection a session of the thread uses, the same one each time. */
        connect(threadId: string) {
            return {
                url: `${origin}/mcp`,
                token: `${threadId}.${signThreadId(threadId)}`,
                mcpHub,
                readMcpHubUrls() {
                    return arrayToObject(mcpHub.listServerNames(), (name) => {
                        return {
                            key: name,
                            value: `${origin}/mcp-hub/${encodeURIComponent(name)}`,
                        };
                    });
                },
            };
        },
        async stop() {
            httpServer.closeAllConnections();
            await new Promise<void>((resolve) => {
                httpServer.close(() => resolve());
            });
        },
    };
}
