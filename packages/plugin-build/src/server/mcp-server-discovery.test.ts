import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {discoverMcpServer} from './mcp-server-discovery.js';

/** Has no body, so every route can answer with it. */
const signInChallenge = new Response(undefined, {
    status: 401,
    headers: {
        'www-authenticate': 'Bearer',
    },
});

/**
 * Runs `callback` with `fetch` answering each URL from `routes`, and 404 for any other. Returns the
 * method and URL of every request, in order.
 */
async function withFetchRoutes(
    routes: Readonly<Record<string, Response>>,
    callback: () => Promise<void>,
) {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (input, init) => {
        const url = new Request(input).url;
        requests.push(`${init?.method || 'GET'} ${url}`);
        return Promise.resolve(
            routes[url] ||
                new Response(undefined, {
                    status: 404,
                }),
        );
    };
    try {
        await callback();
        return requests;
    } finally {
        globalThis.fetch = originalFetch;
    }
}

describe(discoverMcpServer.name, () => {
    it('rejects a plain http address without reaching it', async () => {
        const requests = await withFetchRoutes({}, async () => {
            await assert.throws(discoverMcpServer('http://mcp.example.com/mcp'), {
                matchMessage: 'Use an https:// address.',
            });
        });
        assert.isEmpty(requests);
    });

    it("rejects a server that doesn't ask for a sign-in", async () => {
        await withFetchRoutes(
            {
                'https://mcp.example.com/mcp': Response.json({}),
            },
            async () => {
                await assert.throws(discoverMcpServer('https://mcp.example.com/mcp'), {
                    matchMessage: "It doesn't ask for a sign-in",
                });
            },
        );
    });

    it("follows the challenge's metadata address before the well-known ones", async () => {
        const requests = await withFetchRoutes(
            {
                'https://mcp.example.com/mcp': new Response(undefined, {
                    status: 401,
                    headers: {
                        'www-authenticate':
                            'Bearer resource_metadata="https://mcp.example.com/resource"',
                    },
                }),
                'https://mcp.example.com/resource': Response.json({
                    authorization_servers: [
                        'https://auth.example.com',
                    ],
                    scopes_supported: [
                        'read',
                        'write',
                    ],
                }),
                'https://auth.example.com/.well-known/oauth-authorization-server': Response.json({
                    authorization_endpoint: 'https://auth.example.com/authorize',
                    token_endpoint: 'https://auth.example.com/token',
                    registration_endpoint: 'https://auth.example.com/register',
                    client_id_metadata_document_supported: true,
                }),
            },
            async () => {
                assert.deepEquals(await discoverMcpServer('https://mcp.example.com/mcp'), {
                    authorizationEndpoint: 'https://auth.example.com/authorize',
                    tokenEndpoint: 'https://auth.example.com/token',
                    clientId: 'https://electrovir.github.io/agent-storm/mcp-client.json',
                    redirectUri: 'http://localhost:31917/callback',
                    scope: 'read write',
                });
            },
        );
        assert.deepEquals(requests, [
            'POST https://mcp.example.com/mcp',
            'GET https://mcp.example.com/resource',
            'GET https://auth.example.com/.well-known/oauth-authorization-server',
        ]);
    });

    it('tries the path-specific well-known addresses first, and OpenID Connect appended to the path', async () => {
        const requests = await withFetchRoutes(
            {
                'https://mcp.example.com/tools/mcp': signInChallenge,
                'https://mcp.example.com/.well-known/oauth-protected-resource': Response.json({
                    authorization_servers: [
                        'https://auth.example.com/realms/tools',
                    ],
                }),
                'https://auth.example.com/realms/tools/.well-known/openid-configuration':
                    Response.json({
                        authorization_endpoint: 'https://auth.example.com/authorize',
                        token_endpoint: 'https://auth.example.com/token',
                        registration_endpoint: 'https://auth.example.com/register',
                    }),
                'https://auth.example.com/register': Response.json({
                    client_id: 'registered-client',
                }),
            },
            async () => {
                assert.strictEquals(
                    (await discoverMcpServer('https://mcp.example.com/tools/mcp')).clientId,
                    'registered-client',
                );
            },
        );
        assert.deepEquals(requests, [
            'POST https://mcp.example.com/tools/mcp',
            'GET https://mcp.example.com/.well-known/oauth-protected-resource/tools/mcp',
            'GET https://mcp.example.com/.well-known/oauth-protected-resource',
            'GET https://auth.example.com/.well-known/oauth-authorization-server/realms/tools',
            'GET https://auth.example.com/.well-known/oauth-authorization-server',
            'GET https://auth.example.com/.well-known/openid-configuration/realms/tools',
            'GET https://auth.example.com/realms/tools/.well-known/openid-configuration',
            'POST https://auth.example.com/register',
        ]);
    });

    it("rejects an authorization server it can't register with", async () => {
        await withFetchRoutes(
            {
                'https://mcp.example.com/mcp': signInChallenge,
                'https://mcp.example.com/.well-known/oauth-authorization-server': Response.json({
                    authorization_endpoint: 'https://mcp.example.com/authorize',
                    token_endpoint: 'https://mcp.example.com/token',
                }),
            },
            async () => {
                await assert.throws(discoverMcpServer('https://mcp.example.com/mcp'), {
                    matchMessage: "doesn't let Agent Storm register",
                });
            },
        );
    });

    it('rejects a token endpoint that is not https', async () => {
        const requests = await withFetchRoutes(
            {
                'https://mcp.example.com/mcp': signInChallenge,
                'https://mcp.example.com/.well-known/oauth-authorization-server': Response.json({
                    authorization_endpoint: 'https://mcp.example.com/authorize',
                    token_endpoint: 'http://169.254.169.254/token',
                    registration_endpoint: 'https://mcp.example.com/register',
                }),
            },
            async () => {
                await assert.throws(discoverMcpServer('https://mcp.example.com/mcp'), {
                    matchMessage: "token endpoint http://169.254.169.254/token isn't an https://",
                });
            },
        );
        assert.isFalse(requests.includes('POST https://mcp.example.com/register'));
    });
});
