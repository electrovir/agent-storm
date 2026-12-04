import {createArray} from '@augment-vir/common';

/**
 * The sign of `version` compared to `than`, by the first differing part. A missing part counts as
 * `0`.
 */
export function compareVersions({
    version,
    than,
}: Readonly<{
    version: ReadonlyArray<number>;
    than: ReadonlyArray<number>;
}>) {
    const length = Math.max(version.length, than.length);
    const firstDifference = createArray(length, (index) => index).find((index) => {
        return (version[index] ?? 0) !== (than[index] ?? 0);
    });
    return firstDifference == undefined
        ? 0
        : Math.sign((version[firstDifference] ?? 0) - (than[firstDifference] ?? 0));
}

/** Whether `version` is newer than `than`. A missing part counts as `0`. */
export function isNewerVersion(
    params: Readonly<{
        version: ReadonlyArray<number>;
        than: ReadonlyArray<number>;
    }>,
) {
    return compareVersions(params) > 0;
}
