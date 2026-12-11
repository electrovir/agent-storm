import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {relativeTime} from './relative-time.js';

describe(relativeTime.name, () => {
    it('returns the raw string when it does not parse', () => {
        assert.strictEquals(
            relativeTime({
                createdAt: 'not a date',
            }),
            'not a date',
        );
    });

    it('re-parses an item whose timestamp changed since it was cached', () => {
        const item = {
            createdAt: '2020-01-01T00:00:00Z',
        };
        const first = relativeTime(item);
        item.createdAt = '2020-01-01T00:00:00.000Z';
        assert.strictEquals(relativeTime(item), first);

        item.createdAt = 'not a date';
        assert.strictEquals(relativeTime(item), 'not a date');
    });
});
