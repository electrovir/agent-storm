import {isNewerVersion} from './version.js';

/**
 * Splits a Codex model id like `gpt-6.2-sol` into its numeric version and its variant. Ids that
 * don't follow that pattern give `undefined`.
 */
export function parseCodexModelId(id: string) {
    const match = /^gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/.exec(id);
    if (!match?.[1]) {
        return undefined;
    }
    return {
        version: match[1].split('.').map(Number),
        variant: match[2],
    };
}

/**
 * Picks out the Codex models that a newer one replaces. Codex's model list doesn't mark old models,
 * so a model counts as old when the list has a newer version of the same variant (`gpt-6.2-sol`
 * replaces `gpt-6.1-sol`), or a newer version of anything when it has no variant (`gpt-5.5`).
 */
export function findLegacyCodexModelIds(modelIds: ReadonlyArray<string>) {
    const parsedModels = modelIds.map((id) => {
        return {
            id,
            parsed: parseCodexModelId(id),
        };
    });
    return parsedModels
        .filter(({parsed}) => {
            return parsedModels.some((other) => {
                return (
                    !!parsed &&
                    !!other.parsed &&
                    (parsed.variant == undefined || parsed.variant === other.parsed.variant) &&
                    isNewerVersion({
                        version: other.parsed.version,
                        than: parsed.version,
                    })
                );
            });
        })
        .map(({id}) => id);
}

/**
 * The newest model of the least capable variant in `modelIds`, for a small job like a thread title.
 * Undefined when no id has a variant in `codexVariantsByCapability`.
 */
export function findSmallestCodexModelId(modelIds: ReadonlyArray<string>) {
    const legacyModelIds = findLegacyCodexModelIds(modelIds);
    const currentModelIds = modelIds.filter((id) => !legacyModelIds.includes(id));
    return codexVariantsByCapability
        .toReversed()
        .map((variant) => {
            return currentModelIds.find((id) => parseCodexModelId(id)?.variant === variant);
        })
        .find((id) => id != undefined);
}

/**
 * Codex's model variants from most to least capable, going by Codex's own model descriptions. Codex
 * itself lists its models in an unrelated priority order.
 */
export const codexVariantsByCapability = [
    'astra',
    'sol',
    'terra',
    'luna',
];
