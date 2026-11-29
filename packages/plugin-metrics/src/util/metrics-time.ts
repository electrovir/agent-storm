import {type AnyDuration, convertDuration} from 'date-vir';

/** How far back a dashboard charts, ending now. */
export enum MetricsTimeRange {
    LastHour = 'last-hour',
    Last6Hours = 'last-6-hours',
    Last24Hours = 'last-24-hours',
    Last7Days = 'last-7-days',
    Last30Days = 'last-30-days',
    Last90Days = 'last-90-days',
}

export const metricsTimeRanges = {
    [MetricsTimeRange.LastHour]: {
        label: '1h',
        duration: {
            hours: 1,
        },
    },
    [MetricsTimeRange.Last6Hours]: {
        label: '6h',
        duration: {
            hours: 6,
        },
    },
    [MetricsTimeRange.Last24Hours]: {
        label: '24h',
        duration: {
            hours: 24,
        },
    },
    [MetricsTimeRange.Last7Days]: {
        label: '7d',
        duration: {
            days: 7,
        },
    },
    [MetricsTimeRange.Last30Days]: {
        label: '30d',
        duration: {
            days: 30,
        },
    },
    [MetricsTimeRange.Last90Days]: {
        label: '90d',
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
