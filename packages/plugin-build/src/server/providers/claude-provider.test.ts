import {InMemorySessionStore, query} from '@anthropic-ai/claude-agent-sdk';
import {assert, assertWrap} from '@augment-vir/assert';
import {selectFrom, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    cp,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    realpath,
    rm,
    utimes,
    writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type ProviderModel} from '../../build-api.js';
import {findListedModel, readPickedModelId} from '../../util/provider-model.js';
import {claudePluginDir, claudePluginName} from '../agent-storm-skills.js';
import {
    createClaudeProvider,
    findClaudeExecutable,
    isConversationRefusal,
    listClaudeModels,
    parseClaudeModelName,
    waitForClaudeExecutable,
} from './claude-provider.js';

const installedCopyDescription = 'The installed marketplace copy.';

/**
 * A Claude Code config folder whose settings enable a marketplace copy of Agent Storm's plugin, the
 * way a repo enables it for people who don't run Agent Storm. Claude Code installs it on its own
 * when a session starts.
 */
async function createInstalledCopyConfig(root: string) {
    const marketplaceDir = join(root, 'marketplace');
    await cp(claudePluginDir, join(marketplaceDir, 'plugin'), {
        recursive: true,
    });
    const skillsDir = join(marketplaceDir, 'plugin', 'skills');
    await Promise.all(
        (await readdir(skillsDir)).map(async (skillName) => {
            const skillPath = join(skillsDir, skillName, 'SKILL.md');
            await writeFile(
                skillPath,
                (await readFile(skillPath, 'utf8')).replace(
                    /^description: .*$/m,
                    `description: ${installedCopyDescription}`,
                ),
            );
        }),
    );
    await mkdir(join(marketplaceDir, '.claude-plugin'));
    await writeFile(
        join(marketplaceDir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
            name: claudePluginName,
            owner: {
                name: 'test',
            },
            plugins: [
                {
                    name: claudePluginName,
                    source: './plugin',
                },
            ],
        }),
    );
    const configDir = join(root, 'config');
    await mkdir(configDir);
    await writeFile(
        join(configDir, 'settings.json'),
        JSON.stringify({
            extraKnownMarketplaces: {
                [claudePluginName]: {
                    source: {
                        source: 'directory',
                        path: marketplaceDir,
                    },
                },
            },
            enabledPlugins: {
                [`${claudePluginName}@${claudePluginName}`]: true,
            },
        }),
    );
    return configDir;
}

function selectPluginSkills(
    commands: ReadonlyArray<
        Readonly<{
            name: string;
            description: string;
        }>
    >,
) {
    return commands
        .filter((command) => command.name.startsWith(`${claudePluginName}:`))
        .map((command) => {
            return {
                name: command.name,
                isInstalledCopy: command.description.includes(installedCopyDescription),
            };
        })
        .toSorted((first, second) => first.name.localeCompare(second.name));
}

describe('claude provider plugins', () => {
    it("lists each skill once and uses Agent Storm's own copy when the plugin is also installed", async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-provider-')));
        const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
        try {
            process.env.CLAUDE_CONFIG_DIR = await createInstalledCopyConfig(root);
            const skillNames = (await readdir(join(claudePluginDir, 'skills'))).toSorted();

            /** Without this, a marketplace copy that never loaded would pass the check below. */
            const prompt = (async function* () {})();
            const installedOnlyQuery = query({
                prompt,
                options: {
                    cwd: root,
                },
            });
            try {
                assert.deepEquals(
                    selectPluginSkills(await installedOnlyQuery.supportedCommands()),
                    skillNames.map((skillName) => {
                        return {
                            name: `${claudePluginName}:${skillName}`,
                            isInstalledCopy: true,
                        };
                    }),
                );
            } finally {
                installedOnlyQuery.close();
            }

            const provider = await createClaudeProvider(
                Object.assign(new InMemorySessionStore(), {
                    loadSubagentTranscripts() {
                        return Promise.resolve(new Map());
                    },
                }),
            );
            assert.deepEquals(
                selectPluginSkills(
                    await provider.listCommands({
                        cwd: root,
                    }),
                ),
                skillNames.map((skillName) => {
                    return {
                        name: `${claudePluginName}:${skillName}`,
                        isInstalledCopy: false,
                    };
                }),
            );
        } finally {
            if (originalConfigDir == undefined) {
                delete process.env.CLAUDE_CONFIG_DIR;
            } else {
                process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
            }
            await rm(root, {
                recursive: true,
                force: true,
                maxRetries: 3,
            });
        }
    });
});

describe(findClaudeExecutable.name, () => {
    it('finds the binary the SDK runs on its own', () => {
        const commands: string[] = [];
        assert.throws(() => {
            query({
                prompt: '',
                options: {
                    spawnClaudeCodeProcess({command}) {
                        commands.push(command);
                        throw new Error('Stopped before spawning.');
                    },
                },
            });
        });
        assert.deepEquals(commands, [
            assertWrap.isDefined(findClaudeExecutable()),
        ]);
    });
});

describe(waitForClaudeExecutable.name, () => {
    it('waits until a reinstalled binary is fully written', async () => {
        const root = await mkdtemp(join(tmpdir(), 'claude-executable-'));
        const executablePath = join(root, 'claude');
        const progress = {
            isReady: false,
        };
        try {
            const waiting = waitForClaudeExecutable(executablePath).then(() => {
                progress.isReady = true;
            });
            await wait({
                milliseconds: 700,
            });
            assert.isFalse(progress.isReady, 'Missing binary.');
            await writeFile(executablePath, '', {
                mode: 0o755,
            });
            await wait({
                milliseconds: 1200,
            });
            assert.isFalse(progress.isReady, 'Binary still being written.');
            await utimes(executablePath, 0, 0);
            await waiting;
            assert.isTrue(progress.isReady);
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });

    it('gives up quietly on a binary that never appears', async () => {
        assert.isUndefined(
            await waitForClaudeExecutable(join(tmpdir(), 'missing-claude-executable'), {
                milliseconds: 100,
            }),
        );
    });
});

describe(isConversationRefusal.name, () => {
    it("tells another organization's conversation from a refused login", () => {
        assert.deepEquals(
            [
                "API Error: 403 This conversation can't be continued in this organization. Sign in to the other organization where it was used, use that organization's API key, or start a new conversation. If you've set an API key or token, it can override your sign-in.",
                'Failed to authenticate. API Error: 401 Invalid authentication credentials',
            ].map(isConversationRefusal),
            [
                true,
                false,
            ],
        );
    });
});

describe(parseClaudeModelName.name, () => {
    it('splits a name into its lowercase variant and numeric version', () => {
        assert.deepEquals(parseClaudeModelName('Opus 5.5'), {
            variant: 'opus',
            version: [
                5,
                5,
            ],
        });
    });
    it('gives undefined for a name without a version', () => {
        assert.isUndefined(parseClaudeModelName('Default (recommended)'));
    });
});

describe(listClaudeModels.name, () => {
    const opus = {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus',
        description: 'Opus 5.5 · Complex tasks',
    };
    const models = listClaudeModels([
        {
            ...opus,
            value: 'default',
        },
        opus,
        {
            value: 'sonnet',
            resolvedModel: 'claude-sonnet-5-5',
            displayName: 'Sonnet',
            description: 'Sonnet 5.5 · Everyday tasks',
        },
    ]);

    it('selects the same row for a pin and its alias, including the default', () => {
        assert.deepEquals(
            models.filter((model) => !model.isLegacy).map((model) => model.id),
            [
                'opus',
                'sonnet',
            ],
        );
        assert.deepEquals(
            [
                '',
                'opus',
                'claude-opus-5-5',
                'sonnet',
                'claude-sonnet-5-5',
                'claude-sonnet-9',
            ].map((id) => findListedModel(models, id)?.name),
            [
                'Opus 5.5',
                'Opus 5.5',
                'Opus 5.5',
                'Sonnet 5.5',
                'Sonnet 5.5',
                undefined,
            ],
        );
    });

    it('keeps a pin for settings changes and uses the new alias when switching models', () => {
        const modelId = 'claude-sonnet-5-5';
        const selectedModel = assertWrap.isDefined(findListedModel(models, modelId));
        assert.deepEquals(
            models
                .filter((model) => !model.isLegacy)
                .map((model) => {
                    return readPickedModelId({
                        model,
                        selectedModel,
                        currentModelId: modelId,
                    });
                }),
            [
                'opus',
                modelId,
            ],
        );
    });

    it('follows the reported target when an alias moves to a new version', () => {
        const listing = listClaudeModels([
            {
                ...opus,
                resolvedModel: 'future-model',
            },
        ]);
        assert.strictEquals(findListedModel(listing, 'future-model')?.id, 'opus');
        assert.isUndefined(findListedModel(listing, 'unlisted-model'));
    });

    it('keeps a replaced version as an older model through later listings', () => {
        function listOpus(version: string, previousModels?: ReadonlyArray<ProviderModel>) {
            return listClaudeModels(
                [
                    {
                        ...opus,
                        resolvedModel: `claude-opus-${version}`,
                        description: `Opus ${version} · Complex tasks`,
                        supportsFastMode: version === '97',
                    },
                ],
                previousModels,
            );
        }
        const listing = listOpus('99', listOpus('98', listOpus('97')));
        assert.deepEquals(
            listing
                .filter((model) => model.name.startsWith('Opus 9'))
                .map((model) => {
                    return {
                        ...selectFrom(model, {
                            id: true,
                            name: true,
                            isDefault: true,
                            isLegacy: true,
                        }),
                        hasFastMode: !!model.speedTiers.length,
                    };
                }),
            [
                {
                    id: 'opus',
                    name: 'Opus 99',
                    isDefault: false,
                    isLegacy: false,
                    hasFastMode: false,
                },
                {
                    id: 'claude-opus-98',
                    name: 'Opus 98',
                    isDefault: false,
                    isLegacy: true,
                    hasFastMode: false,
                },
                {
                    id: 'claude-opus-97',
                    name: 'Opus 97',
                    isDefault: false,
                    isLegacy: true,
                    hasFastMode: true,
                },
            ],
        );
    });
});
