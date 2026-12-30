import {assert, check} from '@augment-vir/assert';
import {createArray, log, LogColorKey} from '@augment-vir/common';
import {assertWrapTestContext, describe, it, TestEnv} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer, IncomingMessage, ServerResponse, type Server} from 'node:http';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {McpServerState, type McpServer} from '../build-api.js';
import {startMcpHub, type McpHub} from './mcp-hub.js';

const signedInServer = {
    serverUrl: 'https://example.invalid/mcp',
    authorizationEndpoint: 'https://example.invalid/authorize',
    tokenEndpoint: 'https://example.invalid/token',
    clientId: 'fixture',
    redirectUri: 'http://localhost:1/callback',
    scope: '',
    login: {
        accessToken: 'fixture-access',
    },
};

const testServers = {
    test: signedInServer,
    other: {
        ...signedInServer,
        serverUrl: 'https://other.example.invalid/mcp',
    },
};

async function listenOnFreePort(server: Server) {
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || check.isString(address)) {
        throw new Error('The test server did not get a port.');
    }
    return `http://127.0.0.1:${address.port}`;
}

/**
 * Starts an MCP server that accepts only `validAccessToken`, beside a token endpoint that refreshes
 * to it, then a hub signed in to it with `accessToken`, and a server proxying to the hub.
 */
async function withHub(
    {
        accessToken,
        validAccessToken,
    }: Readonly<{
        accessToken: string | undefined;
        validAccessToken: string;
    }>,
    callback: (
        params: Readonly<{
            hub: McpHub;
            proxyUrl: string;
            serverUrl: string;
            dataDir: string;
            requests: ReadonlyArray<string>;
        }>,
    ) => Promise<void>,
) {
    const requests: string[] = [];
    const upstream = createServer(async (request, response) => {
        const body = Buffer.concat(await request.toArray()).toString();
        requests.push(`${request.url} ${request.headers.authorization || ''} ${body}`);
        if (request.url === '/token') {
            response.writeHead(200, {
                'content-type': 'application/json',
            });
            response.end(
                JSON.stringify({
                    access_token: validAccessToken,
                    expires_in: 3600,
                }),
            );
        } else if (request.headers.authorization === `Bearer ${validAccessToken}`) {
            response.writeHead(200, {
                'content-type': 'text/event-stream',
                'mcp-session-id': 'session-1',
            });
            response.end('data: {}\n\n');
        } else {
            response.writeHead(401, {
                'www-authenticate': 'Bearer',
            });
            response.end();
        }
    });
    const upstreamUrl = await listenOnFreePort(upstream);
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hub-test-'));
    await writeFile(
        join(dataDir, 'mcp-hub.json'),
        JSON.stringify({
            test: {
                serverUrl: `${upstreamUrl}/mcp`,
                authorizationEndpoint: `${upstreamUrl}/authorize`,
                tokenEndpoint: `${upstreamUrl}/token`,
                clientId: 'client-1',
                redirectUri: 'http://localhost:1/callback',
                scope: '',
                ...(accessToken
                    ? {
                          login: {
                              accessToken,
                              refreshToken: 'refresh-1',
                          },
                      }
                    : {}),
            },
        }),
    );
    const hub = await startMcpHub({
        dataDir,
    });
    const proxy = createServer(async (request, response) => {
        await hub.proxy({
            serverName: 'test',
            request,
            response,
        });
    });
    const proxyUrl = await listenOnFreePort(proxy);
    try {
        await callback({
            hub,
            proxyUrl,
            serverUrl: `${upstreamUrl}/mcp`,
            dataDir,
            requests,
        });
    } finally {
        hub.stop();
        proxy.close();
        upstream.close();
        await rm(dataDir, {
            recursive: true,
            force: true,
        });
    }
}

async function postThroughProxy(proxyUrl: string) {
    const response = await fetch(proxyUrl, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: 'Bearer agent-storm-token',
        },
        body: '{"id":1}',
    });
    return {
        status: response.status,
        sessionId: response.headers.get('mcp-session-id'),
        authenticate: response.headers.get('www-authenticate'),
        body: await response.text(),
    };
}

async function postToHub(hub: McpHub, serverName = 'test', bodyReady?: Promise<void>) {
    const request = new IncomingMessage(new Socket());
    request.method = 'POST';
    const response = new ServerResponse(request);
    response.setHeader('connection', 'close');
    const proxying = hub.proxy({
        serverName,
        request,
        response,
    });
    await bodyReady;
    request.push(null);
    await proxying;
    return response;
}

describe(startMcpHub.name, () => {
    it('pauses upstream requests after a transport failure until time passes or reconnect is requested', async (context) => {
        const {mock} = assertWrapTestContext(context, TestEnv.Node);
        const dataDir = await mkdtemp(join(tmpdir(), 'mcp-transport-test-'));
        const upstream = {
            isUnavailable: true,
        };
        const fetchMock = mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0]) => {
            if (url === signedInServer.serverUrl && upstream.isUnavailable) {
                return Promise.reject(new TypeError('fetch failed'));
            }
            return Promise.resolve(new Response(null));
        });
        const warnings = mock.method(log, LogColorKey.Warning, () => {});
        mock.timers.enable({
            apis: [
                'Date',
            ],
        });
        try {
            await writeFile(join(dataDir, 'mcp-hub.json'), JSON.stringify(testServers));
            const hub = await startMcpHub({
                dataDir,
            });
            try {
                assert.deepEquals(
                    await createArray(2, async () => (await postToHub(hub)).statusCode),
                    [
                        502,
                        502,
                    ],
                );
                assert.isTrue(
                    (await createArray(8, () => postToHub(hub))).every(
                        ({statusCode}) => statusCode === 502,
                    ),
                );
                assert.strictEquals(fetchMock.mock.callCount(), 2);
                assert.strictEquals(warnings.mock.callCount(), 1);
                assert.strictEquals((await postToHub(hub, 'other')).statusCode, 200);

                upstream.isUnavailable = false;
                mock.timers.tick(
                    convertDuration(
                        {
                            seconds: 6,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                );
                assert.strictEquals((await postToHub(hub)).statusCode, 200);
                upstream.isUnavailable = true;
                assert.strictEquals((await postToHub(hub)).statusCode, 502);
                upstream.isUnavailable = false;
                await hub.wrapMcpControl(undefined).reconnectServer('test');
                assert.strictEquals((await postToHub(hub)).statusCode, 200);
                assert.strictEquals(fetchMock.mock.callCount(), 6);
            } finally {
                hub.stop();
            }
        } finally {
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('honors Retry-After across requests and reconnects', async (context) => {
        const {mock} = assertWrapTestContext(context, TestEnv.Node);
        const dataDir = await mkdtemp(join(tmpdir(), 'mcp-rate-limit-test-'));
        const fetchMock = mock.method(globalThis, 'fetch', () => {
            return Promise.resolve(new Response(null));
        });
        fetchMock.mock.mockImplementationOnce(() => {
            return Promise.resolve(
                new Response(null, {
                    status: 429,
                    headers: {
                        'retry-after': '180',
                    },
                }),
            );
        });
        mock.timers.enable({
            apis: [
                'Date',
            ],
        });
        try {
            await writeFile(join(dataDir, 'mcp-hub.json'), JSON.stringify(testServers));
            const hub = await startMcpHub({
                dataDir,
            });
            try {
                const pendingBody = Promise.withResolvers<void>();
                const pendingResponse = postToHub(hub, 'test', pendingBody.promise);
                const firstResponse = await postToHub(hub);
                pendingBody.resolve();
                const slowResponse = await pendingResponse;
                const burst = await createArray(7, () => postToHub(hub));
                assert.strictEquals(fetchMock.mock.callCount(), 1);
                assert.isTrue(
                    [
                        firstResponse,
                        slowResponse,
                        ...burst,
                    ].every((response) => {
                        return (
                            response.statusCode === 429 &&
                            response.getHeader('retry-after') === '180'
                        );
                    }),
                );
                await hub.wrapMcpControl(undefined).reconnectServer('test');
                assert.strictEquals((await postToHub(hub)).statusCode, 429);
                assert.strictEquals(fetchMock.mock.callCount(), 1);
                assert.strictEquals((await postToHub(hub, 'other')).statusCode, 200);

                mock.timers.tick(
                    convertDuration(
                        {
                            milliseconds: 179_500,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                );
                const beforeDeadline = await postToHub(hub);
                assert.strictEquals(beforeDeadline.statusCode, 429);
                assert.strictEquals(beforeDeadline.getHeader('retry-after'), '1');
                assert.strictEquals(fetchMock.mock.callCount(), 2);
                mock.timers.tick(
                    convertDuration(
                        {
                            milliseconds: 500,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                );
                assert.strictEquals((await postToHub(hub)).statusCode, 200);
                assert.strictEquals(fetchMock.mock.callCount(), 3);
            } finally {
                hub.stop();
            }
        } finally {
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('keeps duplicate provider rows and appends only unreported hub servers', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hub-list-test-'));
        try {
            await writeFile(
                join(dataDir, 'mcp-hub.json'),
                JSON.stringify({
                    unreported: signedInServer,
                    shared: signedInServer,
                }),
            );
            const hub = await startMcpHub({
                dataDir,
            });
            const shared = {
                name: 'shared',
                state: McpServerState.Connected,
                error: '',
                scope: 'user',
                toolCount: 2,
                isSignInSupported: false,
                isRemovable: false,
            } satisfies McpServer;
            const control = hub.wrapMcpControl({
                ...hub.wrapMcpControl(undefined),
                listServers() {
                    return Promise.resolve([
                        shared,
                        {
                            ...shared,
                            name: 'provider-only',
                        },
                        {
                            ...shared,
                            toolCount: 3,
                        },
                    ]);
                },
            });
            assert.deepEquals(
                (await control.listServers()).map(({name, scope, toolCount}) => {
                    return `${name} / ${scope} / ${toolCount}`;
                }),
                [
                    'shared / Agent Storm / 2',
                    'provider-only / user / 2',
                    'shared / Agent Storm / 3',
                    'unreported / Agent Storm / 0',
                ],
            );
        } finally {
            await rm(dataDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it("sends a request on with the server's login", async () => {
        await withHub(
            {
                accessToken: 'access-1',
                validAccessToken: 'access-1',
            },
            async ({proxyUrl, requests}) => {
                assert.deepEquals(
                    {
                        response: await postThroughProxy(proxyUrl),
                        requests,
                    },
                    {
                        response: {
                            status: 200,
                            sessionId: 'session-1',
                            authenticate: null,
                            body: 'data: {}\n\n',
                        },
                        requests: [
                            '/mcp Bearer access-1 {"id":1}',
                        ],
                    },
                );
            },
        );
    });

    it('refreshes a rejected login once and saves it', async () => {
        await withHub(
            {
                accessToken: 'expired',
                validAccessToken: 'access-2',
            },
            async ({proxyUrl, serverUrl, dataDir, requests}) => {
                const response = await postThroughProxy(proxyUrl);
                const saved = await readFile(join(dataDir, 'mcp-hub.json'), 'utf8');
                assert.deepEquals(
                    {
                        status: response.status,
                        requests,
                        login: JSON.parse(saved).test.login,
                    },
                    {
                        status: 200,
                        requests: [
                            '/mcp Bearer expired {"id":1}',
                            `/token  ${new URLSearchParams({
                                grant_type: 'refresh_token',
                                refresh_token: 'refresh-1',
                                client_id: 'client-1',
                                resource: serverUrl,
                            }).toString()}`,
                            '/mcp Bearer access-2 {"id":1}',
                        ],
                        login: {
                            accessToken: 'access-2',
                            refreshToken: 'refresh-1',
                            expiresAt: JSON.parse(saved).test.login.expiresAt,
                        },
                    },
                );
            },
        );
    });

    it('answers 401 while signed out', async () => {
        await withHub(
            {
                accessToken: undefined,
                validAccessToken: 'access-1',
            },
            async ({proxyUrl, requests}) => {
                assert.deepEquals(
                    {
                        response: await postThroughProxy(proxyUrl),
                        requests,
                    },
                    {
                        response: {
                            status: 401,
                            sessionId: null,
                            authenticate: null,
                            body: '',
                        },
                        requests: [],
                    },
                );
            },
        );
    });

    it('refuses a server the user turned off, and lists it as off', async () => {
        await withHub(
            {
                accessToken: 'access-1',
                validAccessToken: 'access-1',
            },
            async ({hub, proxyUrl, requests}) => {
                const control = hub.wrapMcpControl(undefined);
                await control.setServerEnabled({
                    serverName: 'test',
                    isEnabled: false,
                });
                const offResponse = await postThroughProxy(proxyUrl);
                const offServers = await control.listServers();
                await control.setServerEnabled({
                    serverName: 'test',
                    isEnabled: true,
                });
                const onResponse = await postThroughProxy(proxyUrl);
                assert.deepEquals(
                    {
                        statuses: [
                            offResponse.status,
                            onResponse.status,
                        ],
                        requests,
                        states: [
                            ...offServers,
                            ...(await control.listServers()),
                        ].map(({state}) => state),
                    },
                    {
                        statuses: [
                            403,
                            200,
                        ],
                        requests: [
                            '/mcp Bearer access-1 {"id":1}',
                        ],
                        states: [
                            McpServerState.Disabled,
                            McpServerState.Connected,
                        ],
                    },
                );
            },
        );
    });
    it('refuses a taken name, and stops reaching a removed server', async () => {
        await withHub(
            {
                accessToken: 'valid',
                validAccessToken: 'valid',
            },
            async ({hub, proxyUrl, dataDir}) => {
                await assert.throws(
                    hub.addServer({
                        serverName: 'test',
                        serverUrl: 'https://example.com/mcp',
                    }),
                    {
                        matchMessage: 'already exists',
                    },
                );
                await hub.removeServer('test');
                assert.deepEquals(
                    {
                        names: hub.listServerNames(),
                        saved: JSON.parse(await readFile(join(dataDir, 'mcp-hub.json'), 'utf8')),
                        status: (await postThroughProxy(proxyUrl)).status,
                    },
                    {
                        names: [],
                        saved: {},
                        status: 404,
                    },
                );
            },
        );
    });
});
