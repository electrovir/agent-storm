import {assert} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ArgValueType, FlagRequirement} from 'cli-vir';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {BotAiProvider} from './bot-ai.js';
import {defineBot} from './bot-definition.js';
import {listBots, loadAgentStormConfig, loadBot, toBotListEntry} from './load-config.js';

const botModule = `export default {
    description: 'Says hi.',
    interval: {minutes: 5},
    models: {main: {ai: {provider: 'claude', model: 'claude-haiku-5'}}},
    execute: {prompt: 'Say hi.'},
};
`;

async function withRepo(
    files: Readonly<Record<string, string>>,
    callback: (directory: string) => Promise<void>,
) {
    const directory = await mkdtemp(join(tmpdir(), 'agent-storm-bot-test-'));
    try {
        await Promise.all(
            Object.entries(files).map(
                async ([
                    name,
                    contents,
                ]) => {
                    await mkdir(dirname(join(directory, name)), {
                        recursive: true,
                    });
                    await writeFile(join(directory, name), contents);
                },
            ),
        );
        await callback(directory);
    } finally {
        await rm(directory, {
            recursive: true,
            force: true,
        });
    }
}

describe(loadAgentStormConfig.name, () => {
    it('loads a JSON config whose bots are module paths', async () => {
        await withRepo(
            {
                '.agent-storm/agent-storm.config.json': JSON.stringify({
                    bots: {
                        hello: '../hello.bot.ts',
                        missing: '../missing.bot.ts',
                    },
                }),
                'hello.bot.ts': botModule,
            },
            async (directory) => {
                const loaded = await loadAgentStormConfig(directory);
                const bot = await loadBot({
                    ...loaded,
                    name: 'hello',
                });
                const listed = await listBots({
                    ...loaded,
                    agentStormCheckoutPath: undefined,
                });
                assert.deepEquals(
                    {
                        description: bot.description,
                        names: listed.bots.map((entry) => entry.name),
                        errors: listed.bots.map((entry) => !!entry.error),
                    },
                    {
                        description: 'Says hi.',
                        names: [
                            'hello',
                            'missing',
                        ],
                        errors: [
                            false,
                            true,
                        ],
                    },
                );
            },
        );
    });
    it('loads a TS config with an inline bot', async () => {
        await withRepo(
            {
                'package.json': JSON.stringify({
                    type: 'module',
                }),
                '.agent-storm/agent-storm.config.ts': `export default {bots: {inline: ${botModule.replace('export default ', '').replace(/;\n$/, '')}}};\n`,
            },
            async (directory) => {
                const bot = await loadBot({
                    ...(await loadAgentStormConfig(directory)),
                    name: 'inline',
                });
                assert.strictEquals(bot.description, 'Says hi.');
            },
        );
    });
    it('leaves out a bot whose isAvailable is false', async () => {
        await withRepo(
            {
                '.agent-storm/agent-storm.config.json': JSON.stringify({
                    bots: {
                        hello: '../hello.bot.ts',
                        'app-only': '../app-only.bot.ts',
                    },
                }),
                'hello.bot.ts': botModule,
                'app-only.bot.ts': botModule.replace(
                    'execute:',
                    "isAvailable: ({agentStormCheckoutPath}) => agentStormCheckoutPath === '/app',\n    execute:",
                ),
            },
            async (directory) => {
                const loaded = await loadAgentStormConfig(directory);
                async function listNames(agentStormCheckoutPath: string | undefined) {
                    const listed = await listBots({
                        ...loaded,
                        agentStormCheckoutPath,
                    });
                    return listed.bots.map((entry) => entry.name);
                }
                assert.deepEquals(
                    {
                        inApp: await listNames('/app'),
                        inRelease: await listNames(undefined),
                    },
                    {
                        inApp: [
                            'hello',
                            'app-only',
                        ],
                        inRelease: [
                            'hello',
                        ],
                    },
                );
            },
        );
    });
    it('lists no bots from a config of only folder settings', async () => {
        await withRepo(
            {
                '.agent-storm/agent-storm.config.json': JSON.stringify({
                    postWorktreeCmd: 'npm ci',
                }),
            },
            async (directory) => {
                assert.deepEquals(
                    await listBots({
                        ...(await loadAgentStormConfig(directory)),
                        agentStormCheckoutPath: undefined,
                    }),
                    {
                        bots: [],
                    },
                );
            },
        );
    });
    it('rejects a bot name with spaces', async () => {
        await withRepo(
            {
                '.agent-storm/agent-storm.config.json': JSON.stringify({
                    bots: {
                        'bad name': './x.ts',
                    },
                }),
            },
            async (directory) => {
                await assert.throws(loadAgentStormConfig(directory));
            },
        );
    });
});

describe(toBotListEntry.name, () => {
    it("lists a bot's models, and its flag args without positional ones", () => {
        const bot = defineBot({
            description: 'Answers questions.',
            models: {
                replies: {
                    label: 'Slack replies',
                    ai: {
                        provider: BotAiProvider.Claude,
                        model: 'claude-haiku-5',
                    },
                },
                worktrees: {
                    ai: {
                        provider: BotAiProvider.Claude,
                        model: 'claude-opus-5-5',
                    },
                },
            },
            args: {
                folder: {
                    flag: true,
                    required: true,
                    description: 'Where the questions go.',
                },
                limit: {
                    flag: true,
                    type: ArgValueType.Number,
                },
                verbose: {
                    flag: {
                        valueRequirement: FlagRequirement.Blocked,
                    },
                },
                strict: {
                    flag: {
                        valueRequirement: FlagRequirement.Required,
                    },
                    type: ArgValueType.Boolean,
                },
                mode: {
                    flag: true,
                    type: [
                        'fast',
                        'slow',
                    ],
                },
                target: {
                    position: 0,
                },
            },
            execute: {
                prompt: 'Answer.',
            },
        });
        assert.deepEquals(
            selectFrom(
                toBotListEntry({
                    name: 'questions',
                    bot,
                }),
                {
                    ai: true,
                    models: true,
                },
            ),
            {
                ai: {
                    provider: BotAiProvider.Claude,
                    model: 'claude-haiku-5',
                },
                models: [
                    {
                        name: 'replies',
                        label: 'Slack replies',
                        ai: {
                            provider: BotAiProvider.Claude,
                            model: 'claude-haiku-5',
                        },
                    },
                    {
                        name: 'worktrees',
                        ai: {
                            provider: BotAiProvider.Claude,
                            model: 'claude-opus-5-5',
                        },
                    },
                ],
            },
        );
        assert.deepEquals(
            toBotListEntry({
                name: 'questions',
                bot,
            }).args,
            [
                {
                    name: 'folder',
                    description: 'Where the questions go.',
                    isRequired: true,
                    type: ArgValueType.String,
                    choices: undefined,
                },
                {
                    name: 'limit',
                    description: '',
                    isRequired: false,
                    type: ArgValueType.Number,
                    choices: undefined,
                },
                {
                    name: 'verbose',
                    description: '',
                    isRequired: false,
                    type: ArgValueType.Boolean,
                    choices: undefined,
                },
                {
                    name: 'strict',
                    description: '',
                    isRequired: false,
                    type: ArgValueType.String,
                    choices: [
                        'true',
                        'false',
                    ],
                },
                {
                    name: 'mode',
                    description: '',
                    isRequired: false,
                    type: ArgValueType.String,
                    choices: [
                        'fast',
                        'slow',
                    ],
                },
            ],
        );
    });
});
