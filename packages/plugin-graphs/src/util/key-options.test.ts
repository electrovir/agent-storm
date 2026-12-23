import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {listSelectableKeys} from './key-options.js';

describe(listSelectableKeys.name, () => {
    function createKey({
        apiKeyId,
        isActive,
    }: Readonly<{
        apiKeyId: string;
        isActive: boolean;
    }>) {
        return {
            sourceId: 'source',
            apiKeyId,
            name: apiKeyId,
            isActive,
        };
    }

    it('lists an inactive key only when the chart already has it', () => {
        assert.deepEquals(
            listSelectableKeys({
                apiKeys: [
                    createKey({
                        apiKeyId: 'active',
                        isActive: true,
                    }),
                    createKey({
                        apiKeyId: 'inactive',
                        isActive: false,
                    }),
                    createKey({
                        apiKeyId: 'inactive-picked',
                        isActive: false,
                    }),
                ],
                pickedKeys: [
                    {
                        sourceId: 'source',
                        apiKeyId: 'inactive-picked',
                    },
                    {
                        sourceId: 'other-source',
                        apiKeyId: 'inactive',
                    },
                ],
            }).map(({apiKeyId}) => apiKeyId),
            [
                'active',
                'inactive-picked',
            ],
        );
    });
});
