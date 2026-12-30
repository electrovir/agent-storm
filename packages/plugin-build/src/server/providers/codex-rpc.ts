import {extractErrorMessage, log, pickObjectKeys, type SelectFrom} from '@augment-vir/common';
import {runCommand, writeFileAtomically} from 'agent-storm-util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {AuthMethodKind, authMethodKinds} from '../../build-api.js';
import {jsonObjectShape} from '../custom-provider-store.js';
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

const modelCatalogShape = defineShape({
    models: [
        jsonObjectShape,
    ],
});

/** The fields Codex rejects a model catalog entry without. */
const requiredModelFields = [
    'display_name',
    'supported_reasoning_levels',
    'shell_type',
    'visibility',
    'supported_in_api',
    'priority',
    'support_verbosity',
    'truncation_policy',
    'experimental_supported_tools',
    'base_instructions',
];

/**
 * Writes the model catalog a custom provider's Codex runs with, and returns its path. Undefined
 * when Codex bundles no model to copy or rejects the catalog.
 *
 * Codex sends every MCP tool's definition in every request to a model missing from its catalog, as
 * every custom provider model is, and one large MCP server can fill most of a model's context. The
 * entry turns on tool search, which defers those definitions until the model searches for them. Its
 * empty slug matches every model. It copies the bundled model that searches without code mode,
 * since code mode's `exec` tool needs a tool type only OpenAI's API accepts.
 */
async function writeCustomProviderModelCatalog() {
    try {
        const {stdout} = await runCommand(
            'codex',
            [
                'debug',
                'models',
                '--bundled',
            ],
            {
                timeout: {
                    seconds: 10,
                },
                /** The bundled catalog is about 1 MB, the size of `execFile`'s default buffer. */
                maxBuffer: 64 * 1024 * 1024,
            },
        );
        const bundledModel = parseJsonWithShape(stdout, modelCatalogShape).models.find(
            (model) => model.tool_mode == undefined && model.supports_search_tool === true,
        );
        if (!bundledModel) {
            throw new Error('Codex bundles no model that searches for tools without code mode.');
        }
        const path = join(tmpdir(), 'agent-storm-custom-provider-models.json');
        await writeFileAtomically({
            path,
            contents: JSON.stringify({
                models: [
                    {
                        ...pickObjectKeys(bundledModel, requiredModelFields),
                        slug: '',
                        supports_search_tool: true,
                    },
                ],
            }),
        });
        /** Codex won't start with a catalog that lacks a field it requires. */
        await runCommand(
            'codex',
            [
                'debug',
                'models',
                '-c',
                `model_catalog_json=${JSON.stringify(path)}`,
            ],
            {
                timeout: {
                    seconds: 10,
                },
            },
        );
        return path;
    } catch (error) {
        log.warning(
            `Custom providers will get every MCP tool in every request: ${extractErrorMessage(error)}`,
        );
        return undefined;
    }
}

/**
 * With `isAuthEphemeral`, a login made through the connection stays in that process, so an API key
 * doesn't replace the user's saved login. A custom provider's URL in `env` points Codex at it
 * instead of OpenAI, and keeps the user's saved login out of the process.
 */
function createCodexArgs({
    isAuthEphemeral,
    env,
    modelCatalogPath,
}: Readonly<{
    isAuthEphemeral: boolean;
    env: Readonly<Record<string, string>> | undefined;
    modelCatalogPath: string | undefined;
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
        ...(modelCatalogPath
            ? [
                  '-c',
                  `model_catalog_json=${JSON.stringify(modelCatalogPath)}`,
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
            modelCatalogPath: params.env?.[customProviderUrlEnvName]
                ? await writeCustomProviderModelCatalog()
                : undefined,
        }),
        label: 'Codex',
    });
}
