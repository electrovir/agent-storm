import {defaultSettings, ThreadOrigin} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {AiProvider, buildPluginId, ReasoningEffort, RuntimeMode} from '../build-api.js';
import {
    readModelDefaults,
    readRuntimeModeDefaults,
    resolveRuntimeModeDefault,
    resolveThreadModelDefault,
    writeModelDefaults,
    writeRuntimeModeDefaults,
    type ModelDefault,
    type ModelDefaults,
    type RuntimeModeDefaults,
} from './model-default-settings.js';

const folderDefault: ModelDefault = {
    provider: AiProvider.Codex,
    model: 'gpt-5',
    effort: undefined,
};

const watchDefault: ModelDefault = {
    provider: AiProvider.Claude,
    model: 'claude-sonnet',
    effort: ReasoningEffort.Low,
};

const defaults: ModelDefaults = {
    global: {
        provider: AiProvider.Claude,
        model: '',
        effort: ReasoningEffort.High,
    },
    folders: {
        '/repos/example': folderDefault,
    },
    origins: {
        [ThreadOrigin.Watch]: watchDefault,
    },
};

describe(readModelDefaults.name, () => {
    it('reads back what writeModelDefaults stored', () => {
        assert.deepEquals(
            readModelDefaults(
                writeModelDefaults({
                    settings: defaultSettings,
                    defaults,
                }),
            ),
            defaults,
        );
    });

    it('reads defaults stored before origins existed', () => {
        assert.deepEquals(
            readModelDefaults({
                accountPluginSettings: {
                    [`${buildPluginId}:model-defaults`]: {
                        global: defaults.global,
                        folders: {},
                    },
                },
            }),
            {
                global: defaults.global,
                folders: {},
            },
        );
    });

    it('falls back to no defaults when the stored value is malformed', () => {
        assert.deepEquals(
            readModelDefaults({
                accountPluginSettings: {
                    [`${buildPluginId}:model-defaults`]: {
                        global: 'claude',
                    },
                },
            }),
            {
                global: undefined,
                folders: {},
                origins: undefined,
            },
        );
    });
});

describe(resolveThreadModelDefault.name, () => {
    it("prefers the origin's model over the folder's", () => {
        assert.deepEquals(
            resolveThreadModelDefault({
                defaults,
                folder: '/repos/example',
                origin: ThreadOrigin.Watch,
            }),
            watchDefault,
        );
    });

    it("uses the folder's default for an origin without a model", () => {
        assert.deepEquals(
            resolveThreadModelDefault({
                defaults,
                folder: '/repos/example',
                origin: ThreadOrigin.Review,
            }),
            folderDefault,
        );
    });

    it("falls back to Claude's default model when nothing is set", () => {
        assert.deepEquals(
            resolveThreadModelDefault({
                defaults: {
                    global: undefined,
                    folders: {},
                    origins: undefined,
                },
                folder: '/repos/example',
                origin: ThreadOrigin.Review,
            }),
            {
                provider: AiProvider.Claude,
                model: '',
                effort: undefined,
                speedTier: undefined,
            },
        );
    });
});

const runtimeModeDefaults: RuntimeModeDefaults = {
    global: RuntimeMode.Auto,
    folders: {
        '/repos/example': RuntimeMode.Supervised,
    },
};

describe(readRuntimeModeDefaults.name, () => {
    it('reads back what writeRuntimeModeDefaults stored', () => {
        assert.deepEquals(
            readRuntimeModeDefaults(
                writeRuntimeModeDefaults({
                    settings: defaultSettings,
                    defaults: runtimeModeDefaults,
                }),
            ),
            runtimeModeDefaults,
        );
    });

    it('keeps the model defaults when writing runtime modes', () => {
        assert.deepEquals(
            readModelDefaults(
                writeRuntimeModeDefaults({
                    settings: writeModelDefaults({
                        settings: defaultSettings,
                        defaults,
                    }),
                    defaults: runtimeModeDefaults,
                }),
            ),
            defaults,
        );
    });

    it('falls back to no defaults when the stored value is malformed', () => {
        assert.deepEquals(
            readRuntimeModeDefaults({
                pluginSettings: {
                    [`${buildPluginId}:runtime-mode-defaults`]: {
                        global: 'yolo',
                        folders: {},
                    },
                },
            }),
            {
                global: undefined,
                folders: {},
            },
        );
    });
});

describe(resolveRuntimeModeDefault.name, () => {
    it("prefers the folder's mode over the global one", () => {
        assert.strictEquals(
            resolveRuntimeModeDefault({
                defaults: runtimeModeDefaults,
                folder: '/repos/example',
            }),
            RuntimeMode.Supervised,
        );
    });

    it('uses the global mode for a folder without its own', () => {
        assert.strictEquals(
            resolveRuntimeModeDefault({
                defaults: runtimeModeDefaults,
                folder: '/repos/other',
            }),
            RuntimeMode.Auto,
        );
    });

    it('falls back to full access when nothing is set', () => {
        assert.strictEquals(
            resolveRuntimeModeDefault({
                defaults: {
                    global: undefined,
                    folders: {},
                },
                folder: '/repos/example',
            }),
            RuntimeMode.FullAccess,
        );
    });
});
