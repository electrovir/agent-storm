import {check} from '@augment-vir/assert';
import {
    arrayToObject,
    getObjectTypedEntries,
    getObjectTypedKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {
    assertValidShape,
    defineShape,
    nullableShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {parseUrl} from 'url-vir';
import {McpServerState} from '../../build-api.js';
import {
    agentToolServerName,
    agentToolTimeout,
    type AgentToolConnection,
} from '../agent-tool-server.js';
import {type CodexRpc} from './codex-rpc.js';
import {type McpControl} from './provider-session.js';

/** Codex's `runtimeStatus` for an MCP server. */
enum CodexMcpRuntimeStatus {
    NotStarted = 'notStarted',
    Starting = 'starting',
    Connected = 'connected',
    AuthenticationRequired = 'authenticationRequired',
    Failed = 'failed',
    Cancelled = 'cancelled',
    Disabled = 'disabled',
}

const codexMcpStates: Readonly<Record<CodexMcpRuntimeStatus, McpServerState>> = {
    [CodexMcpRuntimeStatus.NotStarted]: McpServerState.Pending,
    [CodexMcpRuntimeStatus.Starting]: McpServerState.Pending,
    [CodexMcpRuntimeStatus.Connected]: McpServerState.Connected,
    [CodexMcpRuntimeStatus.AuthenticationRequired]: McpServerState.NeedsAuth,
    [CodexMcpRuntimeStatus.Failed]: McpServerState.Failed,
    [CodexMcpRuntimeStatus.Cancelled]: McpServerState.Failed,
    [CodexMcpRuntimeStatus.Disabled]: McpServerState.Disabled,
};

const mcpStatusListShape = defineShape({
    data: [
        {
            name: '',
            /** `notLoggedIn` or `oAuth` for a server Codex signs in to with OAuth. */
            authStatus: nullableShape(''),
            runtimeStatus: nullableShape(''),
            tools: nullableShape(
                recordShape({
                    keys: '',
                    values: unknownShape(),
                }),
            ),
            toolsError: nullableShape(''),
        },
    ],
    nextCursor: nullableShape(''),
});

const oauthLoginResponseShape = defineShape({
    authorizationUrl: '',
});

type CodexMcpStatus = (typeof mcpStatusListShape.runtimeType)['data'][number];

/**
 * The `mcp_servers` entries of a Codex thread's config: the MCP hub's servers, then `mcpServers`,
 * then Agent Storm's own tools. A later entry replaces an earlier one, and any of them replaces a
 * server of the same name in Codex's `config.toml`.
 */
export function createCodexMcpConfig({
    agentTools,
    mcpServers,
}: Readonly<{
    agentTools: SelectFrom<AgentToolConnection, {url: true; token: true; readMcpHubUrls: true}>;
    mcpServers: Readonly<Record<string, unknown>>;
}>) {
    const authHeaders = {
        Authorization: `Bearer ${agentTools.token}`,
    };
    return {
        ...arrayToObject(
            getObjectTypedEntries(agentTools.readMcpHubUrls()),
            ([
                name,
                url,
            ]) => {
                return {
                    key: `mcp_servers.${name}`,
                    value: {
                        url,
                        http_headers: authHeaders,
                    },
                };
            },
        ),
        ...arrayToObject(
            getObjectTypedEntries(mcpServers),
            ([
                name,
                server,
            ]) => {
                return {
                    key: `mcp_servers.${name}`,
                    value: server,
                };
            },
        ),
        [`mcp_servers.${agentToolServerName}`]: {
            url: agentTools.url,
            http_headers: authHeaders,
            tool_timeout_sec: convertDuration(agentToolTimeout, {
                seconds: true,
            }).seconds,
        },
    };
}

/**
 * Hands Codex the localhost address its sign-in page redirected to, on this machine, once it is the
 * redirect, with the `state`, that the sign-in page at `authUrl` was told to send.
 */
async function finishCodexSignIn({
    authUrl,
    callbackUrl,
}: Readonly<{
    authUrl: string | undefined;
    callbackUrl: string;
}>) {
    const signInParams = new URLSearchParams(parseUrl(authUrl || '').search);
    const redirect = parseUrl(signInParams.get('redirect_uri') || '');
    const state = signInParams.get('state');
    const callback = parseUrl(callbackUrl);
    if (
        !redirect.origin ||
        !state ||
        callback.origin !== redirect.origin ||
        callback.pathname !== redirect.pathname ||
        new URLSearchParams(callback.search).get('state') !== state
    ) {
        throw new Error('Paste the localhost address the sign-in page ended on.');
    }
    const response = await fetch(callbackUrl);
    if (!response.ok) {
        throw new Error(`Codex answered the sign-in with HTTP ${response.status}.`);
    }
}

/**
 * Manages the MCP servers of the Codex thread `threadId`. Turning a server on or off writes
 * `enabled` in Codex's user `config.toml`, so it holds for every Codex thread.
 */
export function createCodexMcpControl({
    rpc,
    threadId,
}: Readonly<{
    rpc: Readonly<SelectFrom<CodexRpc, {request: true}>>;
    threadId: string;
}>): McpControl {
    /** Each server's last sign-in page, by server name. */
    const authUrls = new Map<string, string>();

    /** Recursive, so the return type can't be inferred. */
    async function readStatuses(cursor: string | undefined): Promise<CodexMcpStatus[]> {
        const response = await rpc.request('mcpServerStatus/list', {
            threadId,
            detail: 'toolsAndAuthOnly',
            cursor: cursor || null,
        });
        assertValidShape(response, mcpStatusListShape);
        return response.nextCursor
            ? [
                  ...response.data,
                  ...(await readStatuses(response.nextCursor)),
              ]
            : response.data;
    }

    async function reconnectServers() {
        await rpc.request('config/mcpServer/reload', undefined);
    }

    return {
        async listServers() {
            return (await readStatuses(undefined))
                .filter(({name}) => name !== agentToolServerName)
                .map((status) => {
                    return {
                        name: status.name,
                        state: check.isEnumValue(status.runtimeStatus, CodexMcpRuntimeStatus)
                            ? codexMcpStates[status.runtimeStatus]
                            : status.toolsError
                              ? McpServerState.Failed
                              : McpServerState.Pending,
                        error: status.toolsError || '',
                        scope: 'Codex',
                        toolCount: getObjectTypedKeys(status.tools || {}).length,
                        isSignInSupported:
                            status.authStatus === 'notLoggedIn' || status.authStatus === 'oAuth',
                        isRemovable: false,
                    };
                });
        },
        async setServerEnabled({serverName, isEnabled}) {
            await rpc.request('config/value/write', {
                keyPath: `mcp_servers.${serverName}.enabled`,
                value: isEnabled,
                mergeStrategy: 'upsert',
            });
            await reconnectServers();
        },
        reconnectServer: reconnectServers,
        async signIn(serverName) {
            const response = await rpc.request('mcpServer/oauth/login', {
                name: serverName,
                threadId,
            });
            assertValidShape(response, oauthLoginResponseShape);
            authUrls.set(serverName, response.authorizationUrl);
            return {
                authUrl: response.authorizationUrl,
                isCallbackExpected: true,
            };
        },
        /** Codex has no sign-out of its own, and its next sign-in replaces the login anyway. */
        async signOut() {},
        async submitSignInCallbackUrl({serverName, callbackUrl}) {
            await finishCodexSignIn({
                authUrl: authUrls.get(serverName),
                callbackUrl,
            });
        },
    };
}
