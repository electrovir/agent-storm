import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration, createFullDateInUserTimezone} from 'date-vir';
import {ChartAxis} from '../metrics-api.js';
import {alignSeries, listTimeTicks} from './metrics-chart.js';

describe(alignSeries.name, () => {
    it('lines every series up on the times any of them has a point at', () => {
        assert.deepEquals(
            alignSeries([
                {
                    label: 'worker',
                    color: '#1f77b4',
                    axis: ChartAxis.Left,
                    points: [
                        {
                            at: 2000,
                            value: 20,
                        },
                        {
                            at: 0,
                            value: 10,
                        },
                    ],
                },
                {
                    label: 'api',
                    axis: ChartAxis.Right,
                    points: [
                        {
                            at: 3000,
                            value: 30,
                        },
                        {
                            at: 0,
                            value: 40,
                        },
                    ],
                },
            ]),
            {
                times: [
                    0,
                    2000,
                    3000,
                ],
                series: [
                    {
                        label: 'worker',
                        color: '#1f77b4',
                        axis: ChartAxis.Left,
                        values: [
                            10,
                            20,
                            undefined,
                        ],
                    },
                    {
                        label: 'api',
                        axis: ChartAxis.Right,
                        values: [
                            40,
                            undefined,
                            30,
                        ],
                    },
                ],
            },
        );
    });
});

describe(listTimeTicks.name, () => {
    it('steps through an hour on local quarter hours', () => {
        /** Every time zone's offset is a whole number of quarter hours. */
        const startAt = Date.UTC(2026, 10, 1, 10, 7);
        const minuteMs = convertDuration(
            {
                minutes: 1,
            },
            {
                milliseconds: true,
            },
        ).milliseconds;
        assert.deepEquals(
            listTimeTicks({
                startAt,
                endAt:
                    startAt +
                    convertDuration(
                        {
                            hours: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
            }).map((tick) => {
                return {
                    minutesIn: (tick - startAt) / minuteMs,
                    isQuarterHour: createFullDateInUserTimezone(tick).minute % 15 === 0,
                };
            }),
            [
                8,
                23,
                38,
                53,
            ].map((minutesIn) => {
                return {
                    minutesIn,
                    isQuarterHour: true,
                };
            }),
        );
    });
    it('lists no ticks for an empty range', () => {
        assert.deepEquals(
            listTimeTicks({
                startAt: 5000,
                endAt: 5000,
            }),
            [],
        );
    });
});
