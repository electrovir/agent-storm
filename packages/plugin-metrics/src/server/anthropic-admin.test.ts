// cspell:word apikey
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    type AnthropicCostRow,
    type AnthropicUsageRow,
    mapAnthropicApiKey,
    mapAnthropicCosts,
    mapAnthropicUsage,
} from './anthropic-admin.js';

const rowTimes = {
    starting_at: '2026-11-01T00:00:00Z',
    ending_at: '2026-11-01T01:00:00Z',
};

describe(mapAnthropicUsage.name, () => {
    it('sums both cache write lengths and skips usage without a key', () => {
        const keyUsage: AnthropicUsageRow = {
            ...rowTimes,
            group: {
                api_key_id: 'apikey_test_1',
            },
            usage: {
                uncached_input_tokens: 10,
                cache_creation: {
                    ephemeral_1h_input_tokens: 3,
                    ephemeral_5m_input_tokens: 4,
                },
                cache_read_input_tokens: 5,
                output_tokens: 6,
                requests: 2,
            },
        };
        assert.deepEquals(
            mapAnthropicUsage([
                keyUsage,
                {
                    ...keyUsage,
                    group: {
                        api_key_id: null,
                    },
                },
            ]),
            [
                {
                    apiKeyId: 'apikey_test_1',
                    startAt: Date.UTC(2026, 10, 1, 0),
                    endAt: Date.UTC(2026, 10, 1, 1),
                    inputTokens: 10,
                    outputTokens: 6,
                    cacheReadTokens: 5,
                    cacheWriteTokens: 7,
                    requests: 2,
                },
            ],
        );
    });
});

describe(mapAnthropicCosts.name, () => {
    it('converts cents to dollars', () => {
        const cost: AnthropicCostRow = {
            ...rowTimes,
            group: {
                api_key_id: 'apikey_test_1',
            },
            cost: {
                amount: '41280.000000',
            },
        };
        assert.deepEquals(mapAnthropicCosts([cost]), [
            {
                apiKeyId: 'apikey_test_1',
                startAt: Date.UTC(2026, 10, 1, 0),
                endAt: Date.UTC(2026, 10, 1, 1),
                costUsd: 412.8,
            },
        ]);
    });
});

describe(mapAnthropicApiKey.name, () => {
    it('treats any status but active as inactive', () => {
        assert.deepEquals(
            mapAnthropicApiKey({
                id: 'apikey_test_2',
                name: 'Old CI key',
                partial_key_hint: null,
                status: 'archived',
            }),
            {
                apiKeyId: 'apikey_test_2',
                name: 'Old CI key',
                hint: null,
                isActive: false,
            },
        );
    });
});
