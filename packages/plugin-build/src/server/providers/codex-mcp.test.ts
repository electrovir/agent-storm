import {assert, check} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {createServer} from 'node:http';
import {McpServerState} from '../../build-api.js';
import {agentToolServerName, agentToolTimeout} from '../agent-tool-server.js';
import {createCodexMcpConfig, createCodexMcpControl} from './codex-mcp.js';

/** A Codex connection answering its requests with `answers` in order, recording each one's method. */
function createFakeRpc(answers: ReadonlyArray<unknown>) {
    const requests: string[] = [];
    return {
        requests,
        rpc: {
            request(method: string) {
                requests.push(method);
                return Promise.resolve(answers[requests.length - 1]);
            },
        },
    };
}

describe(createCodexMcpConfig.name, () => {
    it("lets a thread's own server replace a hub server, and Agent Storm's tools replace both", () => {
        const agentTools = {
            url: 'http://127.0.0.1:1/mcp',
            token: 'token-1',
            readMcpHubUrls() {
                return {
                    docs: 'http://127.0.0.1:1/mcp-hub/docs',
                    shared: 'http://127.0.0.1:1/mcp-hub/shared',
                };
            },
        };
        const authHeaders = {
            Authorization: 'Bearer token-1',
        };
        assert.deepEquals(
            createCodexMcpConfig({
                agentTools,
                mcpServers: {
                    shared: {
                        command: 'shared-server',
                    },
                    [agentToolServerName]: {
                        command: 'other-server',
                    },
                },
            }),
            {
                'mcp_servers.docs': {
                    url: 'http://127.0.0.1:1/mcp-hub/docs',
                    http_headers: authHeaders,
                },
                'mcp_servers.shared': {
                    command: 'shared-server',
                },
                [`mcp_servers.${agentToolServerName}`]: {
                    url: 'http://127.0.0.1:1/mcp',
                    http_headers: authHeaders,
                    tool_timeout_sec: convertDuration(agentToolTimeout, {
                        seconds: true,
                    }).seconds,
                },
            },
        );
    });
});

describe(createCodexMcpControl.name, () => {
    it("lists every page of servers but Agent Storm's own", async () => {
        const {rpc} = createFakeRpc([
            {
                data: [
                    {
                        name: agentToolServerName,
                        runtimeStatus: 'connected',
                    },
                    {
                        name: 'docs',
                        authStatus: 'notLoggedIn',
                        runtimeStatus: 'authenticationRequired',
                    },
                ],
                nextCursor: 'page-2',
            },
            {
                data: [
                    {
                        name: 'search',
                        runtimeStatus: 'somethingNew',
                        toolsError: 'It crashed.',
                    },
                    {
                        name: 'files',
                        runtimeStatus: 'connected',
                        tools: {
                            read: {},
                            write: {},
                        },
                    },
                ],
            },
        ]);
        const serverDefaults = {
            error: '',
            scope: 'Codex',
            toolCount: 0,
            isSignInSupported: false,
            isRemovable: false,
        };
        assert.deepEquals(
            await createCodexMcpControl({
                rpc,
                threadId: 'thread-1',
            }).listServers(),
            [
                {
                    ...serverDefaults,
                    name: 'docs',
                    state: McpServerState.NeedsAuth,
                    isSignInSupported: true,
                },
                {
                    ...serverDefaults,
                    name: 'search',
                    state: McpServerState.Failed,
                    error: 'It crashed.',
                },
                {
                    ...serverDefaults,
                    name: 'files',
                    state: McpServerState.Connected,
                    toolCount: 2,
                },
            ],
        );
    });

    it('reconnects after turning a server off', async () => {
        const {rpc, requests} = createFakeRpc([]);
        await createCodexMcpControl({
            rpc,
            threadId: 'thread-1',
        }).setServerEnabled({
            serverName: 'docs',
            isEnabled: false,
        });
        assert.deepEquals(requests, [
            'config/value/write',
            'config/mcpServer/reload',
        ]);
    });

    it('hands Codex only the callback its sign-in page was told to redirect to', async () => {
        const callbacks: string[] = [];
        const callbackServer = createServer((request, response) => {
            callbacks.push(request.url || '');
            response.end();
        });
        await new Promise<void>((resolve) => {
            callbackServer.listen(0, '127.0.0.1', resolve);
        });
        try {
            const address = callbackServer.address();
            if (!address || check.isString(address)) {
                throw new Error('The callback server did not get a port.');
            }
            const redirectUri = `http://127.0.0.1:${address.port}/callback`;
            const {rpc} = createFakeRpc([
                {
                    authorizationUrl: `https://auth.example.com/authorize?${new URLSearchParams({
                        redirect_uri: redirectUri,
                        state: 'state-1',
                    }).toString()}`,
                },
            ]);
            const control = createCodexMcpControl({
                rpc,
                threadId: 'thread-1',
            });
            await assert.throws(
                control.submitSignInCallbackUrl({
                    serverName: 'docs',
                    callbackUrl: `${redirectUri}?code=code-1&state=state-1`,
                }),
                {
                    matchMessage: 'Paste the localhost address',
                },
            );
            await control.signIn('docs');
            const rejectedUrls = [
                `http://127.0.0.1:${address.port}/other?code=code-1&state=state-1`,
                `${redirectUri}?code=code-1&state=state-2`,
                `${redirectUri}?code=code-1`,
            ];
            await Promise.all(
                rejectedUrls.map(async (callbackUrl) => {
                    await assert.throws(
                        control.submitSignInCallbackUrl({
                            serverName: 'docs',
                            callbackUrl,
                        }),
                        {
                            matchMessage: 'Paste the localhost address',
                        },
                    );
                }),
            );
            await control.submitSignInCallbackUrl({
                serverName: 'docs',
                callbackUrl: `${redirectUri}?code=code-1&state=state-1`,
            });
            assert.deepEquals(callbacks, [
                '/callback?code=code-1&state=state-1',
            ]);
        } finally {
            callbackServer.close();
        }
    });
});
