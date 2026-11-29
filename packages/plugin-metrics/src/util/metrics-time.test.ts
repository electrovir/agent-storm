import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {alignDown, listSyncWindows, selectPeriodSeconds} from './metrics-time.js';

const dayMs = convertDuration(
    {
        days: 1,
    },
    {
        milliseconds: true,
    },
).milliseconds;

describe(selectPeriodSeconds.name, () => {
    it('picks the shortest period that keeps the chart under its point cap', () => {
        assert.deepEquals(
            [
                selectPeriodSeconds({
                    rangeMs: convertDuration(
                        {
                            hours: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                    minPeriodSeconds: 60,
                }),
                selectPeriodSeconds({
                    rangeMs: convertDuration(
                        {
                            hours: 24,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                    minPeriodSeconds: 60,
                }),
                selectPeriodSeconds({
                    rangeMs: convertDuration(
                        {
                            days: 90,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                    minPeriodSeconds: 3600,
                }),
            ],
            [
                60,
                300,
                21_600,
            ],
        );
    });
    it('falls back to the longest period or the minimum, whichever is longer', () => {
        assert.deepEquals(
            [
                selectPeriodSeconds({
                    rangeMs: 1000 * dayMs,
                    minPeriodSeconds: 60,
                }),
                selectPeriodSeconds({
                    rangeMs: dayMs,
                    minPeriodSeconds: 172_800,
                }),
            ],
            [
                86_400,
                172_800,
            ],
        );
    });
});

describe(alignDown.name, () => {
    it('aligns day periods to UTC days', () => {
        assert.strictEquals(
            alignDown({
                at: Date.UTC(2026, 10, 28, 15, 30),
                periodMs: dayMs,
            }),
            Date.UTC(2026, 10, 28),
        );
    });
});

describe(listSyncWindows.name, () => {
    it('splits a range into windows, newest first', () => {
        assert.deepEquals(
            listSyncWindows({
                startAt: 0,
                endAt: 10 * dayMs,
                maxWindow: {
                    days: 4,
                },
            }),
            [
                {
                    startAt: 6 * dayMs,
                    endAt: 10 * dayMs,
                },
                {
                    startAt: 2 * dayMs,
                    endAt: 6 * dayMs,
                },
                {
                    startAt: 0,
                    endAt: 2 * dayMs,
                },
            ],
        );
    });
    it('has no windows for an empty range', () => {
        assert.isEmpty(
            listSyncWindows({
                startAt: dayMs,
                endAt: dayMs,
                maxWindow: {
                    days: 4,
                },
            }),
        );
    });
});
