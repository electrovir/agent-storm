import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    codexVariantsByCapability,
    findLegacyCodexModelIds,
    findSmallestCodexModelId,
    parseCodexModelId,
} from './codex-models.js';
import {sortModelsByCapability} from './model-capability.js';

describe(findLegacyCodexModelIds.name, () => {
    it('keeps the newest version of each variant', () => {
        assert.deepEquals(
            findLegacyCodexModelIds([
                'gpt-6.2-sol',
                'gpt-6.2-astra',
                'gpt-6.1-terra',
                'gpt-6.1-sol',
                'gpt-6-astra',
                'gpt-6-sol',
                'gpt-6-luna',
                'gpt-5.6-sol',
                'gpt-5.6-terra',
                'gpt-5.6-luna',
                'gpt-5.5',
            ]),
            [
                'gpt-6.1-sol',
                'gpt-6-astra',
                'gpt-6-sol',
                'gpt-5.6-sol',
                'gpt-5.6-terra',
                'gpt-5.6-luna',
                'gpt-5.5',
            ],
        );
    });
    it('keeps ids it cannot parse', () => {
        assert.deepEquals(
            findLegacyCodexModelIds([
                'gpt-6-sol',
                'codex-mini',
            ]),
            [],
        );
    });
});

describe('codex model ranking', () => {
    it('ranks real Codex ids by variant, then newest version', () => {
        assert.deepEquals(
            sortModelsByCapability({
                models: [
                    'gpt-6.1-luna',
                    'gpt-6.2-sol',
                    'gpt-6-sol',
                    'gpt-6.2-astra',
                ].map((id) => {
                    return {
                        id,
                        isLegacy: false,
                    };
                }),
                variantsByCapability: codexVariantsByCapability,
                parseModel({id}) {
                    return parseCodexModelId(id);
                },
            }).map(({id}) => id),
            [
                'gpt-6.2-astra',
                'gpt-6.2-sol',
                'gpt-6-sol',
                'gpt-6.1-luna',
            ],
        );
    });
});

describe(findSmallestCodexModelId.name, () => {
    it('picks the newest model of the least capable variant', () => {
        assert.strictEquals(
            findSmallestCodexModelId([
                'gpt-6.3-astra',
                'gpt-6.1-terra',
                'gpt-6-luna',
                'gpt-5.6-luna',
            ]),
            'gpt-6-luna',
        );
    });
    it('skips ids without a known variant', () => {
        assert.strictEquals(
            findSmallestCodexModelId([
                'gpt-5.5',
                'gpt-6.1-terra',
            ]),
            'gpt-6.1-terra',
        );
    });
});
