import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {sortModelsByCapability} from './model-capability.js';

/** Reads ids shaped like `<variant>-<version>`, such as `opus-5.5`. */
function sortIds({
    ids,
    legacyIds = [],
}: Readonly<{
    ids: ReadonlyArray<string>;
    legacyIds?: ReadonlyArray<string> | undefined;
}>) {
    return sortModelsByCapability({
        models: ids.map((id) => {
            return {
                id,
                isLegacy: legacyIds.includes(id),
            };
        }),
        variantsByCapability: [
            'fable',
            'opus',
            'sonnet',
        ],
        parseModel(model) {
            const [
                variant,
                version,
            ] = model.id.split('-');
            return version
                ? {
                      variant,
                      version: version.split('.').map(Number),
                  }
                : undefined;
        },
    }).map(({id}) => id);
}

describe(sortModelsByCapability.name, () => {
    it('sorts current models before older ones, each by variant then newest version', () => {
        assert.deepEquals(
            sortIds({
                ids: [
                    'sonnet-5.5',
                    'opus-5.5',
                    'fable-5.2',
                    'opus-4.6',
                    'opus-5',
                    'fable-4',
                ],
                legacyIds: [
                    'opus-4.6',
                    'opus-5',
                    'fable-4',
                ],
            }),
            [
                'fable-5.2',
                'opus-5.5',
                'sonnet-5.5',
                'fable-4',
                'opus-5',
                'opus-4.6',
            ],
        );
    });
    it('puts unknown variants and unreadable models last', () => {
        assert.deepEquals(
            sortIds({
                ids: [
                    'default',
                    'nova-6',
                    'sonnet-5',
                ],
            }),
            [
                'sonnet-5',
                'nova-6',
                'default',
            ],
        );
    });
});
