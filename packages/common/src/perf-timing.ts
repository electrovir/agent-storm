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
