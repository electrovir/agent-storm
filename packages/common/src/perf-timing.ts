/**
 * The same result as sorting `entries` by `getMilliseconds` descending and taking the first
 * `limit`, without sorting all of them. Entries with equal values keep their input order.
 */
export function listSlowestEntries<Entry>(
    entries: Iterable<Readonly<Entry>>,
    getMilliseconds: (entry: Readonly<Entry>) => number,
    limit: number,
) {
    const slowest: Readonly<Entry>[] = [];
    const lastIndex = (Math.trunc(limit) || 0) - 1;
    if (lastIndex < 0) {
        return slowest;
    }
    for (const entry of entries) {
        const milliseconds = getMilliseconds(entry);
        const lastListed = slowest[lastIndex];
        if (lastListed != undefined) {
            if (milliseconds <= getMilliseconds(lastListed)) {
                continue;
            }
            slowest.pop();
        }
        const index = slowest.findIndex((listed) => milliseconds > getMilliseconds(listed));
        if (index === -1) {
            slowest.push(entry);
        } else {
            slowest.splice(index, 0, entry);
        }
    }
    return slowest;
}
