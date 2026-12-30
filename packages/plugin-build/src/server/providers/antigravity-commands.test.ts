import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ComposerCommandKind, ComposerCommandSource} from '../../build-api.js';
import {
    classifyAntigravityCommands,
    dispatchAntigravitySkillMentions,
    parseSkillFrontmatter,
    readAntigravitySkills,
} from './antigravity-commands.js';

async function writeFileWithDirs({
    filePath,
    contents,
}: Readonly<{
    filePath: string;
    contents: string;
}>) {
    await mkdir(join(filePath, '..'), {
        recursive: true,
    });
    await writeFile(filePath, contents);
}

describe(parseSkillFrontmatter.name, () => {
    it('extracts single-line and quoted values', () => {
        assert.deepEquals(
            parseSkillFrontmatter(
                [
                    '---',
                    'name: "standup"',
                    "description: 'Summarize recent commits for standup.'",
                    '---',
                    '# Standup',
                ].join('\n'),
            ),
            {
                name: 'standup',
                description: 'Summarize recent commits for standup.',
            },
        );
    });

    it('extracts folded multiline descriptions', () => {
        assert.deepEquals(
            parseSkillFrontmatter(
                [
                    '---',
                    'name: agy-customizations',
                    'description: >-',
                    '  Comprehensive guide and reference',
                    '  for customizations.',
                    '---',
                ].join('\n'),
            ),
            {
                name: 'agy-customizations',
                description: 'Comprehensive guide and reference for customizations.',
            },
        );
    });

    it('returns empty strings when frontmatter is absent', () => {
        assert.deepEquals(parseSkillFrontmatter('# No frontmatter'), {
            name: '',
            description: '',
        });
    });
});

describe(readAntigravitySkills.name, () => {
    it('discovers repo, skills.json, claude fallback, personal, agent-storm, and builtin skills', async () => {
        const home = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-commands-')));
        try {
            const repoDir = join(home, 'repo');
            const subDir = join(repoDir, 'packages', 'app');
            const sharedHome = join(home, '.gemini');
            const agentStormSkillsDir = join(home, 'agent-storm-skills');
            const builtinSkillsDir = join(home, 'builtin-skills');

            await mkdir(join(repoDir, '.git'), {
                recursive: true,
            });
            await mkdir(subDir, {
                recursive: true,
            });

            await writeFileWithDirs({
                filePath: join(repoDir, '.agents', 'skills', 'deploy', 'SKILL.md'),
                contents: '---\nname: deploy\ndescription: Deploy the app.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, '.claude', 'skills', 'standup', 'SKILL.md'),
                contents: '---\nname: standup\ndescription: Daily standup notes.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, '.claude', 'skills', 'deploy', 'SKILL.md'),
                contents: '---\nname: deploy\ndescription: Claude deploy fallback.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, 'tools', 'skills', 'lint', 'SKILL.md'),
                contents: '---\nname: lint\ndescription: Run repo linter.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, 'tools', 'skills', 'skipped', 'SKILL.md'),
                contents: '---\nname: skipped\ndescription: Should be excluded.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, '.agents', 'skills.json'),
                contents: JSON.stringify({
                    entries: [
                        {
                            path: 'tools/skills',
                            exclude: ['skipped'],
                        },
                    ],
                }),
            });
            await writeFileWithDirs({
                filePath: join(sharedHome, 'config', 'skills', 'deploy', 'SKILL.md'),
                contents: '---\nname: deploy\ndescription: Personal deploy.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(sharedHome, 'antigravity-cli', 'skills', 'notes', 'SKILL.md'),
                contents: '---\nname: notes\ndescription: Personal notes.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(agentStormSkillsDir, 'open-pr', 'SKILL.md'),
                contents: '---\nname: open-pr\ndescription: Open a PR.\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(builtinSkillsDir, 'run-workflow', 'SKILL.md'),
                contents: '---\nname: run-workflow\ndescription: Run a workflow.\n---\n',
            });

            const skills = await readAntigravitySkills({
                cwd: subDir,
                home,
                sharedHome,
                builtinSkillsDir,
                agentStormSkillsDir,
            });

            assert.deepEquals(
                skills.map(({command}) => command),
                [
                    {
                        name: 'deploy',
                        description: 'Deploy the app.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.Repo,
                    },
                    {
                        name: 'lint',
                        description: 'Run repo linter.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.Repo,
                    },
                    {
                        name: 'standup',
                        description: 'Daily standup notes.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.Repo,
                    },
                    {
                        name: 'personal:deploy',
                        description: 'Personal deploy.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.Personal,
                    },
                    {
                        name: 'notes',
                        description: 'Personal notes.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.Personal,
                    },
                    {
                        name: 'open-pr',
                        description: 'Open a PR.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.AgentStorm,
                    },
                    {
                        name: 'run-workflow',
                        description: 'Run a workflow.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.BuiltIn,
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

    it('filters inherited skills by folder name, once for each time a config is inherited', async () => {
        const home = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-commands-')));
        try {
            const repoDir = join(home, 'repo');
            await mkdir(join(repoDir, '.git'), {
                recursive: true,
            });
            await writeFileWithDirs({
                filePath: join(repoDir, 'tools', 'foo-bar', 'SKILL.md'),
                contents: '---\nname: Foo Bar\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, 'tools', 'baz', 'SKILL.md'),
                contents: '---\nname: baz\n---\n',
            });
            await writeFileWithDirs({
                filePath: join(repoDir, 'shared.json'),
                contents: JSON.stringify({
                    entries: [
                        {
                            path: 'tools',
                        },
                    ],
                }),
            });
            await writeFileWithDirs({
                filePath: join(repoDir, '.agents', 'skills.json'),
                contents: JSON.stringify({
                    inherits: [
                        {
                            path: 'shared.json',
                            include_only: ['foo-bar'],
                        },
                        {
                            path: 'shared.json',
                            include_only: ['baz'],
                        },
                    ],
                }),
            });

            const skills = await readAntigravitySkills({
                cwd: repoDir,
                home,
                sharedHome: join(home, '.gemini'),
                builtinSkillsDir: undefined,
                agentStormSkillsDir: join(home, 'agent-storm-skills'),
            });

            assert.deepEquals(
                skills.map(({skillName}) => skillName),
                [
                    'Foo Bar',
                    'baz',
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

describe(classifyAntigravityCommands.name, () => {
    it('classifies discovered skills as Skill and keeps non-skill ACP entries as Command', () => {
        const result = classifyAntigravityCommands({
            availableCommands: [
                {
                    name: 'compact',
                    description: 'Compact conversation',
                },
                {
                    name: 'open-pr',
                    description: 'ACP description',
                    input: {
                        hint: '<branch>',
                    },
                },
            ],
            skills: [
                {
                    skillName: 'open-pr',
                    path: '/skills/open-pr/SKILL.md',
                    command: {
                        name: 'open-pr',
                        description: '',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.AgentStorm,
                    },
                },
                {
                    skillName: 'standup',
                    path: '/repo/.agents/skills/standup/SKILL.md',
                    command: {
                        name: 'standup',
                        description: 'Daily standup notes.',
                        argumentHint: '',
                        kind: ComposerCommandKind.Skill,
                        source: ComposerCommandSource.Repo,
                    },
                },
            ],
        });

        assert.deepEquals(result, [
            {
                name: 'open-pr',
                description: 'ACP description',
                argumentHint: '<branch>',
                kind: ComposerCommandKind.Skill,
                source: ComposerCommandSource.AgentStorm,
            },
            {
                name: 'standup',
                description: 'Daily standup notes.',
                argumentHint: '',
                kind: ComposerCommandKind.Skill,
                source: ComposerCommandSource.Repo,
            },
            {
                name: 'compact',
                description: 'Compact conversation',
                argumentHint: '',
                kind: ComposerCommandKind.Command,
                source: ComposerCommandSource.Other,
            },
        ]);
    });
});

describe(dispatchAntigravitySkillMentions.name, () => {
    const skills = [
        {
            skillName: 'standup',
            path: '/repo/.agents/skills/standup/SKILL.md',
            command: {
                name: 'standup',
                description: '',
                argumentHint: '',
                kind: ComposerCommandKind.Skill,
                source: ComposerCommandSource.Repo,
            },
        },
        {
            skillName: 'deploy',
            path: '/home/.gemini/config/skills/deploy/SKILL.md',
            command: {
                name: 'personal:deploy',
                description: '',
                argumentHint: '',
                kind: ComposerCommandKind.Skill,
                source: ComposerCommandSource.Personal,
            },
        },
    ];

    it('rewrites leading and inline skill mentions after mentionsFrom', () => {
        const context = 'Earlier $standup context\n\n';
        assert.strictEquals(
            dispatchAntigravitySkillMentions({
                text: `${context}$standup for yesterday, then $personal:deploy and $unknown`,
                skills,
                mentionsFrom: context.length,
            }),
            `${context}Use the \`standup\` skill: read \`/repo/.agents/skills/standup/SKILL.md\` and follow it. for yesterday, then the \`deploy\` skill (\`/home/.gemini/config/skills/deploy/SKILL.md\`) and $unknown`,
        );
    });
});
