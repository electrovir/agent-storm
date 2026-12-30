// cspell:words agy
import {removeDuplicates} from '@augment-vir/common';
import {toPosixPath} from '@augment-vir/node';
import {lstat, readdir, readFile, realpath} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {defineShape, optionalShape, parseJsonWithShape} from 'object-shape-tester';
import {ComposerCommandKind, ComposerCommandSource, type ComposerCommand} from '../../build-api.js';
import {antigravityAppDataDirName} from './antigravity-home.js';
import {skillMentionPattern} from './claude-commands.js';

/** A skill discovered on disk for Antigravity, paired with its composer entry. */
export type AntigravitySkill = Readonly<{
    /** The skill's own name, without any source prefix added to disambiguate duplicates. */
    skillName: string;
    /** Resolved path to the skill's `SKILL.md`. */
    path: string;
    command: ComposerCommand;
}>;

/** One entry from Antigravity's `available_commands_update` notification. */
export const antigravityAvailableCommandShape = defineShape({
    name: '',
    description: '',
    input: optionalShape(
        defineShape({
            hint: '',
        }),
        {
            alsoUndefined: true,
        },
    ),
});

/** Workspace customization folders Antigravity scans for `skills/` and `skills.json`. */
const antigravityWorkspaceRoots = [
    '.agents',
    '.agent',
    '_agents',
    '_agent',
];

const skillsJsonEntryShape = defineShape({
    path: '',
    include_only: optionalShape([''], {
        alsoUndefined: true,
    }),
    exclude: optionalShape([''], {
        alsoUndefined: true,
    }),
});

const skillsJsonShape = defineShape({
    inherits: optionalShape([skillsJsonEntryShape], {
        alsoUndefined: true,
    }),
    entries: optionalShape([skillsJsonEntryShape], {
        alsoUndefined: true,
    }),
});

type SkillsJsonEntry = typeof skillsJsonEntryShape.runtimeType;

function stripQuotes(value: string) {
    if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'")))
    ) {
        return value.slice(1, -1);
    }
    return value;
}

/**
 * Extracts `name` and `description` from a `SKILL.md` YAML frontmatter block, supporting
 * single-line, quoted, and folded/literal multiline scalar values.
 */
export function parseSkillFrontmatter(contents: string): Readonly<{
    name: string;
    description: string;
}> {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(contents);
    if (!match?.[1]) {
        return {
            name: '',
            description: '',
        };
    }
    const lines = match[1].split(/\r?\n/);
    const fields: Record<string, string> = {};
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index] || '';
        const keyMatch = /^([a-zA-Z0-9_-]+):(.*)$/.exec(line);
        if (!keyMatch) {
            continue;
        }
        const key = keyMatch[1] || '';
        const rawValue = (keyMatch[2] || '').trim();
        if (/^[>|][+-]?$/.test(rawValue)) {
            const isFolded = rawValue.startsWith('>');
            const blockLines: string[] = [];
            while (index + 1 < lines.length) {
                const nextLine = lines[index + 1] || '';
                if (!nextLine.trim()) {
                    blockLines.push('');
                    index++;
                } else if (/^\s+/.test(nextLine)) {
                    blockLines.push(nextLine.trim());
                    index++;
                } else {
                    break;
                }
            }
            const joined = isFolded
                ? blockLines
                      .reduce<string[]>((paragraphs, blockLine) => {
                          if (!blockLine) {
                              paragraphs.push('');
                          } else if (!paragraphs.length || paragraphs.at(-1) === '') {
                              paragraphs.push(blockLine);
                          } else {
                              paragraphs[paragraphs.length - 1] =
                                  `${paragraphs.at(-1)} ${blockLine}`;
                          }
                          return paragraphs;
                      }, [])
                      .join('\n')
                : blockLines.join('\n');
            fields[key] = joined.trim();
        } else {
            fields[key] = stripQuotes(rawValue);
        }
    }
    return {
        name: fields.name || '',
        description: fields.description || '',
    };
}

function matchesFilterPattern({
    entryDir,
    pattern,
}: Readonly<{
    entryDir: string;
    pattern: string;
}>) {
    if (!pattern) {
        return false;
    } else if (pattern.includes('/')) {
        return toPosixPath(entryDir).endsWith(pattern);
    } else {
        return basename(entryDir) === pattern;
    }
}

function isIncludedEntry({
    entryDir,
    includeOnly,
    exclude,
}: Readonly<{
    entryDir: string;
    includeOnly: ReadonlyArray<string> | undefined;
    exclude: ReadonlyArray<string> | undefined;
}>) {
    function matches(pattern: string) {
        return matchesFilterPattern({
            entryDir,
            pattern,
        });
    }
    return (!includeOnly?.length || includeOnly.some(matches)) && !exclude?.some(matches);
}

type DiscoveredSkill = Readonly<{
    skillName: string;
    description: string;
    path: string;
    /** The skill's folder as listed, symlinks unresolved, which `skills.json` filters match. */
    entryDir: string;
    source: ComposerCommandSource;
}>;

async function readSkillsFromDir({
    skillsDir,
    source,
    includeOnly,
    exclude,
}: Readonly<{
    skillsDir: string;
    source: ComposerCommandSource;
    includeOnly?: ReadonlyArray<string> | undefined;
    exclude?: ReadonlyArray<string> | undefined;
}>): Promise<DiscoveredSkill[]> {
    const entries = await readdir(skillsDir).catch(() => []);
    const skills = await Promise.all(
        entries.map(async (entryName) => {
            const entryDir = resolve(skillsDir, entryName);
            if (
                !isIncludedEntry({
                    entryDir,
                    includeOnly,
                    exclude,
                })
            ) {
                return undefined;
            }
            const skillFile = join(entryDir, 'SKILL.md');
            const contents = await readFile(skillFile, 'utf8').catch(() => undefined);
            if (contents == undefined) {
                return undefined;
            }
            const frontmatter = parseSkillFrontmatter(contents);
            const resolvedPath = await realpath(skillFile).catch(() => skillFile);
            return {
                skillName: frontmatter.name || entryName,
                description: frontmatter.description,
                path: resolvedPath,
                entryDir,
                source,
            };
        }),
    );
    return skills.filter((skill): skill is DiscoveredSkill => skill != undefined);
}

async function resolveConfigEntryPath({
    entryPath,
    baseDir,
    topFolder,
    home,
}: Readonly<{
    entryPath: string;
    baseDir: string;
    topFolder: string | undefined;
    home: string;
}>) {
    if (entryPath.startsWith('~/')) {
        return resolve(home, entryPath.slice(2));
    } else if (isAbsolute(entryPath)) {
        return resolve(entryPath);
    }
    const localPath = resolve(baseDir, entryPath);
    if (await lstat(localPath).catch(() => undefined)) {
        return localPath;
    }
    return topFolder ? resolve(topFolder, entryPath) : localPath;
}

async function readSkillsFromJsonConfig({
    configPath,
    baseDir,
    topFolder,
    home,
    source,
    ancestorConfigs,
}: Readonly<{
    configPath: string;
    baseDir: string;
    topFolder: string | undefined;
    home: string;
    source: ComposerCommandSource;
    /** The configs that inherited this one, which it can't inherit back. */
    ancestorConfigs: ReadonlyArray<string>;
}>): Promise<DiscoveredSkill[]> {
    const resolvedConfig = resolve(configPath);
    if (ancestorConfigs.includes(resolvedConfig)) {
        return [];
    }
    const contents = await readFile(resolvedConfig, 'utf8').catch(() => undefined);
    if (contents == undefined) {
        return [];
    }
    let parsed: typeof skillsJsonShape.runtimeType;
    try {
        parsed = parseJsonWithShape(contents, skillsJsonShape);
    } catch {
        return [];
    }
    const inheritedSkills = await Promise.all(
        (parsed.inherits || []).map(async (entry: Readonly<SkillsJsonEntry>) => {
            const targetPath = await resolveConfigEntryPath({
                entryPath: entry.path,
                baseDir,
                topFolder,
                home,
            });
            const nested = await readSkillsFromJsonConfig({
                configPath: targetPath,
                baseDir: dirname(targetPath),
                topFolder,
                home,
                source,
                ancestorConfigs: [
                    ...ancestorConfigs,
                    resolvedConfig,
                ],
            });
            return nested.filter(({entryDir}) => {
                return isIncludedEntry({
                    entryDir,
                    includeOnly: entry.include_only,
                    exclude: entry.exclude,
                });
            });
        }),
    );
    const directSkills = await Promise.all(
        (parsed.entries || []).map(async (entry: Readonly<SkillsJsonEntry>) => {
            const targetDir = await resolveConfigEntryPath({
                entryPath: entry.path,
                baseDir,
                topFolder,
                home,
            });
            return await readSkillsFromDir({
                skillsDir: targetDir,
                source,
                includeOnly: entry.include_only,
                exclude: entry.exclude,
            });
        }),
    );
    return [
        ...inheritedSkills.flat(),
        ...directSkills.flat(),
    ];
}

/**
 * `cwd` and each ancestor folder up to the enclosing `.git` root (inclusive), stopping before
 * `home`.
 */
async function listAntigravityRepoFolders({
    cwd,
    home,
}: Readonly<{
    cwd: string;
    home: string;
}>) {
    const folders: string[] = [];
    const resolvedHome = resolve(home);
    let current = resolve(cwd);
    while (current !== resolvedHome) {
        folders.push(current);
        if (await lstat(join(current, '.git')).catch(() => undefined)) {
            break;
        }
        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    return folders;
}

/**
 * Discovers Antigravity skills on disk across the repo (`.agents/skills`, `.agent/skills`,
 * `_agents/skills`, `_agent/skills`, `skills.json`, and `.claude/skills` as a fallback), personal
 * config (`~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `skills.json`), Agent
 * Storm's own skills, and Antigravity's built-in skills.
 */
export async function readAntigravitySkills({
    cwd,
    home,
    sharedHome,
    builtinSkillsDir,
    agentStormSkillsDir,
}: Readonly<{
    cwd: string;
    home: string;
    sharedHome: string;
    builtinSkillsDir: string | undefined;
    agentStormSkillsDir: string;
}>): Promise<AntigravitySkill[]> {
    const repoFolders = await listAntigravityRepoFolders({
        cwd,
        home,
    });
    const [
        repoNativeSkills,
        repoClaudeSkills,
        personalConfigSkills,
        personalCliSkills,
        personalJsonSkills,
        agentStormSkills,
        builtinSkills,
    ] = await Promise.all([
        Promise.all(
            repoFolders.map(async (folder) => {
                const perRoot = await Promise.all(
                    antigravityWorkspaceRoots.map(async (rootName) => {
                        const rootDir = join(folder, rootName);
                        const [
                            dirSkills,
                            jsonSkills,
                        ] = await Promise.all([
                            readSkillsFromDir({
                                skillsDir: join(rootDir, 'skills'),
                                source: ComposerCommandSource.Repo,
                            }),
                            readSkillsFromJsonConfig({
                                configPath: join(rootDir, 'skills.json'),
                                baseDir: folder,
                                topFolder: repoFolders.at(-1),
                                home,
                                source: ComposerCommandSource.Repo,
                                ancestorConfigs: [],
                            }),
                        ]);
                        return [
                            ...dirSkills,
                            ...jsonSkills,
                        ];
                    }),
                );
                return perRoot.flat();
            }),
        ),
        Promise.all(
            repoFolders.map((folder) => {
                return readSkillsFromDir({
                    skillsDir: join(folder, '.claude', 'skills'),
                    source: ComposerCommandSource.Repo,
                });
            }),
        ),
        readSkillsFromDir({
            skillsDir: join(sharedHome, 'config', 'skills'),
            source: ComposerCommandSource.Personal,
        }),
        readSkillsFromDir({
            skillsDir: join(sharedHome, antigravityAppDataDirName, 'skills'),
            source: ComposerCommandSource.Personal,
        }),
        readSkillsFromJsonConfig({
            configPath: join(sharedHome, 'config', 'skills.json'),
            baseDir: join(sharedHome, 'config'),
            topFolder: undefined,
            home,
            source: ComposerCommandSource.Personal,
            ancestorConfigs: [],
        }),
        readSkillsFromDir({
            skillsDir: agentStormSkillsDir,
            source: ComposerCommandSource.AgentStorm,
        }),
        builtinSkillsDir
            ? readSkillsFromDir({
                  skillsDir: builtinSkillsDir,
                  source: ComposerCommandSource.BuiltIn,
              })
            : Promise.resolve([]),
    ]);

    const skillsByPrecedence = [
        ...removeDuplicates(
            [
                ...repoNativeSkills.flat(),
                ...repoClaudeSkills.flat(),
            ],
            (skill) => skill.skillName,
        ),
        ...removeDuplicates(
            [
                ...personalConfigSkills,
                ...personalCliSkills,
                ...personalJsonSkills,
            ],
            (skill) => skill.skillName,
        ),
        ...removeDuplicates(agentStormSkills, (skill) => skill.skillName),
        ...removeDuplicates(builtinSkills, (skill) => skill.skillName),
    ];
    const uniqueSkills = removeDuplicates(skillsByPrecedence, (skill) => skill.path);
    const skillsByName = Map.groupBy(uniqueSkills, ({skillName}) => skillName);

    return uniqueSkills.map((skill) => {
        const sameNamed = skillsByName.get(skill.skillName) || [];
        const plainNamed = sameNamed[0];
        return {
            skillName: skill.skillName,
            path: skill.path,
            command: {
                name: skill === plainNamed ? skill.skillName : `${skill.source}:${skill.skillName}`,
                description: skill.description,
                argumentHint: '',
                kind: ComposerCommandKind.Skill,
                source: skill.source,
            },
        };
    });
}

/**
 * Merges Antigravity's `available_commands_update` with discovered skills on disk. Discovered
 * skills are always listed as `Skill` with their true source, while non-skill ACP entries stay
 * slash `Command`s.
 */
export function classifyAntigravityCommands({
    availableCommands,
    skills,
}: Readonly<{
    availableCommands: ReadonlyArray<typeof antigravityAvailableCommandShape.runtimeType>;
    skills: ReadonlyArray<AntigravitySkill>;
}>): ComposerCommand[] {
    const availableByName = new Map(
        availableCommands.map((command) => {
            return [
                command.name,
                command,
            ];
        }),
    );
    const skillNames = skills.map(({skillName}) => skillName);

    const skillCommands = skills.map((skill) => {
        const matchingAcp = availableByName.get(skill.skillName);
        return {
            ...skill.command,
            description: skill.command.description || matchingAcp?.description || '',
            argumentHint: matchingAcp?.input?.hint || skill.command.argumentHint,
        };
    });

    const slashCommands = availableCommands
        .filter((command) => !skillNames.includes(command.name))
        .map((command) => {
            return {
                name: command.name,
                description: command.description,
                argumentHint: command.input?.hint || '',
                kind: ComposerCommandKind.Command,
                source: ComposerCommandSource.Other,
            };
        });

    return [
        ...skillCommands,
        ...slashCommands,
    ];
}

/**
 * Rewrites `$name` mentions of discovered Antigravity skills in `text` (at or after `mentionsFrom`)
 * to point Antigravity directly at the skill's `SKILL.md` file. Mentions before `mentionsFrom` and
 * unrecognized `$name` words stay as typed.
 */
export function dispatchAntigravitySkillMentions({
    text,
    skills,
    mentionsFrom,
}: Readonly<{
    text: string;
    skills: ReadonlyArray<AntigravitySkill>;
    mentionsFrom: number;
}>) {
    if (!skills.length) {
        return text;
    }
    const skillsByCommandName = new Map(
        skills.map((skill) => {
            return [
                skill.command.name,
                skill,
            ];
        }),
    );
    return text.replaceAll(
        skillMentionPattern,
        (match, space: string, name: string, index: number) => {
            const skill = skillsByCommandName.get(name);
            const start = index + space.length;
            if (!skill || start < mentionsFrom) {
                return match;
            }
            return text.slice(mentionsFrom, start).trim()
                ? `${space}the \`${skill.skillName}\` skill (\`${skill.path}\`)`
                : `${space}Use the \`${skill.skillName}\` skill: read \`${skill.path}\` and follow it.`;
        },
    );
}
