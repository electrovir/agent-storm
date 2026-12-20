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
        let rankedEntry = slowest[lastIndex];
        if (rankedEntry && milliseconds <= rankedEntry.milliseconds) {
            continue;
        }
        let index = 0;
        let listed = slowest[index];
        while (listed) {
            if (milliseconds > listed.milliseconds) {
                break;
            }
            index++;
            listed = slowest[index];
        }
        const end = rankedEntry ? lastIndex : slowest.length;
        if (rankedEntry) {
            rankedEntry.entry = entry;
            rankedEntry.milliseconds = milliseconds;
        } else {
            rankedEntry = {
                entry,
                milliseconds,
            };
            slowest.push(rankedEntry);
        }
        if (index < end) {
            slowest.copyWithin(index + 1, index, end);
            slowest[index] = rankedEntry;
        }
    }
    return slowest.map(({entry}) => entry);
}

const second = {
    milliseconds: 1000,
} as const satisfies AnyDuration;
const isoMillisecondsSuffixLength = 4;

/**
 * Formats integer epoch milliseconds as UTC ISO strings, reusing the date and time within each
 * second.
 */
export function createLogTimestampFormatter() {
    let previous:
        | Readonly<{
              atMs: number;
              secondStartedAtMs: number;
              isoString: string;
              prefix: string | undefined;
          }>
        | undefined;
    return (atMs: number) => {
        if (previous?.atMs === atMs) {
            return previous.isoString;
        }
        const secondStartedAtMs = Math.floor(atMs / second.milliseconds) * second.milliseconds;
        const prefix =
            previous?.secondStartedAtMs === secondStartedAtMs
                ? previous.prefix || previous.isoString.slice(0, -isoMillisecondsSuffixLength)
                : undefined;
        const isoString = prefix
            ? `${prefix}${(atMs - secondStartedAtMs).toString().padStart(3, '0')}Z`
            : createUtcIsoString(atMs);
        previous = {
            atMs,
            secondStartedAtMs,
            isoString,
            prefix:
                prefix && isoString.length === prefix.length + isoMillisecondsSuffixLength
                    ? prefix
                    : undefined,
        };
        return isoString;
    };
}
