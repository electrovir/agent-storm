import {createArray, omitObjectKeys} from '@augment-vir/common';
import {
    type AnyDuration,
    convertDuration,
    createFullDateInUserTimezone,
    DateUnit,
    getStartDate,
    toTimestamp,
} from 'date-vir';
import {type PanelData} from '../metrics-api.js';

/**
 * Every time any series has a point at, earliest first, and each series with its value at each of
 * them in place of its points: `undefined` where it has no point.
 */
export function alignSeries(series: Readonly<PanelData['series']>) {
    const uniqueTimes = new Set<number>();
    series.forEach(({points}) => {
        points.forEach(({at}) => {
            uniqueTimes.add(at);
        });
    });
    const times = [...uniqueTimes].toSorted((first, second) => first - second);
    return {
        times,
        series: series.map((entry) => {
            const values = new Map(
                entry.points.map((point) => {
                    return [
                        point.at,
                        point.value,
                    ] as const;
                }),
            );
            return {
                ...omitObjectKeys(entry, [
                    'points',
                ]),
                values: times.map((at) => values.get(at)),
            };
        }),
    };
}

/** The steps a time axis's ticks can be apart, shortest first. */
const tickSteps = [
    {
        minutes: 5,
    },
    {
        minutes: 15,
    },
    {
        minutes: 30,
    },
    {
        hours: 1,
    },
    {
        hours: 3,
    },
    {
        hours: 6,
    },
    {
        hours: 12,
    },
    {
        days: 1,
    },
    {
        days: 7,
    },
    {
        days: 14,
    },
] as const satisfies ReadonlyArray<AnyDuration>;

const maxTickCount = 7;

/**
 * Evenly stepped times between `startAt` and `endAt` for a time axis's ticks, on round local times
 * such as quarter hours or midnights.
 */
export function listTimeTicks({
    startAt,
    endAt,
}: Readonly<{
    startAt: number;
    endAt: number;
}>) {
    const stepsMs = tickSteps.map((step) => {
        return convertDuration(step, {
            milliseconds: true,
        }).milliseconds;
    });
    const stepMs =
        stepsMs.find((step) => (endAt - startAt) / step < maxTickCount) ?? Math.max(...stepsMs);
    const midnight = toTimestamp(getStartDate(createFullDateInUserTimezone(startAt), DateUnit.Day));
    const firstAt = midnight + Math.ceil((startAt - midnight) / stepMs) * stepMs;
    return createArray(
        Math.max(0, Math.floor((endAt - firstAt) / stepMs) + 1),
        (index) => firstAt + index * stepMs,
    );
}
