import {createArray} from '@augment-vir/common';
import {
    type AnyDuration,
    convertDuration,
    createFullDateInUserTimezone,
    DateUnit,
    getStartDate,
    toTimestamp,
} from 'date-vir';
import {type PanelData} from '../graphs-api.js';

export function alignSeries(series: Readonly<PanelData['series']>) {
    const uniqueTimes = new Set<number>();
    series.forEach(({points}) => {
        points.forEach(({at}) => {
            uniqueTimes.add(at);
        });
    });
    const times = [...uniqueTimes].toSorted((first, second) => first - second);
    return series.map(({points, ...metadata}) => {
        const valuesByTime =
            points.length === times.length && times.every((at, index) => points[index]?.at === at)
                ? undefined
                : points.reduce((values, {at, value}) => {
                      return values.set(at, value);
                  }, new Map<number, number>());
        return {
            ...metadata,
            hasMultiplePoints: (valuesByTime?.size ?? points.length) > 1,
            points: times.map((at, index) => {
                return {
                    x: at,
                    y: (valuesByTime ? valuesByTime.get(at) : points[index]?.value) ?? null,
                };
            }),
        };
    });
}

/** The steps a time axis's ticks can be apart, shortest first. */
const tickSteps = (
    [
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
    ] as const satisfies ReadonlyArray<AnyDuration>
).map((step) => {
    return convertDuration(step, {
        milliseconds: true,
    });
});

const longestTickStep = {
    milliseconds: Math.max(...tickSteps.map(({milliseconds}) => milliseconds)),
};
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
    const step =
        tickSteps.find(({milliseconds}) => (endAt - startAt) / milliseconds < maxTickCount) ||
        longestTickStep;
    const midnight = toTimestamp(getStartDate(createFullDateInUserTimezone(startAt), DateUnit.Day));
    const firstAt =
        midnight + Math.ceil((startAt - midnight) / step.milliseconds) * step.milliseconds;
    return createArray(
        Math.max(0, Math.floor((endAt - firstAt) / step.milliseconds) + 1),
        (index) => firstAt + index * step.milliseconds,
    );
}
