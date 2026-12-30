// cspell:word pkce
import {assertWrap, check} from '@augment-vir/assert';
import {
    HttpStatus,
    extractErrorMessage,
    getObjectTypedKeys,
    getOrSetFromMap,
    log,
    omitObjectKeys,
    typedObjectFromEntries,
    type MaybePromise,
    type SelectFrom,
} from '@augment-vir/common';
import {readRetryAfterResumeAtMs, writeFileAtomically} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {createHash, randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {type ReadableStream} from 'node:stream/web';
import {
    assertValidShape,
    checkValidShape,
    defineShape,
    nullableShape,
    optionalShape,
    recordShape,
} from 'object-shape-tester';
import {buildUrl, parseUrl} from 'url-vir';
import {McpServerState, type McpServer} from '../build-api.js';
import {agentToolServerName} from './agent-tool-server.js';
import {createTimeoutSignal, discoverMcpServer} from './mcp-server-discovery.js';
import {type McpControl} from './providers/provider-session.js';

const hubServerShape = defineShape({
    /** The MCP server's address, which its logins are issued for. */
    serverUrl: '',
    authorizationEndpoint: '',
    tokenEndpoint: '',
    /**
     * Agent Storm's client at the server's authorization server: an id it registered, or the URL of
     * Agent Storm's client metadata document.
     */
    clientId: '',
    /** The localhost address the authorization server sends a finished sign-in to. */
    redirectUri: '',
    /** Empty for the authorization server's default scopes. */
    scope: '',
    /** Unset while signed out. */
    login: nullableShape({
        accessToken: '',
        refreshToken: nullableShape(''),
        /** Milliseconds since the epoch. */
        expiresAt: nullableShape(0),
    }),
    /** Turned off by the user, so the hub refuses to reach it. */
    isDisabled: optionalShape(false, {
        alsoUndefined: true,
    }),
});

type HubServer = typeof hubServerShape.runtimeType;
type HubLogin = NonNullable<HubServer['login']>;

const defaultRetryDelay = {
    milliseconds: 5000,
} as const satisfies AnyDuration;

class McpTransportError extends Error {
    public override readonly name = 'McpTransportError';

    constructor(cause: unknown) {
        super(extractErrorMessage(cause), {
            cause,
        });
    }
}

const hubFileShape = defineShape(
    recordShape({
        keys: '',
        values: hubServerShape,
    }),
);

const tokenResponseShape = defineShape({
    access_token: '',
    refresh_token: nullableShape(''),
    /** Seconds. */
    expires_in: nullableShape(0),
});

const tokenErrorShape = defineShape({
    error: '',
    error_description: nullableShape(''),
});

/** What a proxied request passes on in each direction. */
const forwardedRequestHeaders = [
    'accept',
    'content-type',
    'last-event-id',
    'mcp-protocol-version',
    'mcp-session-id',
];
/** Leaves out `www-authenticate`, which would send the provider off to sign in to the server itself. */
const forwardedResponseHeaders = [
    'cache-control',
    'content-type',
    'mcp-protocol-version',
    'mcp-session-id',
    'retry-after',
];

const signInPageLogo =
    '<svg viewBox="0 0 64 64" width="96" height="96" aria-hidden="true"><path d="M4 34 L22 2 L30 22 L62 14 L42 32 L26 30 Z" fill="#2BC0DC"/><path d="M60 30 L42 62 L34 42 L2 50 L22 32 L38 34 Z" fill="#1F4F70"/></svg>';

const htmlEscapes: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

function escapeHtml(text: string) {
    return text.replace(/[&<>"']/g, (character) => htmlEscapes[character] || character);
}

/** The page the browser lands on when a sign-in's redirect reaches Agent Storm. */
export function renderSignInPage({
    title,
    message,
    isError,
}: Readonly<{
    title: string;
    message: string;
    isError: boolean;
}>) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>
html, body {height: 100%; margin: 0;}
body {display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 24px; padding: 24px; box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; text-align: center; background: #f4f8fb; color: #102d41;}
h1 {margin: 0; font-size: 24px; font-weight: 600; color: ${isError ? '#b3261e' : 'inherit'};}
p {margin: 0; font-size: 16px; opacity: 0.75; max-width: 480px; overflow-wrap: anywhere;}
@media (prefers-color-scheme: dark) {body {background: #0b1a26; color: #e6f1f8;} svg path:last-child {fill: #4f86ab;} h1 {color: ${isError ? '#f2b8b5' : 'inherit'};}}
</style></head><body>${signInPageLogo}<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}

async function readHubServers(path: string) {
    const json = await readFile(path, 'utf8').catch(() => undefined);
    if (json == undefined) {
        return {};
    }
    try {
        const servers: unknown = JSON.parse(json);
        assertValidShape(servers, hubFileShape);
        return servers;
    } catch (error) {
        /** Starting with no servers instead would let the next save overwrite every saved login. */
        throw new Error(
            `Fix or delete ${path}, which Agent Storm can't read: ${extractErrorMessage(error)}`,
            {
                cause: error,
            },
        );
    }
}

/** Asks `server`'s authorization server for a login, with `params` saying which grant. */
async function requestLogin({
    server,
    params,
}: Readonly<{
    server: Readonly<HubServer>;
    params: Readonly<Record<string, string>>;
}>): Promise<HubLogin> {
    const response = await fetch(server.tokenEndpoint, {
        method: 'POST',
        headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
        },
        body: new URLSearchParams({
            ...params,
            client_id: server.clientId,
            resource: server.serverUrl,
        }),
        signal: createTimeoutSignal(),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok || !checkValidShape(body, tokenResponseShape)) {
        const reason = checkValidShape(body, tokenErrorShape)
            ? `: ${body.error_description || body.error}`
            : '';
        throw new Error(`Its token endpoint answered HTTP ${response.status}${reason}.`);
    }
    return {
        accessToken: body.access_token,
        refreshToken: body.refresh_token || undefined,
        expiresAt:
            body.expires_in == undefined
                ? undefined
                : Date.now() +
                  convertDuration(
                      {
                          seconds: body.expires_in,
                      },
                      {
                          milliseconds: true,
                      },
                  ).milliseconds,
    };
}

async function listen(
    server: Server,
    {
        port,
        hostname,
    }: Readonly<{
        port: number;
        hostname: string;
    }>,
) {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, hostname, () => {
            server.off('error', reject);
            resolve();
        });
    });
}

type PendingSignIn = Readonly<{
    serverName: string;
    codeVerifier: string;
    onSignedIn: () => MaybePromise<void>;
    expiryTimer: NodeJS.Timeout;
}>;

/** The MCP hub {@link startMcpHub} starts. */
export type McpHub = Awaited<ReturnType<typeof startMcpHub>>;

/**
 * Signs in to remote MCP servers as Agent Storm's own OAuth client, and keeps one login per server
 * in `dataDir` for every provider and provider login to share. Sessions reach a server through
 * `proxy`, which adds the login, refreshing it as it expires.
 */
export async function startMcpHub({dataDir}: Readonly<{dataDir: string}>) {
    const path = join(dataDir, 'mcp-hub.json');
    /** A server or login replacement starts with fresh reachability state. */
    const serverConnections = new WeakMap<HubServer, {retryAt: number}>();
    const resumeAtByServerName = new Map<string, number>();
    /** Mutated in place. */
    const state: {
        servers: Record<string, HubServer>;
        /** By each sign-in's OAuth `state` parameter. */
        signIns: Map<string, PendingSignIn>;
        /** By server name, so concurrent requests share one refresh. */
        refreshes: Map<string, Promise<string | undefined>>;
        /** By port, listening only while a sign-in redirecting to it waits. */
        callbackServers: Map<number, Server>;
        /** By server name, from the last request the hub sent each server. */
        statuses: Map<string, SelectFrom<McpServer, {state: true; error: true}>>;
        saving: Promise<void>;
    } = {
        servers: await readHubServers(path),
        signIns: new Map(),
        refreshes: new Map(),
        callbackServers: new Map(),
        statuses: new Map(),
        saving: Promise.resolve(),
    };

    function readRateLimitHeaders(serverName: string) {
        const resumeAt = resumeAtByServerName.get(serverName);
        if (resumeAt == undefined) {
            return undefined;
        }
        const remaining = {
            milliseconds: resumeAt - Date.now(),
        };
        if (remaining.milliseconds <= 0) {
            resumeAtByServerName.delete(serverName);
            return undefined;
        }
        return {
            'retry-after': Math.ceil(
                convertDuration(remaining, {
                    seconds: true,
                }).seconds,
            ).toString(),
        };
    }

    function findServer(serverName: string) {
        const server = state.servers[serverName];
        if (!server) {
            throw new Error(`Agent Storm has no MCP server named ${serverName}.`);
        }
        return server;
    }

    async function saveServers(servers: Record<string, HubServer>) {
        state.servers = servers;
        state.saving = state.saving
            .catch(() => undefined)
            .then(async () => {
                await writeFileAtomically({
                    path,
                    contents: JSON.stringify(state.servers, undefined, 4),
                    mode: 0o600,
                });
            });
        await state.saving;
    }

    async function updateServer({
        serverName,
        update,
    }: Readonly<{
        serverName: string;
        update: Readonly<Partial<SelectFrom<HubServer, {login: true; isDisabled: true}>>>;
    }>) {
        await saveServers({
            ...state.servers,
            [serverName]: {
                ...findServer(serverName),
                ...update,
            },
        });
    }

    async function requestRefresh(serverName: string) {
        const server = state.servers[serverName];
        const refreshToken = server?.login?.refreshToken;
        if (!server || !refreshToken) {
            return undefined;
        }
        try {
            const login = await requestLogin({
                server,
                params: {
                    grant_type: 'refresh_token',
                    refresh_token: refreshToken,
                },
            });
            /** A sign-out or a new sign-in while this waited replaced the login it refreshes. */
            if (state.servers[serverName]?.login?.refreshToken !== refreshToken) {
                return undefined;
            }
            await updateServer({
                serverName,
                update: {
                    login: {
                        ...login,
                        refreshToken: login.refreshToken || refreshToken,
                    },
                },
            });
            return login.accessToken;
        } catch (error) {
            log.warning(
                `Refreshing the MCP login for ${serverName} failed: ${extractErrorMessage(error)}`,
            );
            return undefined;
        }
    }

    async function refresh(serverName: string) {
        const inFlight =
            state.refreshes.get(serverName) ||
            requestRefresh(serverName).finally(() => {
                state.refreshes.delete(serverName);
            });
        state.refreshes.set(serverName, inFlight);
        return await inFlight;
    }

    /**
     * The server's access token, refreshed first when it is about to expire. A failed refresh
     * leaves the current one, which still works until it expires.
     */
    async function readAccessToken(serverName: string) {
        const login = state.servers[serverName]?.login;
        if (!login) {
            return undefined;
        }
        const isExpiring =
            login.expiresAt != undefined &&
            login.expiresAt - Date.now() <
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds;
        if (!isExpiring) {
            return login.accessToken;
        }
        /** Read again, since a sign-out while the refresh waited leaves no login. */
        return (await refresh(serverName)) || state.servers[serverName]?.login?.accessToken;
    }

    function closeIdleCallbackServers() {
        const waitingPorts = [
            ...state.signIns.values(),
        ].map(({serverName}) => Number(parseUrl(findServer(serverName).redirectUri).port));
        [
            ...state.callbackServers,
        ].forEach(
            ([
                port,
                server,
            ]) => {
                if (!waitingPorts.includes(port)) {
                    state.callbackServers.delete(port);
                    server.close();
                }
            },
        );
    }

    /**
     * Finishes a sign-in with the address its authorization server redirected to. Returns the
     * server's name.
     */
    async function finishSignIn(callbackUrl: string) {
        const callbackParams = new URLSearchParams(parseUrl(callbackUrl).search);
        const signInState = callbackParams.get('state') || '';
        const signIn = state.signIns.get(signInState);
        if (!signIn) {
            throw new Error('This sign-in expired or already finished. Start it again.');
        }
        state.signIns.delete(signInState);
        clearTimeout(signIn.expiryTimer);
        closeIdleCallbackServers();
        const server = findServer(signIn.serverName);
        const error = callbackParams.get('error');
        if (error) {
            throw new Error(
                `${signIn.serverName} refused the sign-in: ${callbackParams.get('error_description') || error}`,
            );
        }
        await updateServer({
            serverName: signIn.serverName,
            update: {
                login: await requestLogin({
                    server,
                    params: {
                        grant_type: 'authorization_code',
                        code: callbackParams.get('code') || '',
                        redirect_uri: server.redirectUri,
                        code_verifier: signIn.codeVerifier,
                    },
                }),
            },
        });
        try {
            await signIn.onSignedIn();
        } catch (onSignedInError) {
            log.warning(
                `Reconnecting ${signIn.serverName} after its sign-in failed: ${extractErrorMessage(onSignedInError)}`,
            );
        }
        return signIn.serverName;
    }

    async function listenForCallbacks(redirectUri: string) {
        const redirectUrl = parseUrl(redirectUri);
        const port = Number(redirectUrl.port);
        if (state.callbackServers.has(port)) {
            return;
        }
        const callbackServer = createServer(async (request, response) => {
            const callbackUrl = URL.parse(request.url || '/', redirectUri);
            if (callbackUrl?.pathname !== redirectUrl.pathname) {
                response.writeHead(404).end();
                return;
            }
            const page = await finishSignIn(callbackUrl.href).then(
                (serverName) => {
                    return {
                        status: 200,
                        html: renderSignInPage({
                            title: `Signed in to ${serverName}`,
                            message: 'Agent Storm can use it now. You can close this tab.',
                            isError: false,
                        }),
                    };
                },
                (error: unknown) => {
                    return {
                        status: 500,
                        html: renderSignInPage({
                            title: "Couldn't sign in",
                            message: extractErrorMessage(error),
                            isError: true,
                        }),
                    };
                },
            );
            response
                .writeHead(page.status, {
                    'content-type': 'text/html; charset=utf-8',
                })
                .end(page.html);
        });
        state.callbackServers.set(port, callbackServer);
        try {
            await listen(callbackServer, {
                port,
                hostname: redirectUrl.hostname,
            });
        } catch (error) {
            state.callbackServers.delete(port);
            log.warning(
                `Agent Storm can't take sign-in redirects on port ${port}, so a sign-in there finishes only by pasting its address: ${extractErrorMessage(error)}`,
            );
        }
    }

    async function signIn({
        serverName,
        onSignedIn,
    }: Readonly<{
        serverName: string;
        onSignedIn: () => MaybePromise<void>;
    }>) {
        const server = findServer(serverName);
        const codeVerifier = randomBytes(32).toString('base64url');
        const signInState = randomBytes(16).toString('base64url');
        const expiryTimer = setTimeout(
            () => {
                state.signIns.delete(signInState);
                closeIdleCallbackServers();
            },
            convertDuration(
                {
                    minutes: 10,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );
        expiryTimer.unref();
        state.signIns.set(signInState, {
            serverName,
            codeVerifier,
            onSignedIn,
            expiryTimer,
        });
        await listenForCallbacks(server.redirectUri);
        const authUrl = buildUrl(server.authorizationEndpoint, {
            search: {
                response_type: 'code',
                client_id: server.clientId,
                redirect_uri: server.redirectUri,
                code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
                code_challenge_method: 'S256',
                state: signInState,
                resource: server.serverUrl,
                ...(server.scope
                    ? {
                          scope: server.scope,
                      }
                    : {}),
            },
        });
        return {
            authUrl: authUrl.href,
            /** The redirect goes to a localhost address on Agent Storm's machine. */
            isCallbackExpected: true,
        };
    }

    /**
     * How the MCP panel shows a hub server. `reported` is what the session said about it, if
     * anything, and otherwise the hub's last request to the server stands in.
     */
    function describeServer(serverName: string, reported: Readonly<McpServer> | undefined) {
        const server = findServer(serverName);
        const status = server.login
            ? server.isDisabled
                ? {
                      state: McpServerState.Disabled,
                      error: '',
                  }
                : reported
                  ? {
                        state: reported.state,
                        error: reported.error,
                    }
                  : state.statuses.get(serverName) || {
                        state: McpServerState.Pending,
                        error: '',
                    }
            : {
                  state: McpServerState.NeedsAuth,
                  error: '',
              };
        return {
            name: serverName,
            ...status,
            scope: 'Agent Storm',
            /** A session keeps listing the tools of a server it can no longer reach. */
            toolCount: status.state === McpServerState.Connected ? (reported?.toolCount ?? 0) : 0,
            isSignInSupported: true,
            isRemovable: true,
        };
    }

    return {
        listServerNames() {
            return getObjectTypedKeys(state.servers);
        },
        /** Adds the remote MCP server at `serverUrl`, signed out, once it finds how to sign in. */
        async addServer({
            serverName,
            serverUrl,
        }: Readonly<{serverName: string; serverUrl: string}>) {
            if (!/^[\w-]+$/.test(serverName)) {
                throw new Error('Name it with only letters, digits, - and _.');
            } else if (state.servers[serverName] || serverName === agentToolServerName) {
                throw new Error(`An MCP server named ${serverName} already exists.`);
            }
            const found = await discoverMcpServer(serverUrl);
            await saveServers({
                ...state.servers,
                [serverName]: {
                    ...found,
                    serverUrl,
                    login: undefined,
                },
            });
        },
        async removeServer(serverName: string) {
            findServer(serverName);
            state.signIns.forEach((signIn, signInState) => {
                if (signIn.serverName === serverName) {
                    clearTimeout(signIn.expiryTimer);
                    state.signIns.delete(signInState);
                }
            });
            closeIdleCallbackServers();
            state.statuses.delete(serverName);
            resumeAtByServerName.delete(serverName);
            await saveServers(
                omitObjectKeys(state.servers, [
                    serverName,
                ]),
            );
        },
        /**
         * `control` with the hub's servers signing in and turning on and off through the hub
         * instead. Lists every hub server, even when `control` is unset or leaves one out.
         */
        wrapMcpControl(control: McpControl | undefined): McpControl {
            function isHubServer(serverName: string) {
                return !!state.servers[serverName];
            }

            function findControl() {
                return assertWrap.isDefined(
                    control,
                    "Agent Storm can't manage this provider's own MCP servers.",
                );
            }

            /**
             * The session only sees a hub server change once it reconnects. Claude Code fails the
             * reconnect of a server the change turned off or signed out, which the list then shows
             * as such.
             */
            async function reconnect(serverName: string) {
                await control?.reconnectServer(serverName).catch(() => undefined);
            }

            return {
                async listServers() {
                    const reported = (await control?.listServers()) || [];
                    const unreportedNames = new Set(getObjectTypedKeys(state.servers));
                    const servers = [
                        ...reported,
                    ];
                    reported.forEach((server, index) => {
                        if (isHubServer(server.name)) {
                            unreportedNames.delete(server.name);
                            servers[index] = describeServer(server.name, server);
                        }
                    });
                    unreportedNames.forEach((serverName) => {
                        servers.push(describeServer(serverName, undefined));
                    });
                    return servers;
                },
                async setServerEnabled({serverName, isEnabled}) {
                    if (!isHubServer(serverName)) {
                        await findControl().setServerEnabled({
                            serverName,
                            isEnabled,
                        });
                        return;
                    }
                    await updateServer({
                        serverName,
                        update: {
                            isDisabled: !isEnabled,
                        },
                    });
                    await reconnect(serverName);
                },
                async reconnectServer(serverName) {
                    const server = state.servers[serverName];
                    if (server) {
                        serverConnections.delete(server);
                    }
                    await control?.reconnectServer(serverName);
                },
                async signIn(serverName) {
                    return isHubServer(serverName)
                        ? await signIn({
                              serverName,
                              async onSignedIn() {
                                  /** Covers a server added since the session started. */
                                  await control?.loadNewServers?.();
                                  await reconnect(serverName);
                              },
                          })
                        : await findControl().signIn(serverName);
                },
                async signOut(serverName) {
                    if (!isHubServer(serverName)) {
                        await findControl().signOut(serverName);
                        return;
                    }
                    await updateServer({
                        serverName,
                        update: {
                            login: undefined,
                        },
                    });
                    await reconnect(serverName);
                },
                async submitSignInCallbackUrl({serverName, callbackUrl}) {
                    await (isHubServer(serverName)
                        ? finishSignIn(callbackUrl)
                        : findControl().submitSignInCallbackUrl({
                              serverName,
                              callbackUrl,
                          }));
                },
                loadNewServers: control?.loadNewServers,
            };
        },
        /**
         * Sends `request` on to the server with its login, refreshing the login once when the
         * server rejects it. Answers 401 while signed out, 403 while turned off, and 429 before a
         * server's retry deadline.
         */
        async proxy({
            serverName,
            request,
            response,
        }: Readonly<{
            serverName: string;
            request: IncomingMessage;
            response: ServerResponse;
        }>) {
            const server = state.servers[serverName];
            if (!server || server.isDisabled) {
                response.writeHead(server ? 403 : 404).end();
                return;
            }
            const rateLimitHeaders = server.login && readRateLimitHeaders(serverName);
            if (rateLimitHeaders) {
                response.writeHead(HttpStatus.TooManyRequests, rateLimitHeaders).end();
                return;
            }
            /** Other methods, such as a GET for server events, can fail without the server failing. */
            const isStatusRecorded = request.method === 'POST';
            const connection = getOrSetFromMap(serverConnections, server, () => {
                return {
                    retryAt: 0,
                };
            });
            if (connection.retryAt > Date.now()) {
                response.writeHead(502).end();
                return;
            }
            const body = Buffer.concat(await request.toArray());
            const abortController = new AbortController();
            response.on('close', () => {
                abortController.abort();
            });
            async function send({url, accessToken}: Readonly<{url: string; accessToken: string}>) {
                const rateLimitHeaders = readRateLimitHeaders(serverName);
                if (rateLimitHeaders) {
                    return new Response(null, {
                        status: HttpStatus.TooManyRequests,
                        headers: rateLimitHeaders,
                    });
                }
                const upstream = await fetch(url, {
                    method: request.method || 'GET',
                    headers: {
                        ...typedObjectFromEntries(
                            forwardedRequestHeaders.flatMap((name) => {
                                const value = request.headers[name];
                                return check.isString(value)
                                    ? [
                                          [
                                              name,
                                              value,
                                          ] as const,
                                      ]
                                    : [];
                            }),
                        ),
                        authorization: `Bearer ${accessToken}`,
                    },
                    /** `fetch` takes `null` for no body. */
                    body: body.length ? body : null,
                    signal: abortController.signal,
                }).catch((error: unknown) => {
                    throw new McpTransportError(error);
                });
                if (
                    upstream.status === HttpStatus.TooManyRequests &&
                    state.servers[serverName]?.serverUrl === url
                ) {
                    resumeAtByServerName.set(
                        serverName,
                        Math.max(
                            resumeAtByServerName.get(serverName) ?? 0,
                            readRetryAfterResumeAtMs(upstream.headers.get('retry-after')) ??
                                Date.now() + defaultRetryDelay.milliseconds,
                        ),
                    );
                }
                connection.retryAt = 0;
                return upstream;
            }
            try {
                const accessToken = await readAccessToken(serverName);
                const firstResponse = accessToken
                    ? await send({
                          url: server.serverUrl,
                          accessToken,
                      })
                    : undefined;
                const currentAccessToken = state.servers[serverName]?.login?.accessToken;
                /** Another request may have refreshed the login while this one was rejected. */
                const retryAccessToken =
                    firstResponse?.status === 401
                        ? currentAccessToken && currentAccessToken !== accessToken
                            ? currentAccessToken
                            : await refresh(serverName)
                        : undefined;
                if (retryAccessToken) {
                    await firstResponse?.body?.cancel();
                }
                const upstream = retryAccessToken
                    ? await send({
                          url: server.serverUrl,
                          accessToken: retryAccessToken,
                      })
                    : firstResponse;
                if (!upstream) {
                    response.writeHead(401).end();
                    return;
                } else if (abortController.signal.aborted) {
                    /**
                     * The caller left while the login refreshed. Piping the body the abort already
                     * errored rejects on the closed response first, and `Readable.fromWeb` then
                     * emits the abort as an unhandled `error`, which crashes the server.
                     */
                    return;
                }
                if (isStatusRecorded) {
                    state.statuses.set(
                        serverName,
                        upstream.ok
                            ? {
                                  state: McpServerState.Connected,
                                  error: '',
                              }
                            : {
                                  state: McpServerState.Failed,
                                  error: `It answered HTTP ${upstream.status}.`,
                              },
                    );
                }
                response.writeHead(
                    upstream.status,
                    typedObjectFromEntries(
                        forwardedResponseHeaders.flatMap((name) => {
                            const value = upstream.headers.get(name);
                            return value == undefined
                                ? []
                                : [
                                      [
                                          name,
                                          value,
                                      ] as const,
                                  ];
                        }),
                    ),
                );
                if (upstream.body) {
                    await pipeline(
                        Readable.fromWeb(
                            upstream.body satisfies globalThis.ReadableStream as ReadableStream,
                        ),
                        response,
                    );
                } else {
                    response.end();
                }
            } catch (error) {
                if (abortController.signal.aborted) {
                    return;
                }
                if (error instanceof McpTransportError) {
                    const now = Date.now();
                    if (connection.retryAt > now) {
                        response.writeHead(502).end();
                        return;
                    }
                    connection.retryAt = now + defaultRetryDelay.milliseconds;
                }
                log.warning(
                    `Reaching the MCP server ${serverName} failed: ${extractErrorMessage(error)}`,
                );
                if (isStatusRecorded) {
                    state.statuses.set(serverName, {
                        state: McpServerState.Failed,
                        error: extractErrorMessage(error),
                    });
                }
                if (response.headersSent) {
                    response.destroy();
                } else {
                    response.writeHead(502).end();
                }
            }
        },
        stop() {
            state.signIns.forEach(({expiryTimer}) => clearTimeout(expiryTimer));
            state.signIns.clear();
            closeIdleCallbackServers();
        },
    };
}
