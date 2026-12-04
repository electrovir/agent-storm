import {compareVersions} from './version.js';

/**
 * Orders models for the picker, which hides older models behind a toggle after the rest: current
 * models first, then within each group the most capable first, by variant and then newest version.
 * Models with no variant in `variantsByCapability`, or that `parseModel` can't read, go last in
 * their group.
 */
export function sortModelsByCapability<Model extends Readonly<{isLegacy: boolean}>>({
    models,
    variantsByCapability,
    parseModel,
}: Readonly<{
    models: ReadonlyArray<Model>;
    /** From most to least capable. */
    variantsByCapability: ReadonlyArray<string>;
    parseModel: (
        model: Model,
    ) => Readonly<{variant: string | undefined; version: ReadonlyArray<number>}> | undefined;
}>) {
    function readVariantRank(variant: string | undefined) {
        const rank = variantsByCapability.findIndex((known) => known === variant);
        return rank === -1 ? variantsByCapability.length : rank;
    }
    return models.toSorted((first, second) => {
        const firstParsed = parseModel(first);
        const secondParsed = parseModel(second);
        const firstVersion = firstParsed?.version ?? [];
        const secondVersion = secondParsed?.version ?? [];
        return (
            Number(first.isLegacy) - Number(second.isLegacy) ||
            readVariantRank(firstParsed?.variant) - readVariantRank(secondParsed?.variant) ||
            compareVersions({
                version: secondVersion,
                than: firstVersion,
            })
        );
    });
}
