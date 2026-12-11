import {
    type FullDate,
    getNowInUserTimezone,
    maybeCreateFullDate,
    toRelativeString,
    utcTimezone,
} from 'date-vir';

const parsedDatesByItem = new WeakMap<
    object,
    {
        timestamp: string;
        date: FullDate<typeof utcTimezone>;
    }
>();

/** "3 hours ago" for a GitHub UTC ISO timestamp; the raw string if it doesn't parse. */
export function relativeTime(item: Readonly<{createdAt: string}>): string {
    const cached = parsedDatesByItem.get(item);
    const isCached = cached?.timestamp === item.createdAt;
    const created = isCached ? cached.date : maybeCreateFullDate(item.createdAt, utcTimezone);
    if (!created) {
        return item.createdAt;
    }
    /**
     * Only full UTC ISO timestamps are cached: `maybeCreateFullDate` also parses inputs like
     * "10:00" relative to today, which would go stale.
     */
    if (!isCached && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(item.createdAt)) {
        parsedDatesByItem.set(item, {
            timestamp: item.createdAt,
            date: created,
        });
    }
    /**
     * `start` is now and `end` is the timestamp: the diff runs end minus start, so a past comment
     * has to be the end of the range to come out negative and read as "3 hours ago".
     */
    return toRelativeString(
        {
            start: getNowInUserTimezone(),
            end: created,
        },
        {
            days: true,
            hours: true,
            minutes: true,
        },
        {
            useOnlyLargestUnit: true,
            decimalCount: 0,
        },
    );
}
