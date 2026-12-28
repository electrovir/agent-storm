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
function setupListings(list?: () => Promise<ProviderModel[]>) {
    const changes: ProviderModel[][] = [];
    const cachedModels = new Map<string, ProviderModel[]>();
    const listedTargets: ModelListingTarget[] = [];
    const receivedPreviousModels: (ReadonlyArray<Readonly<ProviderModel>> | undefined)[] = [];
    const modelListings = createModelListings({
        onChange(target, models) {
            changes.push(models);
        },
        listModels(target, previousModels) {
            listedTargets.push(target);
            receivedPreviousModels.push(previousModels);
            return (
                list?.() ||
                Promise.resolve([
                    createModel(target.authMethodId || 'server-login'),
                ])
            );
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
        changes,
        modelListings,
        listedTargets,
        receivedPreviousModels,
        cachedModels,
    };
}

describe(createModelListings.name, () => {
    it('refreshes a Claude listing cached without alias targets on the first read', async () => {
        const {modelListings, cachedModels} = setupListings();
        cachedModels.set(`${AiProvider.Claude}:`, [
            createModel('sonnet'),
        ]);
        const models = await modelListings.read({
            provider: AiProvider.Claude,
            authMethodId: '',
        });
        assert.deepEquals(
            models.map((model) => model.id),
            [
                'server-login',
            ],
        );
    });

    it('gives a relisting the models listed before it', async () => {
        const {modelListings, receivedPreviousModels} = setupListings();
        await modelListings.read({
            provider: AiProvider.Codex,
            authMethodId: '',
        });
        await modelListings.relist(AiProvider.Codex);

        assert.deepEquals(receivedPreviousModels, [
            undefined,
            [
                createModel('server-login'),
            ],
        ]);
    });

    it('lists each auth method on its own, once between refreshes', async () => {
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

        await modelListings.relist(AiProvider.Codex);

        assert.deepEquals(
            {
                listedTargets,
                cachedKeys: [
                    ...cachedModels.keys(),
                ].toSorted(),
            },
            {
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

    it('keeps a late pre-update result from overwriting the refreshed list', async () => {
        const target = {
            provider: AiProvider.Codex,
            authMethodId: '',
        };
        const pending = Promise.withResolvers<ProviderModel[]>();
        const updated = [createModel('new')];
        const first = [pending.promise];
        const {modelListings, changes} = setupListings(
            () => first.shift() || Promise.resolve(updated),
        );
        const read = modelListings.read(target);
        await modelListings.relist(target.provider);
        pending.resolve([createModel('old')]);
        await read;
        assert.deepEquals(await modelListings.read(target), updated);
        assert.deepEquals(changes, [updated]);
    });

    it('notifies pickers only when the model behind an alias changes', async () => {
        const target = {
            provider: AiProvider.Claude,
            authMethodId: 'plan',
        };
        const original = {
            ...createModel('opus'),
            resolvedId: 'claude-opus-5-5',
        };
        const updated = {
            ...original,
            resolvedId: 'claude-opus-5-6',
        };
        const next = Promise.withResolvers<ProviderModel[]>();
        const results = [
            () => Promise.resolve([original]),
            () => Promise.reject(new Error('Offline.')),
            () => next.promise,
        ];
        const {modelListings, changes, listedTargets} = setupListings(() => {
            return results.shift()?.() || Promise.resolve([updated]);
        });
        await modelListings.read(target);
        await modelListings.relist();
        const refresh = modelListings.relist();
        assert.deepEquals(await modelListings.read(target), [original]);
        next.resolve([updated]);
        await refresh;
        await modelListings.relist();
        assert.deepEquals(await modelListings.read(target), [updated]);
        assert.deepEquals(changes, [[updated]]);
        modelListings.forget(target.authMethodId);
        await modelListings.relist();
        assert.isLengthExactly(listedTargets, 4);
    });
});
