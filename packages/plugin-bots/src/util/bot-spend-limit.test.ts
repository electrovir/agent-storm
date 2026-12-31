import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createFullDate} from 'date-vir';
import {
    findEndOfDayTimestamp,
    findStartOfDayTimestamp,
    isSpendLimitBypassed,
    readMaxSpendPerDayUsd,
} from './bot-spend-limit.js';

describe(findStartOfDayTimestamp.name, () => {
    it('returns midnight at the start of the current calendar day in the given timezone', () => {
        const cases = [
            {
                iso: '2026-12-30T14:48:24-07:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2026,
                    month: 12,
                    day: 30,
                },
            },
            {
                iso: '2026-03-08T10:00:00-06:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2026,
                    month: 3,
                    day: 8,
                },
            },
            {
                iso: '2026-11-01T10:00:00-07:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2026,
                    month: 11,
                    day: 1,
                },
            },
            {
                iso: '2027-01-01T00:00:01-07:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2027,
                    month: 1,
                    day: 1,
                },
            },
            {
                iso: '2026-12-30T23:30:00+09:00',
                timezone: 'Asia/Tokyo',
                expected: {
                    year: 2026,
                    month: 12,
                    day: 30,
                },
            },
        ] as const;

        assert.deepEquals(
            cases.map(({iso, timezone}) => {
                const startOfDay = createFullDate(
                    findStartOfDayTimestamp(createFullDate(iso, timezone)),
                    timezone,
                );
                return {
                    year: startOfDay.year,
                    month: startOfDay.month,
                    day: startOfDay.day,
                    hour: startOfDay.hour,
                    minute: startOfDay.minute,
                    second: startOfDay.second,
                };
            }),
            cases.map(({expected}) => {
                return {
                    ...expected,
                    hour: 0 as const,
                    minute: 0 as const,
                    second: 0 as const,
                };
            }),
        );
    });

    it('aligns with the previous calendar day end timestamp', () => {
        const timezone = 'America/Denver';
        assert.strictEquals(
            findEndOfDayTimestamp(createFullDate('2026-12-30T23:59:59-07:00', timezone)),
            findStartOfDayTimestamp(createFullDate('2026-12-31T08:04:46-07:00', timezone)),
        );
    });
});

describe(findEndOfDayTimestamp.name, () => {
    it('returns midnight at the start of the next calendar day in the given timezone', () => {
        const cases = [
            {
                iso: '2026-12-30T14:48:24-07:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2026,
                    month: 12,
                    day: 31,
                },
            },
            {
                iso: '2026-03-08T10:00:00-06:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2026,
                    month: 3,
                    day: 9,
                },
            },
            {
                iso: '2026-11-01T10:00:00-07:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2026,
                    month: 11,
                    day: 2,
                },
            },
            {
                iso: '2026-12-31T23:59:59-07:00',
                timezone: 'America/Denver',
                expected: {
                    year: 2027,
                    month: 1,
                    day: 1,
                },
            },
            {
                iso: '2026-12-30T23:30:00+09:00',
                timezone: 'Asia/Tokyo',
                expected: {
                    year: 2026,
                    month: 12,
                    day: 31,
                },
            },
        ] as const;

        assert.deepEquals(
            cases.map(({iso, timezone}) => {
                const endOfDay = createFullDate(
                    findEndOfDayTimestamp(createFullDate(iso, timezone)),
                    timezone,
                );
                return {
                    year: endOfDay.year,
                    month: endOfDay.month,
                    day: endOfDay.day,
                    hour: endOfDay.hour,
                    minute: endOfDay.minute,
                    second: endOfDay.second,
                };
            }),
            cases.map(({expected}) => {
                return {
                    ...expected,
                    hour: 0 as const,
                    minute: 0 as const,
                    second: 0 as const,
                };
            }),
        );
    });
});

describe(isSpendLimitBypassed.name, () => {
    it('is active only strictly before bypassUntil', () => {
        const bypassUntil = 1_000_000;
        assert.deepEquals(
            [
                isSpendLimitBypassed({
                    bypassUntil,
                    now: bypassUntil - 1,
                }),
                isSpendLimitBypassed({
                    bypassUntil,
                    now: bypassUntil,
                }),
                isSpendLimitBypassed({
                    bypassUntil,
                    now: bypassUntil + 1,
                }),
                isSpendLimitBypassed({
                    bypassUntil: undefined,
                    now: bypassUntil - 1,
                }),
                isSpendLimitBypassed({
                    bypassUntil: null,
                    now: bypassUntil - 1,
                }),
            ],
            [
                true,
                false,
                false,
                false,
                false,
            ],
        );
    });
});

describe(readMaxSpendPerDayUsd.name, () => {
    it('prefers an explicit override including 0 and falls back to defaults', () => {
        assert.deepEquals(
            [
                readMaxSpendPerDayUsd({
                    overrides: {
                        maxSpendPerDayUsd: 0,
                        maxAiRunDuration: undefined,
                    },
                    defaults: {
                        maxSpendPerDayUsd: 500,
                        maxAiRunDuration: undefined,
                    },
                }),
                readMaxSpendPerDayUsd({
                    overrides: undefined,
                    defaults: {
                        maxSpendPerDayUsd: 500,
                        maxAiRunDuration: undefined,
                    },
                }),
                readMaxSpendPerDayUsd({
                    overrides: undefined,
                    defaults: undefined,
                }),
            ],
            [
                0,
                500,
                undefined,
            ],
        );
    });
});
