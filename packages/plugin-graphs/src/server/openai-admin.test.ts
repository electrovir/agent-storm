import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mapOpenAiCosts, mapOpenAiProjectKey, mapOpenAiUsage} from './openai-admin.js';

const bucketTimes = {
    start_time: Date.UTC(2026, 10, 1) / 1000,
    end_time: Date.UTC(2026, 10, 2) / 1000,
};

describe(mapOpenAiUsage.name, () => {
    it('splits cached tokens out of input tokens and skips usage without a key', () => {
        assert.deepEquals(
            mapOpenAiUsage([
                {
                    ...bucketTimes,
                    results: [
                        {
                            api_key_id: 'key_test_1',
                            input_tokens: 100,
                            input_cached_tokens: 30,
                            output_tokens: 20,
                            num_model_requests: 4,
                        },
                        {
                            api_key_id: null,
                            input_tokens: 5,
                        },
                    ],
                },
            ]),
            [
                {
                    apiKeyId: 'key_test_1',
                    startAt: Date.UTC(2026, 10, 1),
                    endAt: Date.UTC(2026, 10, 2),
                    inputTokens: 70,
                    outputTokens: 20,
                    cacheReadTokens: 30,
                    cacheWriteTokens: 0,
                    requests: 4,
                },
            ],
        );
    });
});

describe(mapOpenAiCosts.name, () => {
    it('counts a missing amount as nothing spent', () => {
        assert.deepEquals(
            mapOpenAiCosts([
                {
                    ...bucketTimes,
                    results: [
                        {
                            api_key_id: 'key_test_1',
                            amount: {
                                value: 1.25,
                            },
                        },
                        {
                            api_key_id: 'key_test_2',
                            amount: null,
                        },
                    ],
                },
            ]).map((cost) => cost.costUsd),
            [
                1.25,
                0,
            ],
        );
    });
});

describe(mapOpenAiProjectKey.name, () => {
    it('fills in a missing name', () => {
        assert.deepEquals(
            mapOpenAiProjectKey({
                id: 'key_test_3',
                name: null,
                redacted_value: 'sk-...abcd',
                status: 'active',
            }),
            {
                apiKeyId: 'key_test_3',
                name: '',
                hint: 'sk-...abcd',
                isActive: true,
            },
        );
    });
    it('marks an expired key inactive', () => {
        assert.isFalse(
            mapOpenAiProjectKey({
                id: 'key_test_4',
                name: 'Expired key',
                redacted_value: null,
                status: 'inactive',
            }).isActive,
        );
    });
});
