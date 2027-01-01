import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ComposerCommandKind, ComposerCommandSource} from '../../build-api.js';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'claude-commands-data-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {
    classifyClaudeCommands,
    dispatchClaudeSkillMentions,
    findHiddenRepoSkills,
    linkAgentsSkillsDirs,
    pointToHiddenRepoSkills,
    readClaudeCommandOrigins,
} = await import('./claude-commands.js');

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
                'repo/.agents/skills/publish/SKILL.md',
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
                        'publish',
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

describe(linkAgentsSkillsDirs.name, () => {
    it('links each .agents/skills folder above cwd as a .claude/skills folder, again without failing', async () => {
        const home = await mkdtemp(join(tmpdir(), 'claude-commands-'));
        try {
            await writeFiles(home, [
                'repo/.agents/skills/publish/SKILL.md',
                'repo/packages/app/.claude/skills/deploy/SKILL.md',
            ]);
            const cwd = join(home, 'repo', 'packages', 'app');
            await linkAgentsSkillsDirs({
                cwd,
                home,
            });
            const linkDirs = await linkAgentsSkillsDirs({
                cwd,
                home,
            });

            assert.deepEquals(linkDirs, [
                join(dataDir, 'claude-agents-skills', home, 'repo'),
            ]);
            assert.deepEquals(
                await Promise.all(
                    linkDirs.map((linkDir) => readdir(join(linkDir, '.claude', 'skills'))),
                ),
                [
                    [
                        'publish',
                    ],
                ],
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
            'shared',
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

    it("prefers personal over repo, adds the hidden repo copy, and finds built-in, hidden synced, and Agent Storm's own skills", () => {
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
                        description: 'Personal copy. (user)',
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
                skills: [
                    {
                        name: 'code-review',
                        description: '',
                        argumentHint: '',
                    },
                    {
                        name: 'shared',
                        description: 'Personal copy. (user)',
                        argumentHint: '',
                    },
                    {
                        name: 'shared',
                        description: 'Repo copy. (project)',
                        argumentHint: '<target>',
                    },
                ],
                origins,
            }).map((command) => {
                return [
                    command.name,
                    command.kind,
                    command.source,
                    command.argumentHint,
                ];
            }),
            [
                [
                    'compact',
                    ComposerCommandKind.Command,
                    ComposerCommandSource.BuiltIn,
                    '',
                ],
                [
                    'code-review',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.BuiltIn,
                    '',
                ],
                [
                    'shared',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.Personal,
                    '',
                ],
                [
                    'anthropic-skills:deploy',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.Synced,
                    '',
                ],
                [
                    'agent-storm:open-pr',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.AgentStorm,
                    '',
                ],
                [
                    'repo:shared',
                    ComposerCommandKind.Skill,
                    ComposerCommandSource.Repo,
                    '<target>',
                ],
            ],
        );
    });
});

describe(findHiddenRepoSkills.name, () => {
    it('finds the nearest repo copy of each skill a personal one hides', async () => {
        const home = await mkdtemp(join(tmpdir(), 'claude-hidden-skills-'));
        try {
            await writeFiles(home, [
                '.claude/skills/review/SKILL.md',
                'repo/.claude/skills/review/SKILL.md',
                'repo/.claude/skills/deploy/SKILL.md',
                'repo/package/.claude/skills/review/SKILL.md',
            ]);

            assert.deepEquals(
                await findHiddenRepoSkills({
                    cwd: join(home, 'repo', 'package'),
                    configDir: join(home, '.claude'),
                    home,
                }),
                [
                    {
                        name: 'review',
                        path: join(
                            home,
                            'repo',
                            'package',
                            '.claude',
                            'skills',
                            'review',
                            'SKILL.md',
                        ),
                    },
                ],
            );
        } finally {
            await rm(home, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(pointToHiddenRepoSkills.name, () => {
    const hiddenRepoSkills = [
        {
            name: 'review',
            path: '/repo/.claude/skills/review/SKILL.md',
        },
    ];

    it('points an opening mention and a later one at the skill file', () => {
        const context = 'Earlier messages.\n\n';
        assert.strictEquals(
            pointToHiddenRepoSkills({
                text: `${context}/repo:review the diff, like $repo:review did`,
                hiddenRepoSkills,
                mentionsFrom: context.length,
            }),
            `${context}Use the repo's \`review\` skill: read \`/repo/.claude/skills/review/SKILL.md\` and follow it. the diff, like the repo's \`review\` skill (\`/repo/.claude/skills/review/SKILL.md\`) did`,
        );
    });

    it('leaves earlier context and unknown names alone', () => {
        const context = 'Ran $repo:review. ';
        const text = `${context}then $repo:deploy`;
        assert.strictEquals(
            pointToHiddenRepoSkills({
                text,
                hiddenRepoSkills,
                mentionsFrom: context.length,
            }),
            text,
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
