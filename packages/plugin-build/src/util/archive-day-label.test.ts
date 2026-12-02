import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createFullDate, toLocaleString, toTimestamp, utcTimezone} from 'date-vir';
import {labelArchiveDay} from './archive-day-label.js';

const now = createFullDate('2026-11-30T15:00:00.000Z', utcTimezone);

function labelAt(isoString: string) {
    return labelArchiveDay({
        archivedAt: toTimestamp(createFullDate(isoString, utcTimezone)),
        now,
    });
}

describe(labelArchiveDay.name, () => {
    it('splits recent times into the last hour, today, and yesterday', () => {
        assert.deepEquals(
            [
                labelAt('2026-11-30T14:30:00.000Z'),
                labelAt('2026-11-30T13:59:00.000Z'),
                labelAt('2026-11-30T00:00:00.000Z'),
                labelAt('2026-11-29T23:59:00.000Z'),
                labelAt('2026-11-29T00:00:00.000Z'),
            ],
            [
                'In the last hour',
                'Today',
                'Today',
                'Yesterday',
                'Yesterday',
            ],
        );
    });
    it('adds the year only to dates outside the current year', () => {
        const thisYear = createFullDate('2026-11-24T12:00:00.000Z', utcTimezone);
        const lastYear = createFullDate('2025-11-24T12:00:00.000Z', utcTimezone);

        assert.deepEquals(
            [
                labelAt('2026-11-24T12:00:00.000Z'),
                labelAt('2025-11-24T12:00:00.000Z'),
            ],
            [
                toLocaleString(thisYear, {
                    weekday: 'long',
                    month: 'long',
                    day: 'numeric',
                }),
                toLocaleString(lastYear, {
                    weekday: 'long',
                    month: 'long',
                    day: 'numeric',
                    year: 'numeric',
                }),
            ],
        );
    });
});
