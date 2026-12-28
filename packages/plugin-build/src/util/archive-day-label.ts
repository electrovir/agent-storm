import {
    calculateRelativeDate,
    clearTime,
    createFullDate,
    toLocaleString,
    toTimestamp,
    type FullDate,
} from 'date-vir';

/**
 * Returns each archived timestamp's local date and divider label for one clock reading. Dates
 * outside `now`'s year include the year in the label.
 */
export function createArchiveDateFormatter(now: Readonly<FullDate>) {
    const today = clearTime(now);
    const todayStart = toTimestamp(today);
    const yesterdayStart = toTimestamp(
        calculateRelativeDate(today, {
            days: -1,
        }),
    );
    const lastHourStart = toTimestamp(
        calculateRelativeDate(now, {
            hours: -1,
        }),
    );

    return function formatArchiveDate(archivedAtMs: number) {
        const date = createFullDate(archivedAtMs, now.timezone);
        const archivedDay = toTimestamp(clearTime(date));
        return {
            date,
            dayLabel:
                archivedAtMs > lastHourStart
                    ? 'In the last hour'
                    : archivedDay === todayStart
                      ? 'Today'
                      : archivedDay === yesterdayStart
                        ? 'Yesterday'
                        : toLocaleString(date, {
                              weekday: 'long',
                              month: 'long',
                              day: 'numeric',
                              ...(date.year === now.year
                                  ? {}
                                  : {
                                        year: 'numeric',
                                    }),
                          }),
        };
    };
}
