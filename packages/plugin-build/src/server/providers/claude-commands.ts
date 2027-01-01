// cspell:word pingdotgg
import {type SlashCommand} from '@anthropic-ai/claude-agent-sdk';
import {awaitedFilter, getObjectTypedEntries, removeDuplicates} from '@augment-vir/common';
import {hasErrorCode, userDataDir} from 'agent-storm-util';
import {access, mkdir, readdir, readFile, symlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {defineShape, parseJsonWithShape, recordShape} from 'object-shape-tester';
import {ComposerCommandKind, ComposerCommandSource} from '../../build-api.js';
import {claudePluginName} from '../agent-storm-skills.js';

/** The names of the commands and skills found in each place Claude Code reads them from. */
export type ClaudeCommandOrigins = Readonly<{
    repoSkills: ReadonlyArray<string>;
    repoCommands: ReadonlyArray<string>;
    personalSkills: ReadonlyArray<string>;
    personalCommands: ReadonlyArray<string>;
    accountSkills: ReadonlyArray<string>;
    /** Qualified with the plugin's name, as `plugin:skill`. */
    pluginSkills: ReadonlyArray<string>;
    /** Qualified with the plugin's name, as `plugin:command`. */
    pluginCommands: ReadonlyArray<string>;
    /** Agent Storm's own skills, qualified like a plugin's. */
    agentStormSkills: ReadonlyArray<string>;
}>;

const installedPluginsShape = defineShape({
    plugins: recordShape({
        keys: '',
        values: [
            {
                installPath: '',
            },
        ],
    }),
});

async function readSkillNames(skillsDir: string) {
    const entries = await readdir(skillsDir).catch(() => []);
    const hasSkill = await Promise.all(
        entries.map(async (entry) => {
            return access(join(skillsDir, entry, 'SKILL.md')).then(
                () => true,
                () => false,
            );
        }),
    );
    return entries.filter((_entry, index) => hasSkill[index]);
}

/**
 * A command in a subfolder is listed under both its own name and its folder-qualified name
 * (`folder:name`), since Claude Code versions differ on which one they use.
 */
async function readCommandNames(commandsDir: string) {
    const files = await readdir(commandsDir, {
        recursive: true,
    }).catch(() => []);
    return files
        .filter((file) => file.endsWith('.md'))
        .flatMap((file) => {
            const parts = file.slice(0, -'.md'.length).split(/[/\\]/);
            return removeDuplicates([
                parts.join(':'),
                parts.at(-1) || '',
            ]);
        });
}

/**
 * `cwd` and each folder above it, stopping before the home folder. Recursive, so the return type
 * can't be inferred.
 */
function listRepoFolders({cwd, home}: Readonly<{cwd: string; home: string}>): string[] {
    const parent = dirname(cwd);
    return cwd === home || parent === cwd
        ? []
        : [
              cwd,
              ...listRepoFolders({
                  cwd: parent,
                  home,
              }),
          ];
}

/**
 * A repo folder's skills folders: Claude Code's own, and the `.agents/skills` that Codex and
 * Antigravity read, which Claude Code sees through {@link linkAgentsSkillsDirs}.
 */
function listSkillsDirs(folder: string) {
    return [
        join(folder, '.claude', 'skills'),
        join(folder, '.agents', 'skills'),
    ];
}

/**
 * Claude Code reads repo skills only from `.claude/skills`, but reads that folder in each
 * additional directory too. So each `.agents/skills` in `cwd` or a folder above it is linked in as
 * the `.claude/skills` of a folder of Agent Storm's, and those folders are returned for a session
 * to add as additional directories. Claude Code lists a skill it reaches both ways once.
 */
export async function linkAgentsSkillsDirs({cwd, home}: Readonly<{cwd: string; home: string}>) {
    const repoFolders = await awaitedFilter(
        listRepoFolders({
            cwd,
            home,
        }),
        (folder) => {
            return access(join(folder, '.agents', 'skills')).then(
                () => true,
                () => false,
            );
        },
    );
    return Promise.all(
        repoFolders.map(async (folder) => {
            const linkDir = join(userDataDir, 'claude-agents-skills', folder);
            await mkdir(join(linkDir, '.claude'), {
                recursive: true,
            });
            try {
                await symlink(
                    join(folder, '.agents', 'skills'),
                    join(linkDir, '.claude', 'skills'),
                );
            } catch (error) {
                /** The link's path names its target, so an existing link already points there. */
                if (!hasErrorCode(error, 'EEXIST')) {
                    throw error;
                }
            }
            return linkDir;
        }),
    );
}

/**
 * Finds where the commands and skills a Claude session in `cwd` can see are defined. `configDir` is
 * Claude Code's config folder, `~/.claude` unless `CLAUDE_CONFIG_DIR` moves it.
 */
export async function readClaudeCommandOrigins({
    cwd,
    configDir,
    home,
    agentStormSkillsDir,
}: Readonly<{
    cwd: string;
    configDir: string;
    home: string;
    agentStormSkillsDir: string;
}>): Promise<ClaudeCommandOrigins> {
    const repoFolders = listRepoFolders({
        cwd,
        home,
    });
    const syncedDir = join(configDir, 'skills', syncedSkillsFolder);
    const installedPlugins = await readFile(
        join(configDir, 'plugins', 'installed_plugins.json'),
        'utf8',
    )
        .then((contents) => {
            return parseJsonWithShape(contents, installedPluginsShape);
        })
        .catch(() => undefined);
    const pluginInstalls = getObjectTypedEntries(installedPlugins?.plugins || {}).flatMap(
        ([
            key,
            installs,
        ]) => {
            const pluginName = key.split('@')[0] || key;
            return installs.map((install) => {
                return {
                    pluginName,
                    installPath: install.installPath,
                };
            });
        },
    );
    const [
        repoSkills,
        repoCommands,
        personalSkills,
        personalCommands,
        accountSkills,
        pluginSkills,
        pluginCommands,
        agentStormSkills,
    ] = await Promise.all([
        Promise.all(
            repoFolders.flatMap(listSkillsDirs).map((skillsDir) => readSkillNames(skillsDir)),
        ),
        Promise.all(
            repoFolders.map((folder) => readCommandNames(join(folder, '.claude', 'commands'))),
        ),
        readSkillNames(join(configDir, 'skills')),
        readCommandNames(join(configDir, 'commands')),
        readdir(syncedDir)
            .catch(() => [])
            .then((accounts) => {
                return Promise.all(
                    accounts.map((account) => readSkillNames(join(syncedDir, account))),
                );
            }),
        Promise.all(
            pluginInstalls.map(async ({pluginName, installPath}) => {
                return (await readSkillNames(join(installPath, 'skills'))).map((name) => {
                    return `${pluginName}:${name}`;
                });
            }),
        ),
        Promise.all(
            pluginInstalls.map(async ({pluginName, installPath}) => {
                return (await readCommandNames(join(installPath, 'commands'))).map((name) => {
                    return `${pluginName}:${name}`;
                });
            }),
        ),
        readSkillNames(agentStormSkillsDir),
    ]);
    return {
        repoSkills: repoSkills.flat(),
        repoCommands: repoCommands.flat(),
        personalSkills,
        personalCommands,
        accountSkills: accountSkills.flat(),
        pluginSkills: pluginSkills.flat(),
        pluginCommands: pluginCommands.flat(),
        agentStormSkills: agentStormSkills.map((name) => `${claudePluginName}:${name}`),
    };
}

/**
 * The repo skills that a same-named personal skill hides: Claude Code runs the personal one for
 * `/name` and has no other name for the repo's copy. The nearest folder's copy wins.
 */
export async function findHiddenRepoSkills({
    cwd,
    configDir,
    home,
}: Readonly<{
    cwd: string;
    configDir: string;
    home: string;
}>) {
    const [
        personalSkills,
        repoSkills,
    ] = await Promise.all([
        readSkillNames(join(configDir, 'skills')),
        Promise.all(
            listRepoFolders({
                cwd,
                home,
            })
                .flatMap(listSkillsDirs)
                .map(async (skillsDir) => {
                    return (await readSkillNames(skillsDir)).map((name) => {
                        return {
                            name,
                            path: join(skillsDir, name, 'SKILL.md'),
                        };
                    });
                }),
        ),
    ]);
    return removeDuplicates(
        repoSkills.flat().filter(({name}) => personalSkills.includes(name)),
        ({name}) => name,
    );
}

/** The folder, inside a `skills` folder, that the account's skills are synced into. */
export const syncedSkillsFolder = 'synced';

/** Claude Code's config folder for this process. */
export function findClaudeConfigDir() {
    return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

/**
 * Claude Code marks only its own commands, so the rest are matched by name to the folders they're
 * defined in. Personal beats repo and a skill beats a command, the order Claude Code itself picks
 * between same-named definitions in. A repo skill shadowed by a personal one is listed as
 * `repo:name`.
 */
export function classifyClaudeCommands({
    commands,
    skills,
    origins,
}: Readonly<{
    commands: ReadonlyArray<Readonly<SlashCommand>>;
    /**
     * Every skill the session can run, as Claude Code's `reloadSkills` lists them, including the
     * hidden ones. Its own commands are marked the same whether they're commands or skills, so this
     * tells them apart.
     */
    skills: ReadonlyArray<Readonly<SlashCommand>>;
    origins: ClaudeCommandOrigins;
}>) {
    const hiddenRepoSkillNames = removeDuplicates(
        origins.repoSkills.filter((name) => origins.personalSkills.includes(name)),
    );
    const hiddenRepoSkills = hiddenRepoSkillNames.map((name) => {
        /**
         * `commands` carries only the listed copy, so the `reloadSkills` entry whose description
         * matches none of them is the hidden repo copy. Two copies with the same description leave
         * it unmatched.
         */
        const skill = skills.find((listed) => {
            return (
                listed.name === name &&
                !commands.some((command) => {
                    return command.name === name && command.description === listed.description;
                })
            );
        });
        return {
            name: `${ComposerCommandSource.Repo}:${name}`,
            description: skill?.description || '',
            argumentHint: skill?.argumentHint || '',
            kind: ComposerCommandKind.Skill,
            source: ComposerCommandSource.Repo,
        };
    });
    const listedCommands = commands
        .filter((command) => !command.name.startsWith('_'))
        .map((command) => {
            const unqualifiedName = command.name.split(':').at(-1) || command.name;
            const origin = command.builtin
                ? {
                      kind: skills.some((skill) => skill.name === command.name)
                          ? ComposerCommandKind.Skill
                          : ComposerCommandKind.Command,
                      source: ComposerCommandSource.BuiltIn,
                  }
                : claudeCommandOriginOrder.find((entry) => {
                      return origins[entry.originKey].includes(
                          entry.isMatchedUnqualified ? unqualifiedName : command.name,
                      );
                  }) || {
                      kind: ComposerCommandKind.Command,
                      source: ComposerCommandSource.Other,
                  };
            return {
                name: command.name,
                description: command.description,
                argumentHint: command.argumentHint,
                kind: origin.kind,
                source: origin.source,
            };
        });
    return [
        ...listedCommands,
        ...hiddenRepoSkills,
    ];
}

/** Where a command could be defined, in the order a same-named one is matched to them. */
const claudeCommandOriginOrder: ReadonlyArray<
    Readonly<{
        originKey: keyof ClaudeCommandOrigins;
        kind: ComposerCommandKind;
        source: ComposerCommandSource;
        isMatchedUnqualified?: boolean | undefined;
    }>
> = [
    {
        originKey: 'personalSkills',
        kind: ComposerCommandKind.Skill,
        source: ComposerCommandSource.Personal,
    },
    {
        originKey: 'repoSkills',
        kind: ComposerCommandKind.Skill,
        source: ComposerCommandSource.Repo,
    },
    {
        originKey: 'personalCommands',
        kind: ComposerCommandKind.Command,
        source: ComposerCommandSource.Personal,
    },
    {
        originKey: 'repoCommands',
        kind: ComposerCommandKind.Command,
        source: ComposerCommandSource.Repo,
    },
    {
        originKey: 'agentStormSkills',
        kind: ComposerCommandKind.Skill,
        source: ComposerCommandSource.AgentStorm,
    },
    {
        originKey: 'pluginSkills',
        kind: ComposerCommandKind.Skill,
        source: ComposerCommandSource.Plugin,
    },
    {
        originKey: 'pluginCommands',
        kind: ComposerCommandKind.Command,
        source: ComposerCommandSource.Plugin,
    },
    {
        /**
         * A synced skill that a same-named repo or personal one hides is listed qualified, as
         * `anthropic-skills:name`.
         */
        originKey: 'accountSkills',
        kind: ComposerCommandKind.Skill,
        source: ComposerCommandSource.Synced,
        isMatchedUnqualified: true,
    },
];

/** A currency sign and a name, alone between whitespace. Only known names count as mentions. */
export const skillMentionPattern = /(^|\s)\p{Sc}([\w:-]+)(?=\s|$)/gu;

/** A `$repo:name` or `/repo:name` word, which names a repo skill that a personal one hides. */
const hiddenRepoSkillMentionPattern = new RegExp(
    String.raw`(^|\s)(?:\p{Sc}|/)${ComposerCommandSource.Repo}:([\w:-]+)(?=\s|$)`,
    'gu',
);

/**
 * Rewrites the mentions of `hiddenRepoSkills` in `text` as directions to read their `SKILL.md`,
 * since Claude Code can't run them by name. Mentions before `mentionsFrom` stay as typed.
 */
export function pointToHiddenRepoSkills({
    text,
    hiddenRepoSkills,
    mentionsFrom,
}: Readonly<{
    text: string;
    hiddenRepoSkills: ReadonlyArray<
        Readonly<{
            name: string;
            path: string;
        }>
    >;
    mentionsFrom: number;
}>) {
    return text.replaceAll(
        hiddenRepoSkillMentionPattern,
        (match, space: string, name: string, index: number) => {
            const skill = hiddenRepoSkills.find((hidden) => hidden.name === name);
            const start = index + space.length;
            if (!skill || start < mentionsFrom) {
                return match;
            }
            return text.slice(mentionsFrom, start).trim()
                ? `${space}the repo's \`${name}\` skill (\`${skill.path}\`)`
                : `${space}Use the repo's \`${name}\` skill: read \`${skill.path}\` and follow it.`;
        },
    );
}

/** Whether `text` has anything shaped like a `$name` mention, known name or not. */
export function hasSkillMention(text: string) {
    return !text.matchAll(skillMentionPattern).next().done;
}

/** Whether `text` has a `$name` mention or a `$repo:name` or `/repo:name` word. */
export function hasSkillOrRepoSkillMention(text: string) {
    return hasSkillMention(text) || text.search(hiddenRepoSkillMentionPattern) !== -1;
}

/**
 * Rewrites the `$name` mentions of `commandNames` in `text` as `/name`, or returns `text` unchanged
 * when it has none. Claude Code runs a skill only when `/name` starts a text block, so only a
 * mention that opens the user's text at `mentionsFrom` gets its own block and runs, with everything
 * after it as the skill's arguments. A mention anywhere else only refers to the skill, so it stays
 * plain text. Mentions before `mentionsFrom` stay as typed. Ported from T3 Code's
 * `ClaudeSkillDispatch.ts` (`pingdotgg/t3code`), used under its MIT license:
 *
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * including without limitation the rights to use, copy, modify, merge, publish, distribute,
 * sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or
 * substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
 * NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
export function dispatchClaudeSkillMentions({
    text,
    commandNames,
    mentionsFrom,
}: Readonly<{
    text: string;
    commandNames: ReadonlyArray<string>;
    mentionsFrom: number;
}>):
    | string
    | {
          type: 'text';
          text: string;
      }[] {
    const mentions = [
        ...text.matchAll(skillMentionPattern),
    ].flatMap((match) => {
        const name = match[2] || '';
        const start = match.index + (match[1]?.length || 0);
        return commandNames.includes(name) && start >= mentionsFrom
            ? [
                  {
                      name,
                      start,
                      end: match.index + match[0].length,
                  },
              ]
            : [];
    });
    const first = mentions[0];
    if (!first) {
        return text;
    }
    const rewritten = mentions.reduce(
        (accumulated, mention) => {
            return {
                text: `${accumulated.text}${text.slice(accumulated.cursor, mention.start)}/${mention.name}`,
                cursor: mention.end,
            };
        },
        {
            text: '',
            cursor: 0,
        },
    );
    const withSlashes = `${rewritten.text}${text.slice(rewritten.cursor)}`.trimEnd();
    if (text.slice(mentionsFrom, first.start).trim()) {
        return withSlashes;
    }
    const commandBlock = {
        type: 'text' as const,
        text: withSlashes.slice(first.start),
    };
    return text.slice(0, first.start).trim()
        ? [
              {
                  type: 'text',
                  text: text.slice(0, first.start).trimEnd(),
              },
              commandBlock,
          ]
        : [
              commandBlock,
          ];
}
