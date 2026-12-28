import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createLogTimestampFormatter, listSlowestEntries} from './perf-timing.js';

describe(createLogTimestampFormatter.name, () => {
    it('keeps UTC precision across second boundaries and backward clock changes', () => {
        const format = createLogTimestampFormatter();
        assert.deepEquals(
            [
                -1,
                -10,
                0,
                4,
                4,
                999,
                1000,
                4,
            ].map(format),
            [
                '1969-12-31T23:59:59.999Z',
                '1969-12-31T23:59:59.990Z',
                '1970-01-01T00:00:00.000Z',
                '1970-01-01T00:00:00.004Z',
                '1970-01-01T00:00:00.004Z',
                '1970-01-01T00:00:00.999Z',
                '1970-01-01T00:00:01.000Z',
                '1970-01-01T00:00:00.004Z',
            ],
        );
    });
});

describe(listSlowestEntries.name, () => {
    it('keeps the first entries when equal durations reach the cutoff', () => {
        const entries = Object.freeze([
            {
                name: 'quick',
                milliseconds: 1,
            },
            {
                name: 'first tie',
                milliseconds: 5.5,
            },
            {
                name: 'second tie',
                milliseconds: 5.5,
            },
            {
                name: 'slowest',
                milliseconds: 12,
            },
            {
                name: 'late tie',
                milliseconds: 5.5,
            },
        ]);
        assert.deepEquals(
            listSlowestEntries(entries.values(), ({milliseconds}) => milliseconds, 3).map(
                ({name}) => name,
            ),
            [
                'slowest',
                'first tie',
                'second tie',
            ],
        );
    });

    it('reads each duration once while ranking entries', () => {
        const durations = [
            12,
            7,
            3,
            4,
            9,
            2,
        ];
        const reads: number[] = [];
        const slowest = listSlowestEntries<number>(
            durations,
            (duration) => {
                reads.push(duration);
                return duration;
            },
            3,
        );
        assert.deepEquals(
            {
                reads,
                slowest,
            },
            {
                reads: durations,
                slowest: [
                    12,
                    9,
                    7,
                ],
            },
        );
    });

    it('handles windows shorter than the limit and a zero limit', () => {
        const entries = [
            {
                milliseconds: 3,
            },
            {
                milliseconds: 7,
            },
        ];
        assert.deepEquals(
            [
                listSlowestEntries(entries, ({milliseconds}) => milliseconds, 15).map(
                    ({milliseconds}) => milliseconds,
                ),
                listSlowestEntries(entries, ({milliseconds}) => milliseconds, 0),
            ],
            [
                [
                    7,
                    3,
                ],
                [],
            ],
        );
    });
});
