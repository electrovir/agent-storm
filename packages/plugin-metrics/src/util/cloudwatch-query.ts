import {assertWrap} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {CloudWatchQueryKind} from '../metrics-api.js';

const queryIdPrefixes: Readonly<Record<CloudWatchQueryKind, string>> = {
    [CloudWatchQueryKind.Metric]: 'm',
    [CloudWatchQueryKind.Expression]: 'e',
};

/** The lowest-numbered id such as `m1` or `e2`, for a new query of `kind`, that isn't taken. */
export function getFreeQueryId({
    takenIds,
    kind,
}: Readonly<{
    takenIds: ReadonlyArray<string>;
    kind: CloudWatchQueryKind;
}>) {
    return assertWrap.isDefined(
        createArray(takenIds.length + 1, (index) => `${queryIdPrefixes[kind]}${index + 1}`).find(
            (id) => !takenIds.includes(id),
        ),
    );
}
