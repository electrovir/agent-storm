import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration, createFullDateInUserTimezone} from 'date-vir';
import {ChartAxis} from '../graphs-api.js';
import {alignSeries, listTimeTicks} from './graphs-chart.js';

describe(alignSeries.name, () => {
    it('aligns series on all timestamps and keeps the last value at each time', () => {
        assert.deepEquals(
            alignSeries([
                {
                    label: 'worker',
                    color: '#1f77b4',
                    axis: ChartAxis.Left,
                    points: [
                        {
                            at: 2000,
                            value: 15,
                        },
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
                {
                    label: 'queue',
                    axis: ChartAxis.Left,
                    points: [
                        {
                            at: 0,
                            value: 5,
                        },
                        {
                            at: 0,
                            value: 0,
                        },
                    ],
                },
            ]),
            [
                {
                    label: 'worker',
                    color: '#1f77b4',
                    axis: ChartAxis.Left,
                    hasMultiplePoints: true,
                    points: [
                        {
                            x: 0,
                            y: 10,
                        },
                        {
                            x: 2000,
                            y: 20,
                        },
                        {
                            x: 3000,
                            y: null,
                        },
                    ],
                },
                {
                    label: 'api',
                    axis: ChartAxis.Right,
                    hasMultiplePoints: true,
                    points: [
                        {
                            x: 0,
                            y: 40,
                        },
                        {
                            x: 2000,
                            y: null,
                        },
                        {
                            x: 3000,
                            y: 30,
                        },
                    ],
                },
                {
                    label: 'queue',
                    axis: ChartAxis.Left,
                    hasMultiplePoints: false,
                    points: [
                        {
                            x: 0,
                            y: 0,
                        },
                        {
                            x: 2000,
                            y: null,
                        },
                        {
                            x: 3000,
                            y: null,
                        },
                    ],
                },
            ],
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
