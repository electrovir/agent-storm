// cspell:word kimi moonshotai nebius ultrafast

import {assert, assertWrap} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mock} from 'node:test';
import {UsageSpeed} from '../usage-api.js';
import {
    estimateCost,
    findModelPriceChange,
    findPriceChanges,
    type ModelPriceHistory,
    parseModelPrices,
} from './model-prices.js';

const prices = parseModelPrices({
    'claude-opus-5': {
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.000025,
        cache_read_input_token_cost: 0.0000005,
        cache_creation_input_token_cost: 0.00000625,
    },
    'gpt-5.5': {
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000008,
    },
    'image-model': {
        output_cost_per_image: 0.04,
    },
    sample_spec: 'not a model',
});

describe(parseModelPrices.name, () => {
    it('keeps models with token prices and prices missing cache rates as input', () => {
        assert.deepEquals(prices['gpt-5.5'], {
            input: 0.000001,
            output: 0.000008,
            cacheRead: 0.000001,
            cacheWrite: 0.000001,
        });
        assert.isUndefined(prices['image-model']);
    });
});

const raisedPrice = {
    input: 2,
    output: 20,
    cacheRead: 200,
    cacheWrite: 2000,
};

const history: ModelPriceHistory = {
    'claude-opus-5': [
        {
            effectiveAt: 1000,
            price: assertWrap.isDefined(prices['claude-opus-5']),
        },
        {
            effectiveAt: 2000,
            price: raisedPrice,
        },
    ],
};

describe(findModelPriceChange.name, () => {
    it('finds a model named with a context suffix or a release date', () => {
        assert.deepEquals(
            [
                'claude-opus-5[1m]',
                'claude-opus-5-20261101',
                'unknown-model',
            ].map((model) => {
                return findModelPriceChange({
                    history,
                    customProviderBaseUrl: undefined,
                    model,
                    occurredAt: 1500,
                })?.price;
            }),
            [
                prices['claude-opus-5'],
                prices['claude-opus-5'],
                undefined,
            ],
        );
    });
    it('finds the price in effect when the usage happened', () => {
        assert.deepEquals(
            [
                500,
                1999,
                2000,
            ].map((occurredAt) => {
                return findModelPriceChange({
                    history,
                    customProviderBaseUrl: undefined,
                    model: 'claude-opus-5',
                    occurredAt,
                })?.price;
            }),
            [
                prices['claude-opus-5'],
                prices['claude-opus-5'],
                raisedPrice,
            ],
        );
    });
    it('falls back to first-party provider prefixes when unprefixed entries are missing', () => {
        const prefixedHistory: ModelPriceHistory = {
            ...history,
            'gemini/gemini-4-neon': [
                {
                    effectiveAt: 0,
                    price: assertWrap.isDefined(prices['gpt-5.5']),
                },
            ],
            'anthropic/claude-opus-5': [
                {
                    effectiveAt: 0,
                    price: raisedPrice,
                },
            ],
        };
        assert.deepEquals(
            [
                'gemini-4-neon',
                'gemini-4-neon[1m]',
                'claude-opus-5',
            ].map((model) => {
                return findModelPriceChange({
                    history: prefixedHistory,
                    customProviderBaseUrl: undefined,
                    model,
                    occurredAt: 1500,
                })?.price;
            }),
            [
                prices['gpt-5.5'],
                prices['gpt-5.5'],
                prices['claude-opus-5'],
            ],
        );
    });
});

describe('findModelPriceChange for a custom provider', () => {
    it('indexes host prefixes once per price history', () => {
        const model = 'claude-opus-5';
        const listModels = mock.fn(Reflect.ownKeys);
        const original = new Proxy<ModelPriceHistory>(history, {
            ownKeys: listModels,
        });
        const refreshed = new Proxy<ModelPriceHistory>(
            {
                ...history,
                [`example/${model}`]: [
                    {
                        effectiveAt: 0,
                        price: raisedPrice,
                    },
                ],
            },
            {
                ownKeys: listModels,
            },
        );
        assert.deepEquals(
            [
                original,
                original,
                refreshed,
                refreshed,
            ].map((snapshot) => {
                return findModelPriceChange({
                    history: snapshot,
                    model,
                    customProviderBaseUrl: 'https://api.example.test/v1',
                    occurredAt: 1500,
                })?.price;
            }),
            [
                prices[model],
                prices[model],
                raisedPrice,
                raisedPrice,
            ],
        );
        assert.strictEquals(listModels.mock.callCount(), 2);
    });

    it("takes the price list's entry for the custom provider's host first", () => {
        const model = 'moonshotai/Kimi-K3.1-Pro';
        const hostedHistory: ModelPriceHistory = {
            [model]: assertWrap.isDefined(history['claude-opus-5']),
            [`together_ai/${model}`]: [
                {
                    effectiveAt: 0,
                    price: raisedPrice,
                },
            ],
            [`nebius/${model}`]: [
                {
                    effectiveAt: 0,
                    price: assertWrap.isDefined(prices['gpt-5.5']),
                },
            ],
        };
        assert.deepEquals(
            [
                'https://api.together.ai/v1',
                'http://127.0.0.1:1234/v1',
                undefined,
            ].map((customProviderBaseUrl) => {
                return findModelPriceChange({
                    history: hostedHistory,
                    model,
                    customProviderBaseUrl,
                    occurredAt: 1500,
                })?.price;
            }),
            [
                raisedPrice,
                prices['claude-opus-5'],
                prices['claude-opus-5'],
            ],
        );
    });

    it('stops reading price history at the first matching candidate', () => {
        const model = 'fixture-model[1m]';
        const hostedModel = `example_host/${model}`;
        const readHistory = mock.fn(Reflect.get);
        const hostedHistory = new Proxy<ModelPriceHistory>(
            {
                [hostedModel]: [
                    {
                        effectiveAt: 0,
                        price: raisedPrice,
                    },
                ],
                [`example_other/${model}`]: assertWrap.isDefined(history['claude-opus-5']),
                [model]: assertWrap.isDefined(history['claude-opus-5']),
            },
            {
                get: readHistory,
            },
        );
        const priceChange = findModelPriceChange({
            history: hostedHistory,
            model,
            customProviderBaseUrl: 'https://api.example.test/v1',
            occurredAt: 1500,
        });

        assert.deepEquals(
            {
                price: priceChange?.price,
                readNames: readHistory.mock.calls.map(
                    ({
                        arguments: [
                            ,
                            name,
                        ],
                    }) => name,
                ),
            },
            {
                price: raisedPrice,
                readNames: [hostedModel],
            },
        );
    });

    it('reads each distinct model alias once when no price matches', () => {
        const model = 'fixture-model[1m]';
        const readHistory = mock.fn(Reflect.get);
        const hostedHistory = new Proxy<ModelPriceHistory>(
            {
                'example/known-model': [
                    {
                        effectiveAt: 0,
                        price: raisedPrice,
                    },
                ],
            },
            {
                get: readHistory,
            },
        );
        const priceChange = findModelPriceChange({
            history: hostedHistory,
            model,
            customProviderBaseUrl: 'https://api.example.test/v1',
            occurredAt: 1500,
        });

        assert.deepEquals(
            {
                priceChange,
                readNames: readHistory.mock.calls.map(
                    ({
                        arguments: [
                            ,
                            name,
                        ],
                    }) => name,
                ),
            },
            {
                priceChange: undefined,
                readNames: [
                    `example/${model}`,
                    'example/fixture-model',
                    model,
                    'fixture-model',
                    `gemini/${model}`,
                    'gemini/fixture-model',
                    `anthropic/${model}`,
                    'anthropic/fixture-model',
                    `openai/${model}`,
                    'openai/fixture-model',
                ],
            },
        );
    });
});

describe(findPriceChanges.name, () => {
    it('starts new models from the beginning and changed prices from the check', () => {
        assert.deepEquals(
            findPriceChanges({
                history,
                prices: {
                    ...prices,
                    'claude-opus-5': raisedPrice,
                },
                checkedAt: 3000,
            }),
            [
                {
                    model: 'gpt-5.5',
                    effectiveAt: 0,
                    price: assertWrap.isDefined(prices['gpt-5.5']),
                },
            ],
        );
        assert.deepEquals(
            findPriceChanges({
                history,
                prices: selectFrom(prices, {
                    'claude-opus-5': true,
                }),
                checkedAt: 3000,
            }),
            [
                {
                    model: 'claude-opus-5',
                    effectiveAt: 3000,
                    price: assertWrap.isDefined(prices['claude-opus-5']),
                },
            ],
        );
    });
});

describe(estimateCost.name, () => {
    it('prices each kind of token at its own rate, scaled by speed', () => {
        const beforeLaunchPriceEnds = Date.parse('2026-11-27T12:00:00Z');
        assert.deepEquals(
            [
                {
                    model: 'gpt-6-astra',
                    speed: UsageSpeed.Standard,
                    occurredAt: beforeLaunchPriceEnds,
                },
                {
                    model: 'gpt-6-astra',
                    speed: UsageSpeed.Fast,
                    occurredAt: beforeLaunchPriceEnds,
                },
                {
                    model: 'gpt-6-astra',
                    speed: UsageSpeed.Ultrafast,
                    occurredAt: beforeLaunchPriceEnds,
                },
                {
                    model: 'gpt-6.2-sol',
                    speed: UsageSpeed.Ultrafast,
                    occurredAt: beforeLaunchPriceEnds,
                },
                {
                    model: 'gpt-6.2-sol',
                    speed: UsageSpeed.Ultrafast,
                    occurredAt: Date.parse('2027-03-01T08:00:00Z'),
                },
            ].map((usage) => {
                return estimateCost({
                    ...usage,
                    price: {
                        input: 1,
                        output: 10,
                        cacheRead: 100,
                        cacheWrite: 1000,
                    },
                    inputTokens: 1,
                    outputTokens: 2,
                    cacheReadTokens: 3,
                    cacheWriteTokens: 4,
                });
            }),
            [
                4321,
                8642,
                25_926,
                12_963,
                25_926,
            ],
        );
    });
});
