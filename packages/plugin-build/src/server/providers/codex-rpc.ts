import {startJsonRpcProcess} from './json-rpc-process.js';

/** A connection to a `codex app-server` process. */
export type CodexRpc = Awaited<ReturnType<typeof startCodexRpc>>;

/**
 * With `isAuthEphemeral`, a login made through the connection stays in that process, so an API key
 * doesn't replace the user's saved login.
 */
function createCodexArgs(isAuthEphemeral: boolean) {
    return [
        'app-server',
        ...(isAuthEphemeral
            ? [
                  '-c',
                  'cli_auth_credentials_store="ephemeral"',
              ]
            : []),
    ];
}

/**
 * Starts `codex app-server` in `cwd`, in the daemon when `processHost` is set, where it may already
 * be running from before this server restarted. Its messages leave out the `"jsonrpc"` field.
 */
export async function startCodexRpc({
    isAuthEphemeral,
    ...params
}: Readonly<
    Pick<
        Parameters<typeof startJsonRpcProcess>[0],
        'cwd' | 'env' | 'processHost' | 'onNotification' | 'onRequest' | 'onExit'
    > & {
        /** Keeps a login made through this connection out of the user's saved credentials. */
        isAuthEphemeral?: boolean | undefined;
    }
>) {
    return await startJsonRpcProcess({
        ...params,
        command: 'codex',
        args: createCodexArgs(!!isAuthEphemeral),
        label: 'Codex',
    });
}
