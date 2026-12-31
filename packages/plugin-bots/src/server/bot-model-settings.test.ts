import {BotAiEffort, BotAiProvider} from '@agent-storm/bot/src/bot-ai.js';
import {RuntimeMode} from '@agent-storm/plugin-build/src/build-api.js';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {type BotSettings} from '../bots-api.js';
import {migrateModelSettings, readEntryModels} from './bot-model-settings.js';

const opus = {
    provider: BotAiProvider.Claude,
    model: 'claude-opus-5-5',
    effort: BotAiEffort.Medium,
};

const baseSettings: BotSettings = {
    isEnabled: true,
    runtimeMode: RuntimeMode.Auto,
};

describe(readEntryModels.name, () => {
    it('gives a bot listed by an old CLI one model', () => {
        assert.deepEquals(
            readEntryModels({
                ai: opus,
                models: undefined,
            }),
            [
                {
                    name: 'default',
                    label: undefined,
                    ai: opus,
                },
            ],
        );
    });
});

describe(migrateModelSettings.name, () => {
    it("moves settings saved before models into the first model, then the old CLI's model into a newer CLI's first", () => {
        const fromOldCli = migrateModelSettings({
            settings: {
                ...baseSettings,
                ai: opus,
                isUltracodeEnabled: false,
                authMethodId: 'work-login',
            },
            modelNames: [
                'default',
            ],
        });
        assert.deepEquals(
            [
                fromOldCli,
                migrateModelSettings({
                    settings: fromOldCli,
                    modelNames: [
                        'replies',
                        'worktrees',
                    ],
                }),
            ],
            [
                {
                    ...baseSettings,
                    models: {
                        default: {
                            ai: opus,
                            isUltracodeEnabled: false,
                            authMethodId: 'work-login',
                        },
                    },
                },
                {
                    ...baseSettings,
                    models: {
                        replies: {
                            ai: opus,
                            isUltracodeEnabled: false,
                            authMethodId: 'work-login',
                        },
                    },
                },
            ],
        );
    });
    it('drops old settings when the first model already has its own', () => {
        assert.deepEquals(
            migrateModelSettings({
                settings: {
                    ...baseSettings,
                    authMethodId: 'old-login',
                    models: {
                        replies: {
                            authMethodId: 'new-login',
                        },
                    },
                },
                modelNames: [
                    'replies',
                ],
            }),
            {
                ...baseSettings,
                models: {
                    replies: {
                        authMethodId: 'new-login',
                    },
                },
            },
        );
    });
    it('leaves settings alone when there is nothing to move or no model to move it to', () => {
        const settings = {
            ...baseSettings,
            models: {
                default: {
                    authMethodId: 'work-login',
                },
            },
        };
        assert.deepEquals(
            [
                migrateModelSettings({
                    settings,
                    modelNames: [
                        'default',
                    ],
                }),
                migrateModelSettings({
                    settings,
                    modelNames: [],
                }),
            ],
            [
                settings,
                settings,
            ],
        );
    });
});
