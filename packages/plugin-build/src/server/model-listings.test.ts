import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {AiProvider, type ProviderModel} from '../build-api.js';
import {createModelListings, type ModelListingTarget} from './model-listings.js';

function createModel(id: string): ProviderModel {
    return {
        id,
        name: id,
        description: '',
        isDefault: false,
        isLegacy: false,
        supportedEfforts: [],
        defaultEffort: undefined,
        speedTiers: [],
        supportsUltracode: false,
    };
}

/** Lists one model named after the login, and records every listing it runs. */
function setupListings() {
    const cachedModels = new Map<string, ProviderModel[]>();
    const listedTargets: ModelListingTarget[] = [];
    const modelListings = createModelListings({
        listModels(target) {
            listedTargets.push(target);
            return Promise.resolve([
                createModel(target.authMethodId || 'server-login'),
            ]);
        },
        listingCache: {
            readModels(key) {
                return cachedModels.get(key);
            },
            saveModels(key, models) {
                cachedModels.set(key, models);
            },
        },
    });
    return {
        modelListings,
        listedTargets,
        cachedModels,
    };
}

describe(createModelListings.name, () => {
    it('lists each auth method on its own, once per process', async () => {
        const {modelListings, listedTargets} = setupListings();
        const first = await modelListings.read({
            provider: AiProvider.Claude,
            authMethodId: 'first-method',
        });
        const second = await modelListings.read({
            provider: AiProvider.Claude,
            authMethodId: 'second-method',
        });
        await modelListings.read({
            provider: AiProvider.Claude,
            authMethodId: 'first-method',
        });

        assert.deepEquals(
            {
                first: first.map((model) => model.id),
                second: second.map((model) => model.id),
                listedTargets,
            },
            {
                first: [
                    'first-method',
                ],
                second: [
                    'second-method',
                ],
                listedTargets: [
                    {
                        provider: AiProvider.Claude,
                        authMethodId: 'first-method',
                    },
                    {
                        provider: AiProvider.Claude,
                        authMethodId: 'second-method',
                    },
                ],
            },
        );
    });
    it('relists the server login and every listed auth method of only that provider', async () => {
        const {modelListings, listedTargets, cachedModels} = setupListings();
        await modelListings.read({
            provider: AiProvider.Codex,
            authMethodId: 'codex-method',
        });
        await modelListings.read({
            provider: AiProvider.Claude,
            authMethodId: 'claude-method',
        });
        listedTargets.splice(0);

        const relisted = await Promise.all(
            modelListings.relist(AiProvider.Codex).map(async ({authMethodId, listing}) => {
                return {
                    authMethodId,
                    models: (await listing).map((model) => model.id),
                };
            }),
        );

        assert.deepEquals(
            {
                relisted,
                listedTargets,
                cachedKeys: [
                    ...cachedModels.keys(),
                ].toSorted(),
            },
            {
                relisted: [
                    {
                        authMethodId: '',
                        models: [
                            'server-login',
                        ],
                    },
                    {
                        authMethodId: 'codex-method',
                        models: [
                            'codex-method',
                        ],
                    },
                ],
                listedTargets: [
                    {
                        provider: AiProvider.Codex,
                        authMethodId: '',
                    },
                    {
                        provider: AiProvider.Codex,
                        authMethodId: 'codex-method',
                    },
                ],
                cachedKeys: [
                    'claude:claude-method',
                    'codex:',
                    'codex:codex-method',
                ],
            },
        );
    });
});
