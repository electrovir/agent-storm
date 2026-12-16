import {type SelectFrom} from '@augment-vir/common';
import {AuthMethodKind, authMethodKinds} from '../../build-api.js';
import {startJsonRpcProcess} from './json-rpc-process.js';

/** A connection to a `codex app-server` process. */
export type CodexRpc = Awaited<ReturnType<typeof startCodexRpc>>;

/**
 * Holds the base URL of the relay a custom provider's auth method runs Codex against, beside the
 * custom provider's API key in the method's `envName`.
 */
export const customProviderUrlEnvName = 'AGENT_STORM_CUSTOM_PROVIDER_URL';

/** The name Codex knows the custom provider by. Codex's own provider names can't be replaced. */
const customModelProviderKey = 'agent-storm-custom';

/**
 * With `isAuthEphemeral`, a login made through the connection stays in that process, so an API key
 * doesn't replace the user's saved login. A custom provider's URL in `env` points Codex at it
 * instead of OpenAI, and keeps the user's saved login out of the process.
 */
function createCodexArgs({
    isAuthEphemeral,
    env,
}: Readonly<{
    isAuthEphemeral: boolean;
    env: Readonly<Record<string, string>> | undefined;
}>) {
    const customProviderUrl = env?.[customProviderUrlEnvName];
    return [
        'app-server',
        ...(isAuthEphemeral || customProviderUrl
            ? [
                  '-c',
                  'cli_auth_credentials_store="ephemeral"',
              ]
            : []),
        ...(customProviderUrl
            ? [
                  '-c',
                  `model_provider="${customModelProviderKey}"`,
                  '-c',
                  `model_providers.${customModelProviderKey}={name="Agent Storm custom provider", base_url=${JSON.stringify(customProviderUrl)}, env_key="${authMethodKinds[AuthMethodKind.CustomApiKey].envName}", wire_api="responses"}`,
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
    SelectFrom<
        Parameters<typeof startJsonRpcProcess>[0],
        {
            cwd: true;
            env: true;
            processHost: true;
            onNotification: true;
            onRequest: true;
            onExit: true;
        }
    > & {
        /** Keeps a login made through this connection out of the user's saved credentials. */
        isAuthEphemeral?: boolean | undefined;
    }
>) {
    return await startJsonRpcProcess({
        ...params,
        command: 'codex',
        args: createCodexArgs({
            isAuthEphemeral: !!isAuthEphemeral,
            env: params.env,
        }),
        label: 'Codex',
    });
}
