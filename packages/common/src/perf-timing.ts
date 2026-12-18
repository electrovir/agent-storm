import {createUtcIsoString, type AnyDuration} from 'date-vir';

/**
 * The same result as sorting `entries` by `getMilliseconds` descending and taking the first
 * `limit`, without sorting all of them. Entries with equal values keep their input order.
 */
export function listSlowestEntries<Entry>(
    entries: Iterable<Readonly<Entry>>,
    getMilliseconds: (entry: Readonly<Entry>) => number,
    limit: number,
) {
    const lastIndex = (Math.trunc(limit) || 0) - 1;
    if (lastIndex < 0) {
        return [];
    }
    const slowest: {entry: Readonly<Entry>; milliseconds: number}[] = [];
    for (const entry of entries) {
        const milliseconds = getMilliseconds(entry);
        const lastListed = slowest[lastIndex];
        if (lastListed != undefined) {
            if (milliseconds <= lastListed.milliseconds) {
                continue;
            }
            slowest.pop();
        }
        const index = slowest.findIndex((listed) => milliseconds > listed.milliseconds);
        const rankedEntry = {
            entry,
            milliseconds,
        };
        if (index === -1) {
            slowest.push(rankedEntry);
        } else {
            slowest.splice(index, 0, rankedEntry);
        }
    }
    return slowest.map(({entry}) => entry);
}

const second = {
    milliseconds: 1000,
} as const satisfies AnyDuration;

/**
 * Formats integer epoch milliseconds as UTC ISO strings, reusing the date and time within each
 * second.
 */
export function createLogTimestampFormatter() {
    let previous:
        | Readonly<{atMs: number; secondStartedAtMs: number; isoString: string}>
        | undefined;
    return (atMs: number) => {
        if (previous?.atMs === atMs) {
            return previous.isoString;
        }
        const secondStartedAtMs = Math.floor(atMs / second.milliseconds) * second.milliseconds;
        const isoString =
            previous?.secondStartedAtMs === secondStartedAtMs
                ? `${previous.isoString.slice(0, -4)}${(atMs - secondStartedAtMs)
                      .toString()
                      .padStart(3, '0')}Z`
                : createUtcIsoString(atMs);
        previous = {
            atMs,
            secondStartedAtMs,
            isoString,
        };
        return isoString;
    };
}
