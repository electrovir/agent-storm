import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ComposerCommandKind, ComposerCommandSource} from '../../build-api.js';
import {
    classifyClaudeCommands,
    dispatchClaudeSkillMentions,
    readClaudeCommandOrigins,
} from './claude-commands.js';

async function writeFiles(root: string, files: ReadonlyArray<string>) {
    await Promise.all(
        files.map(async (file) => {
            await mkdir(join(root, file, '..'), {
                recursive: true,
            });
            await writeFile(join(root, file), '');
        }),
    );
}

describe(readClaudeCommandOrigins.name, () => {
    it('finds skills and commands in each place Claude Code reads them from', async () => {
        const home = await mkdtemp(join(tmpdir(), 'claude-commands-'));
        try {
            const configDir = join(home, '.claude');
            const pluginDir = join(home, 'plugin-install');
            await writeFiles(home, [
                'repo/.claude/skills/deploy/SKILL.md',
                'repo/.claude/skills/not-a-skill/notes.md',
                'repo/.claude/commands/tools/lint.md',
                '.claude/skills/review/SKILL.md',
                '.claude/commands/standup.md',
                '.claude/skills/synced/account-id/pdf/SKILL.md',
                'plugin-install/skills/digest/SKILL.md',
                'plugin-install/commands/post.md',
                '.claude/plugins/installed_plugins.json',
                'agent-storm-skills/open-pr/SKILL.md',
            ]);
            await writeFile(
                join(configDir, 'plugins', 'installed_plugins.json'),
                JSON.stringify({
                    version: 2,
                    plugins: {
                        'slack@market': [
                            {
                                scope: 'user',
                                installPath: pluginDir,
                            },
                        ],
                    },
                }),
            );

            assert.deepEquals(
                await readClaudeCommandOrigins({
                    cwd: join(home, 'repo'),
                    configDir,
                    home,
                    agentStormSkillsDir: join(home, 'agent-storm-skills'),
                }),
                {
                    repoSkills: [
                        'deploy',
                    ],
                    repoCommands: [
                        'tools:lint',
                        'lint',
                    ],
                    personalSkills: [
                        'review',
                    ],
                    personalCommands: [
                        'standup',
                    ],
                    accountSkills: [
                        'pdf',
                    ],
                    pluginSkills: [
                        'slack:digest',
                    ],
                    pluginCommands: [
                        'slack:post',
                    ],
                    agentStormSkills: [
                        'agent-storm:open-pr',
                    ],
                },
            );
        } finally {
            await rm(home, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(classifyClaudeCommands.name, () => {
    const origins = {
        repoSkills: [
            'shared',
            'deploy',
        ],
        repoCommands: [],
        personalSkills: [
            'shared',
        ],
        personalCommands: [],
        accountSkills: [
            'deploy',
        ],
        pluginSkills: [],
        pluginCommands: [],
        agentStormSkills: [
            'agent-storm:open-pr',
        ],
    };

    it("prefers personal over repo and finds built-in, hidden synced, and Agent Storm's own skills", () => {
        assert.deepEquals(
            classifyClaudeCommands({
                commands: [
                    {
                        name: 'compact',
                        description: '',
                        argumentHint: '',
                        builtin: true,
                    },
                    {
                        name: 'code-review',
                        description: '',
                        argumentHint: '',
                        builtin: true,
                    },
                    {
                        name: 'shared',
                        description: '',
                        argumentHint: '',
                    },
                    {
                        name: 'anthropic-skills:deploy',
                        description: '',
                        argumentHint: '',
                    },
                    {
                        name: 'agent-storm:open-pr',
                        description: '',
                        argumentHint: '',
                    },
                    {
                        name: '__remote-workflow',
                        description: '',
                        argumentHint: '',
                        builtin: true,
                    },
                ],
                skillNames: [
                    'code-review',
                    'shared',
                ],
                origins,
            }).map((command) => {
                return [
                    command.name,
                    command.kind,
                    command.source,
                ];
            }),
            [
                [
                    'compact',
                    ComposerCommandKind.Command,
                    ComposerCommandSource.BuiltIn,
                ],
                [
                    'code-review',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.BuiltIn,
                ],
                [
                    'shared',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.Personal,
                ],
                [
                    'anthropic-skills:deploy',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.Synced,
                ],
                [
                    'agent-storm:open-pr',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.AgentStorm,
                ],
            ],
        );
    });
});

describe(dispatchClaudeSkillMentions.name, () => {
    const commandNames = [
        'review',
        'deploy',
    ];

    it('leaves mentions after the start of the message as plain text', () => {
        assert.strictEquals(
            dispatchClaudeSkillMentions({
                text: 'you ran $review wrong, then $deploy too',
                commandNames,
                mentionsFrom: 0,
            }),
            'you ran /review wrong, then /deploy too',
        );
    });

    it('runs a mention that opens the user text after earlier context', () => {
        const context = 'Earlier messages.\n\n';
        assert.deepEquals(
            dispatchClaudeSkillMentions({
                text: `${context} $review then $deploy`,
                commandNames,
                mentionsFrom: context.length,
            }),
            [
                {
                    type: 'text',
                    text: 'Earlier messages.',
                },
                {
                    type: 'text',
                    text: '/review then /deploy',
                },
            ],
        );
    });

    it('sends one block when the mention starts the message', () => {
        assert.deepEquals(
            dispatchClaudeSkillMentions({
                text: '$review the diff',
                commandNames,
                mentionsFrom: 0,
            }),
            [
                {
                    type: 'text',
                    text: '/review the diff',
                },
            ],
        );
    });

    it('leaves amounts, unknown names, and earlier context alone', () => {
        assert.strictEquals(
            dispatchClaudeSkillMentions({
                text: '$review costs $5 and $unknown',
                commandNames,
                mentionsFrom: 1,
            }),
            '$review costs $5 and $unknown',
        );
    });
});
