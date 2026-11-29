import {formatLocalTime, type HourCycle} from '@agent-storm/core/frontend';
import {convertDuration} from 'date-vir';
import {MetricValueFormat} from '../metrics-api.js';

const compactNumberFormat = new Intl.NumberFormat(undefined, {
    notation: 'compact',
    maximumSignificantDigits: 3,
});

/** Cents, or two significant digits for amounts under a cent so they don't round to `$0.00`. */
const usdFormat = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    minimumSignificantDigits: 2,
    maximumSignificantDigits: 2,
    roundingPriority: 'morePrecision',
});

export const metricValueFormatters: Readonly<Record<MetricValueFormat, (value: number) => string>> =
    {
        [MetricValueFormat.Number](value) {
            return compactNumberFormat.format(value);
        },
        [MetricValueFormat.Usd](value) {
            return usdFormat.format(value);
        },
    };

const dayFormat = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
});

/** Day-long periods start at midnight UTC (see `alignDown`), so their UTC date names them. */
const utcDayFormat = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
});

const dayMs = convertDuration(
    {
        days: 1,
    },
    {
        milliseconds: true,
    },
).milliseconds;

/** The time of day on axes a day long or shorter, else the date. */
export function formatTickTime({
    at,
    rangeMs,
    hourCycle,
}: Readonly<{
    at: number;
    rangeMs: number;
    hourCycle: HourCycle | undefined;
}>) {
    return rangeMs <= dayMs
        ? formatLocalTime(at, {
              hour: '2-digit',
              minute: '2-digit',
              hourCycle,
          })
        : dayFormat.format(at);
}

/** The start of the period a point covers. */
export function formatPointTime({
    at,
    periodSeconds,
    hourCycle,
}: Readonly<{
    at: number;
    periodSeconds: number;
    hourCycle: HourCycle | undefined;
}>) {
    return periodSeconds * 1000 >= dayMs
        ? utcDayFormat.format(at)
        : formatLocalTime(at, {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle,
          });
}
