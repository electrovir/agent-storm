import {extractErrorMessage} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {checkValidShape, defineShape, nullableShape} from 'object-shape-tester';
import {parseUrl} from 'url-vir';

/**
 * Agent Storm's OAuth client metadata document, published from
 * `packages/landing/www-static/mcp-client.json`. An authorization server that supports client
 * metadata documents takes its URL as the client id.
 */
const clientMetadataUrl = 'https://electrovir.github.io/agent-storm/mcp-client.json';
/** The one redirect `mcp-client.json` lists, so every sign-in uses it. */
const redirectUri = 'http://localhost:31917/callback';

const protectedResourceShape = defineShape({
    authorization_servers: nullableShape(['']),
    scopes_supported: nullableShape(['']),
});

const authorizationServerShape = defineShape({
    authorization_endpoint: '',
    token_endpoint: '',
    registration_endpoint: nullableShape(''),
    client_id_metadata_document_supported: nullableShape(false),
});

const registrationShape = defineShape({
    client_id: '',
});

export function createTimeoutSignal() {
    return AbortSignal.timeout(
        convertDuration(
            {
                seconds: 15,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
}

/** The first of `urls` that answers with JSON `isValid` accepts. Recursive, so annotated. */
async function fetchFirstMetadata<Shape>({
    urls,
    isValid,
}: Readonly<{
    urls: ReadonlyArray<string>;
    isValid: (body: unknown) => body is Shape;
}>): Promise<Shape | undefined> {
    const [
        url,
        ...rest
    ] = urls;
    if (url == undefined) {
        return undefined;
    }
    const body: unknown = await fetch(url, {
        headers: {
            accept: 'application/json',
        },
        signal: createTimeoutSignal(),
    })
        .then((response) => (response.ok ? response.json() : undefined))
        .catch(() => undefined);
    return isValid(body)
        ? body
        : await fetchFirstMetadata({
              urls: rest,
              isValid,
          });
}

/**
 * The well-known addresses of `url`'s metadata `suffix`, the path-specific ones first, as RFC 8414
 * and RFC 9728 place them. OpenID Connect Discovery also appends its suffix to the path.
 */
function listWellKnownUrls(url: string, suffixes: ReadonlyArray<string>) {
    const {origin, pathname} = parseUrl(url);
    const path = pathname === '/' ? '' : pathname.replace(/\/$/, '');
    return suffixes.flatMap((suffix) => {
        return path
            ? [
                  `${origin}/.well-known/${suffix}${path}`,
                  ...(suffix === 'openid-configuration'
                      ? [
                            `${origin}${path}/.well-known/${suffix}`,
                        ]
                      : []),
                  `${origin}/.well-known/${suffix}`,
              ]
            : [
                  `${origin}/.well-known/${suffix}`,
              ];
    });
}

/**
 * Rejects an address from the server's metadata that isn't https, since these addresses lead to
 * where Agent Storm sends its logins and sign-in codes.
 */
function assertHttpsUrl({url, name}: Readonly<{url: string; name: string}>) {
    if (parseUrl(url).protocol !== 'https') {
        throw new Error(`Its ${name} ${url} isn't an https:// address.`);
    }
}

/** The protected resource metadata address the server's sign-in challenge names, if any. */
async function readChallengeMetadataUrl(serverUrl: string) {
    const response = await fetch(serverUrl, {
        method: 'POST',
        headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: {
                    name: 'Agent Storm',
                    version: '0.0.0',
                },
            },
        }),
        signal: createTimeoutSignal(),
    }).catch((error: unknown) => {
        throw new Error(`Agent Storm couldn't reach it: ${extractErrorMessage(error)}`);
    });
    await response.body?.cancel();
    if (response.status !== 401) {
        throw new Error(
            response.ok
                ? "It doesn't ask for a sign-in, and Agent Storm only adds servers it signs in to."
                : `It answered HTTP ${response.status}, so it doesn't look like an MCP server.`,
        );
    }
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(
        response.headers.get('www-authenticate') || '',
    )?.[1];
    if (metadataUrl) {
        assertHttpsUrl({
            url: metadataUrl,
            name: 'protected resource metadata',
        });
    }
    return metadataUrl;
}

/**
 * Finds how to sign in to the remote MCP server at `serverUrl` with OAuth, and Agent Storm's client
 * id there: its client metadata document's URL where the authorization server takes one, otherwise
 * one it registers.
 */
export async function discoverMcpServer(serverUrl: string) {
    if (parseUrl(serverUrl).protocol !== 'https') {
        throw new Error('Use an https:// address.');
    }
    const challengeMetadataUrl = await readChallengeMetadataUrl(serverUrl);
    const resource = await fetchFirstMetadata({
        urls: [
            ...(challengeMetadataUrl
                ? [
                      challengeMetadataUrl,
                  ]
                : []),
            ...listWellKnownUrls(serverUrl, [
                'oauth-protected-resource',
            ]),
        ],
        isValid(body) {
            return checkValidShape(body, protectedResourceShape);
        },
    });
    /** Servers from before protected resource metadata are their own authorization server. */
    const issuer = resource?.authorization_servers?.[0] || parseUrl(serverUrl).origin;
    assertHttpsUrl({
        url: issuer,
        name: 'authorization server',
    });
    const authorizationServer = await fetchFirstMetadata({
        urls: listWellKnownUrls(issuer, [
            'oauth-authorization-server',
            'openid-configuration',
        ]),
        isValid(body) {
            return checkValidShape(body, authorizationServerShape);
        },
    });
    if (!authorizationServer) {
        throw new Error(`Its authorization server ${issuer} publishes no OAuth metadata.`);
    }
    assertHttpsUrl({
        url: authorizationServer.authorization_endpoint,
        name: 'authorization endpoint',
    });
    assertHttpsUrl({
        url: authorizationServer.token_endpoint,
        name: 'token endpoint',
    });
    const clientId = authorizationServer.client_id_metadata_document_supported
        ? clientMetadataUrl
        : await registerClient(authorizationServer.registration_endpoint);
    return {
        authorizationEndpoint: authorizationServer.authorization_endpoint,
        tokenEndpoint: authorizationServer.token_endpoint,
        clientId,
        redirectUri,
        scope: resource?.scopes_supported?.join(' ') || '',
    };
}

async function registerClient(registrationEndpoint: string | null | undefined) {
    if (!registrationEndpoint) {
        throw new Error("Its authorization server doesn't let Agent Storm register to sign in.");
    }
    assertHttpsUrl({
        url: registrationEndpoint,
        name: 'registration endpoint',
    });
    const response = await fetch(registrationEndpoint, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            accept: 'application/json',
        },
        body: JSON.stringify({
            client_name: 'Agent Storm',
            redirect_uris: [
                redirectUri,
            ],
            grant_types: [
                'authorization_code',
                'refresh_token',
            ],
            response_types: [
                'code',
            ],
            token_endpoint_auth_method: 'none',
        }),
        signal: createTimeoutSignal(),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok || !checkValidShape(body, registrationShape)) {
        throw new Error(
            `Registering at its authorization server failed with HTTP ${response.status}.`,
        );
    }
    return body.client_id;
}
