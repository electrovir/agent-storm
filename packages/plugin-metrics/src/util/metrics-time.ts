import {type AnyDuration, convertDuration} from 'date-vir';

/** How far back a dashboard charts, ending now. */
export enum MetricsTimeRange {
    LastHour = 'last-hour',
    Last3Hours = 'last-3-hours',
    Last6Hours = 'last-6-hours',
    Last12Hours = 'last-12-hours',
    Last24Hours = 'last-24-hours',
    Last3Days = 'last-3-days',
    Last7Days = 'last-7-days',
    Last30Days = 'last-30-days',
    Last90Days = 'last-90-days',
}

export const metricsTimeRanges = {
    [MetricsTimeRange.LastHour]: {
        label: '1 hour',
        duration: {
            hours: 1,
        },
    },
    [MetricsTimeRange.Last3Hours]: {
        label: '3 hours',
        duration: {
            hours: 3,
        },
    },
    [MetricsTimeRange.Last6Hours]: {
        label: '6 hours',
        duration: {
            hours: 6,
        },
    },
    [MetricsTimeRange.Last12Hours]: {
        label: '12 hours',
        duration: {
            hours: 12,
        },
    },
    [MetricsTimeRange.Last24Hours]: {
        label: '1 day',
        duration: {
            hours: 24,
        },
    },
    [MetricsTimeRange.Last3Days]: {
        label: '3 days',
        duration: {
            days: 3,
        },
    },
    [MetricsTimeRange.Last7Days]: {
        label: '1 week',
        duration: {
            days: 7,
        },
    },
    [MetricsTimeRange.Last30Days]: {
        label: '1 month',
        duration: {
            days: 30,
        },
    },
    [MetricsTimeRange.Last90Days]: {
        label: '3 months',
        duration: {
            days: 90,
        },
    },
} as const satisfies Readonly<
    Record<
        MetricsTimeRange,
        Readonly<{
            label: string;
            duration: AnyDuration;
        }>
    >
>;

/** The periods a chart's points can be apart, shortest first. */
const displayPeriods = [
    {
        minutes: 1,
    },
    {
        minutes: 5,
    },
    {
        minutes: 15,
    },
    {
        hours: 1,
    },
    {
        hours: 6,
    },
    {
        days: 1,
    },
] as const satisfies ReadonlyArray<AnyDuration>;

/** The most points a chart draws for one series. */
const maxChartPoints = 360;

/**
 * The shortest display period, in seconds, that is at least `minPeriodSeconds` and keeps a chart of
 * `rangeMs` under its point cap. Ranges too long for any period get the longest one.
 */
export function selectPeriodSeconds({
    rangeMs,
    minPeriodSeconds,
}: Readonly<{
    rangeMs: number;
    minPeriodSeconds: number;
}>) {
    const periodsSeconds = displayPeriods.map((period) => {
        return convertDuration(period, {
            seconds: true,
        }).seconds;
    });
    return (
        periodsSeconds.find((periodSeconds) => {
            return (
                periodSeconds >= minPeriodSeconds &&
                rangeMs / (periodSeconds * 1000) <= maxChartPoints
            );
        }) ?? Math.max(minPeriodSeconds, ...periodsSeconds)
    );
}

/**
 * The start of the period `at` falls in. Periods count from the Unix epoch, so day-long periods are
 * UTC days.
 */
export function alignDown({
    at,
    periodMs,
}: Readonly<{
    at: number;
    periodMs: number;
}>) {
    return Math.floor(at / periodMs) * periodMs;
}

/** Splits `startAt` to `endAt` into windows of at most `maxWindow`, newest first. */
export function listSyncWindows({
    startAt,
    endAt,
    maxWindow,
}: Readonly<{
    startAt: number;
    endAt: number;
    maxWindow: Readonly<AnyDuration>;
}>): {
    startAt: number;
    endAt: number;
}[] {
    /** Recursion is why this has a return type. */
    if (endAt <= startAt) {
        return [];
    }
    const windowStart = Math.max(
        startAt,
        endAt -
            convertDuration(maxWindow, {
                milliseconds: true,
            }).milliseconds,
    );
    return [
        {
            startAt: windowStart,
            endAt,
        },
        ...listSyncWindows({
            startAt,
            endAt: windowStart,
            maxWindow,
        }),
    ];
}
