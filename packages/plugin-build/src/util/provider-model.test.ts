import {assert} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type ProviderModel} from '../build-api.js';
import {findListedModel, readPickedModelId} from './provider-model.js';

function createModel(
    overrides: Readonly<Partial<ProviderModel> & SelectFrom<ProviderModel, {id: true}>>,
) {
    return {
        name: overrides.id,
        description: '',
        isDefault: false,
        isLegacy: false,
        supportedEfforts: [],
        defaultEffort: undefined,
        speedTiers: [],
        supportsUltracode: false,
        ...overrides,
    } satisfies ProviderModel;
}

const models = [
    createModel({
        id: 'sonnet',
        resolvedId: 'claude-sonnet',
        isDefault: true,
    }),
    createModel({
        id: 'opus',
        resolvedId: 'claude-opus[1m]',
    }),
];

describe(findListedModel.name, () => {
    it('matches an ID, a resolved ID, a context window suffix, and the default', () => {
        assert.deepEquals(
            [
                'opus',
                'claude-sonnet',
                'claude-sonnet[1m]',
                'claude-opus',
                '',
                'unlisted',
            ].map((modelId) => findListedModel(models, modelId)?.id),
            [
                'opus',
                'sonnet',
                'sonnet',
                'opus',
                'sonnet',
                undefined,
            ],
        );
    });

    it('prefers an exact ID over an earlier model that resolves to it', () => {
        assert.strictEquals(
            findListedModel(
                [
                    createModel({
                        id: 'alias',
                        resolvedId: 'pinned',
                    }),
                    createModel({
                        id: 'pinned',
                    }),
                ],
                'pinned',
            )?.id,
            'pinned',
        );
    });
});

describe(readPickedModelId.name, () => {
    it('keeps the current ID only for the selected model', () => {
        assert.deepEquals(
            models.map((model) => {
                return readPickedModelId({
                    model,
                    selectedModel: models[0],
                    currentModelId: 'claude-sonnet',
                });
            }),
            [
                'claude-sonnet',
                'opus',
            ],
        );
    });
});
