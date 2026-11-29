import {PaneStatus, ThreadOrigin} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {readReviewThreadStatusLookup} from './review-threads.js';

describe(readReviewThreadStatusLookup.name, () => {
    it('resolves an empty folder list while Build is unavailable', async () => {
        const lookup = await readReviewThreadStatusLookup({
            folders: [],
            origin: ThreadOrigin.Review,
        });

        assert.strictEquals(lookup('/review'), PaneStatus.None);
    });
});
