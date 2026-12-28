// cspell:words dont
import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries, shellQuote, type SelectFrom} from '@augment-vir/common';
import {BotAiProvider, type BotAi} from './bot-ai.js';
import {type BotExecute} from './bot-definition.js';

/**
 * How each provider's CLI and chat invoke a skill, given its name and arguments.
 *
 * @category Internal
 */
export const skillInvocations: Readonly<Record<BotAiProvider, (skill: string) => string>> = {
    [BotAiProvider.Claude](skill) {
        return `/${skill}`;
    },
    [BotAiProvider.Codex](skill) {
        return `$${skill}`;
    },
};

/**
 * The message an AI run starts with: the prompt, or the skill invocation.
 *
 * @category Internal
 */
export function createAiText({
    execute,
    provider,
}: Readonly<{
    execute: Readonly<SelectFrom<BotExecute, {prompt: true; skill: true}>>;
    provider: BotAiProvider;
}>) {
    return execute.prompt || skillInvocations[provider](execute.skill || '');
}

/** A Codex config key that needs no quotes, which `--config`'s dotted path requires. */
const codexBareKeyPattern = /^[a-zA-Z0-9_-]+$/;

/**
 * One MCP server as a Codex `--config` override. JSON strings are valid TOML strings, so values and
 * the env's keys are JSON encoded.
 */
function toCodexMcpServerConfig({
    name,
    server,
}: Readonly<{
    name: string;
    server: NonNullable<BotExecute['mcpServers']>[string];
}>) {
    assert.matches(
        name,
        codexBareKeyPattern,
        `MCP server name '${name}' may only hold letters, digits, dashes, and underscores for Codex.`,
    );
    const fields = [
        `command=${JSON.stringify(server.command)}`,
        `args=[${server.args.map((arg) => JSON.stringify(arg)).join(',')}]`,
        ...(server.env
            ? [
                  `env={${getObjectTypedEntries(server.env)
                      .map(
                          ([
                              key,
                              value,
                          ]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`,
                      )
                      .join(',')}}`,
              ]
            : []),
    ];
    return `mcp_servers.${name}={${fields.join(',')}}`;
}

const commandBuilders: Readonly<
    Record<
        BotAiProvider,
        (
            params: Readonly<{
                execute: BotExecute;
                ai: BotAi;
            }>,
        ) => string[]
    >
> = {
    [BotAiProvider.Claude]({execute, ai}) {
        return [
            'claude',
            '--print',
            '--model',
            ai.model,
            ...(ai.effort
                ? [
                      '--effort',
                      ai.effort,
                  ]
                : []),
            '--permission-mode',
            'dontAsk',
            ...(execute.mcpServers
                ? [
                      '--mcp-config',
                      JSON.stringify({
                          mcpServers: execute.mcpServers,
                      }),
                      '--strict-mcp-config',
                  ]
                : []),
            ...(execute.additionalDirectories?.length
                ? [
                      '--add-dir',
                      ...execute.additionalDirectories,
                  ]
                : []),
            ...(execute.allowedTools?.length
                ? [
                      '--allowedTools',
                      ...execute.allowedTools,
                  ]
                : []),
            ...(execute.disallowedTools?.length
                ? [
                      '--disallowedTools',
                      ...execute.disallowedTools,
                  ]
                : []),
            /** The tool lists are variadic, so without this they swallow the prompt. */
            '--',
            createAiText({
                execute,
                provider: BotAiProvider.Claude,
            }),
        ];
    },
    /** Codex has no per-tool allowlist, so `allowedTools` and `disallowedTools` are left out. */
    [BotAiProvider.Codex]({execute, ai}) {
        return [
            'codex',
            'exec',
            '--model',
            ai.model,
            ...(ai.effort
                ? [
                      '--config',
                      `model_reasoning_effort="${ai.effort}"`,
                  ]
                : []),
            ...(execute.additionalDirectories || []).flatMap((directory) => {
                return [
                    '--add-dir',
                    directory,
                ];
            }),
            ...getObjectTypedEntries(execute.mcpServers || {}).flatMap(
                ([
                    name,
                    server,
                ]) => {
                    return [
                        '--config',
                        toCodexMcpServerConfig({
                            name,
                            server,
                        }),
                    ];
                },
            ),
            createAiText({
                execute,
                provider: BotAiProvider.Codex,
            }),
        ];
    },
};

/**
 * The shell command that runs `execute` once through the provider's CLI, without Agent Storm.
 *
 * @category Internal
 */
export function createAiCommand(
    params: Readonly<{
        execute: BotExecute;
        ai: BotAi;
    }>,
) {
    return commandBuilders[params.ai.provider](params).map(shellQuote).join(' ');
}
