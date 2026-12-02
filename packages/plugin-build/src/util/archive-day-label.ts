import {
    calculateRelativeDate,
    clearTime,
    createFullDate,
    toLocaleString,
    toTimestamp,
    type FullDate,
} from 'date-vir';

/**
 * The divider an archived thread sits under, like Slack's day dividers: "In the last hour", then
 * "Today", "Yesterday", and the weekday and date, which gains its year outside `now`'s year. Days
 * follow `now`'s timezone.
 */
export function labelArchiveDay({
    archivedAt,
    now,
}: Readonly<{
    /** Epoch milliseconds. */
    archivedAt: number;
    now: Readonly<FullDate>;
}>) {
    const archivedDate = createFullDate(archivedAt, now.timezone);
    const archivedDay = toTimestamp(clearTime(archivedDate));
    const today = clearTime(now);

    return archivedAt >
        toTimestamp(
            calculateRelativeDate(now, {
                hours: -1,
            }),
        )
        ? 'In the last hour'
        : archivedDay === toTimestamp(today)
          ? 'Today'
          : archivedDay ===
              toTimestamp(
                  calculateRelativeDate(today, {
                      days: -1,
                  }),
              )
            ? 'Yesterday'
            : toLocaleString(archivedDate, {
                  weekday: 'long',
                  month: 'long',
                  day: 'numeric',
                  ...(archivedDate.year === now.year
                      ? {}
                      : {
                            year: 'numeric',
                        }),
              });
}
