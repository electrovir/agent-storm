import {type ApiKey, type KeyRef} from '../graphs-api.js';

/** A dropdown option value that tells keys of different sources apart. */
export function toKeyOptionValue(keyRef: Readonly<KeyRef>) {
    return JSON.stringify([
        keyRef.sourceId,
        keyRef.apiKeyId,
    ]);
}

/** The active keys, plus the inactive ones the chart already has, so they can be unpicked. */
export function listSelectableKeys({
    apiKeys,
    pickedKeys,
}: Readonly<{
    apiKeys: ReadonlyArray<Readonly<ApiKey>>;
    pickedKeys: ReadonlyArray<Readonly<KeyRef>>;
}>) {
    const pickedValues = pickedKeys.map((keyRef) => toKeyOptionValue(keyRef));
    return apiKeys.filter((apiKey) => {
        return apiKey.isActive || pickedValues.includes(toKeyOptionValue(apiKey));
    });
}
