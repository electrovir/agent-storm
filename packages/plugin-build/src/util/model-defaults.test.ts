import {
    authStatusEndpoint,
    defaultSettings,
    publicUserShape,
    settingsEndpoint,
    UserRole,
} from '@agent-storm/common';
import {type AppContext, createFolderData} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {AiProvider, ReasoningEffort} from '../build-api.js';
import {type ModelDefault, writeModelDefaults} from './model-default-settings.js';
import {
    resolveModelDefault,
    saveFolderAuthDefault,
    saveFolderModelDefault,
} from './model-defaults.js';

const folder = '/repos/example';

const folderDefault: ModelDefault = {
    provider: AiProvider.Codex,
    model: 'gpt-5',
    effort: ReasoningEffort.Low,
};

/**
 * Runs `save` logged in against a saved folder default, with every other request answering 500, and
 * returns the settings requests it made.
 */
async function recordRequests(
    save: (context: Readonly<SelectFrom<AppContext, {folderData: true}>>) => Promise<void>,
) {
    const folderData = createFolderData();
    const originalFetch = globalThis.fetch;
    const originalCookie = Object.getOwnPropertyDescriptor(globalThis.document, 'cookie');
    const settingsRequests: string[] = [];
    Object.defineProperty(globalThis.document, 'cookie', {
        configurable: true,
        value: 'auth-vir-csrf=fixture-csrf',
    });
    globalThis.fetch = (input) => {
        const url = new Request(input).url;
        if (url.endsWith(authStatusEndpoint.path)) {
            return Promise.resolve(
                Response.json({
                    hasUsers: true,
                    user: {
                        ...publicUserShape.default,
                        username: 'fixture',
                        role: UserRole.Admin,
                    },
                }),
            );
        }
        if (url.endsWith(settingsEndpoint.path)) {
            settingsRequests.push(url);
        }
        return Promise.resolve(
            new Response('', {
                status: 500,
            }),
        );
    };
    try {
        folderData.setValue({
            ...folderData.value,
            snapshot: {
                folders: [],
                repos: [],
                settings: writeModelDefaults({
                    settings: defaultSettings,
                    defaults: {
                        global: {
                            provider: AiProvider.Claude,
                            model: 'claude-opus-5',
                            effort: ReasoningEffort.High,
                        },
                        folders: {
                            [folder]: folderDefault,
                        },
                        origins: undefined,
                    },
                }),
            },
        });
        await save({
            folderData,
        });
        return settingsRequests;
    } finally {
        globalThis.fetch = originalFetch;
        if (originalCookie) {
            Object.defineProperty(globalThis.document, 'cookie', originalCookie);
        } else {
            Reflect.deleteProperty(globalThis.document, 'cookie');
        }
        folderData.destroy();
    }
}

describe(saveFolderModelDefault.name, () => {
    it('keeps the saved default when only the speed tier or ultracode differs', async () => {
        assert.isEmpty(
            await recordRequests(async (context) => {
                await saveFolderModelDefault({
                    context,
                    folder,
                    modelDefault: {
                        ...folderDefault,
                        speedTier: 'fast',
                        isUltracodeEnabled: true,
                    },
                });
            }),
        );
    });

    it('saves a default whose effort differs', async () => {
        assert.isLengthExactly(
            await recordRequests(async (context) => {
                await assert.throws(
                    saveFolderModelDefault({
                        context,
                        folder,
                        modelDefault: {
                            ...folderDefault,
                            effort: ReasoningEffort.Medium,
                        },
                    }),
                );
            }),
            1,
        );
    });
});

describe(saveFolderAuthDefault.name, () => {
    it('saves a default when none is set', async () => {
        assert.isLengthExactly(
            await recordRequests(async (context) => {
                await assert.throws(
                    saveFolderAuthDefault({
                        context,
                        folder,
                        provider: AiProvider.Claude,
                        authMethodId: 'fixture-auth-method',
                    }),
                );
            }),
            1,
        );
    });

    it('saves nothing for a custom provider', async () => {
        assert.isEmpty(
            await recordRequests(async (context) => {
                await saveFolderAuthDefault({
                    context,
                    folder,
                    provider: AiProvider.Custom,
                    authMethodId: 'fixture-auth-method',
                });
            }),
        );
    });
});

describe(resolveModelDefault.name, () => {
    const globalDefault: ModelDefault = {
        provider: AiProvider.Claude,
        model: 'claude-opus-5',
        effort: ReasoningEffort.High,
    };

    function createContext(globalModel: ModelDefault | undefined) {
        const folderData = createFolderData();
        folderData.setValue({
            ...folderData.value,
            snapshot: {
                folders: [],
                repos: [],
                settings: writeModelDefaults({
                    settings: defaultSettings,
                    defaults: {
                        global: globalModel,
                        folders: {
                            [folder]: folderDefault,
                        },
                        origins: undefined,
                    },
                }),
            },
        });
        return folderData;
    }

    it('is undefined without settings', () => {
        const folderData = createFolderData();
        assert.isUndefined(
            resolveModelDefault({
                context: {
                    folderData,
                },
                folder,
            }),
        );
        folderData.destroy();
    });

    it('prefers the folder default over the global one', () => {
        const folderData = createContext(globalDefault);
        assert.deepEquals(
            resolveModelDefault({
                context: {
                    folderData,
                },
                folder,
            }),
            folderDefault,
        );
        assert.deepEquals(
            resolveModelDefault({
                context: {
                    folderData,
                },
                folder: '/repos/other',
            }),
            globalDefault,
        );
        folderData.destroy();
    });

    it('resolves a new settings object to its new default', () => {
        const folderData = createContext(globalDefault);
        const context = {
            folderData,
        };
        resolveModelDefault({
            context,
            folder: '/repos/other',
        });
        const nextGlobal: ModelDefault = {
            ...globalDefault,
            model: 'claude-sonnet-5',
        };
        folderData.setValue({
            ...folderData.value,
            snapshot: createContext(nextGlobal).value.snapshot,
        });
        assert.deepEquals(
            resolveModelDefault({
                context,
                folder: '/repos/other',
            }),
            nextGlobal,
        );
        folderData.destroy();
    });
});
