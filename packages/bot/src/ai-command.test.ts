// cspell:words dont
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createAiCommand, createAiText} from './ai-command.js';
import {BotAiEffort, BotAiProvider} from './bot-ai.js';

describe(createAiText.name, () => {
    it('invokes a skill the way each provider expects', () => {
        assert.deepEquals(
            [
                BotAiProvider.Claude,
                BotAiProvider.Codex,
            ].map((provider) => {
                return createAiText({
                    execute: {
                        skill: 'triage once',
                    },
                    provider,
                });
            }),
            [
                '/triage once',
                '$triage once',
            ],
        );
    });
});

describe(createAiCommand.name, () => {
    it('ends the tool lists before the prompt and quotes every argument', () => {
        assert.strictEquals(
            createAiCommand({
                execute: {
                    prompt: "Fix the bot's tests.",
                    allowedTools: [
                        'Read',
                        'Edit',
                    ],
                },
                ai: {
                    provider: BotAiProvider.Claude,
                    model: 'claude-haiku-5',
                    effort: BotAiEffort.Low,
                },
            }),
            String.raw`'claude' '--print' '--model' 'claude-haiku-5' '--effort' 'low' '--permission-mode' 'dontAsk' '--allowedTools' 'Read' 'Edit' '--' 'Fix the bot'\''s tests.'`,
        );
    });
    it('passes effort to Codex as config', () => {
        assert.strictEquals(
            createAiCommand({
                execute: {
                    skill: 'triage',
                },
                ai: {
                    provider: BotAiProvider.Codex,
                    model: 'gpt-6-luna',
                    effort: BotAiEffort.Max,
                },
            }),
            `'codex' 'exec' '--model' 'gpt-6-luna' '--config' 'model_reasoning_effort="max"' '$triage'`,
        );
    });
    it('passes MCP servers to Codex as config', () => {
        assert.strictEquals(
            createAiCommand({
                execute: {
                    prompt: 'hi',
                    mcpServers: {
                        'slack-proxy': {
                            command: 'node',
                            args: [
                                'proxy.js',
                                'say "hi"',
                            ],
                            env: {
                                PORT: '8080',
                            },
                        },
                    },
                },
                ai: {
                    provider: BotAiProvider.Codex,
                    model: 'gpt-6-luna',
                },
            }),
            String.raw`'codex' 'exec' '--model' 'gpt-6-luna' '--config' 'mcp_servers.slack-proxy={command="node",args=["proxy.js","say \"hi\""],env={"PORT"="8080"}}' 'hi'`,
        );
    });
    it('leaves tool lists out for Codex and passes its extra directories', () => {
        assert.strictEquals(
            createAiCommand({
                execute: {
                    prompt: 'hi',
                    allowedTools: [
                        'Read',
                    ],
                    disallowedTools: [
                        'Bash(rm *)',
                    ],
                    additionalDirectories: [
                        '/tmp/scratch',
                    ],
                },
                ai: {
                    provider: BotAiProvider.Codex,
                    model: 'gpt-6-luna',
                },
            }),
            "'codex' 'exec' '--model' 'gpt-6-luna' '--add-dir' '/tmp/scratch' 'hi'",
        );
    });
});
