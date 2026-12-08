import {reviewQueuePrShape} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {filterPullRequestsBySearch} from './review-sidebar-display.js';

describe(filterPullRequestsBySearch.name, () => {
    it('reuses a search for the same list and normalized query', () => {
        const layout = {
            ...reviewQueuePrShape.default,
            number: 1,
            title: 'Fix the layout',
        };
        const logs = {
            ...layout,
            number: 2,
            title: 'Add logs',
        };
        const pullRequests = [
            layout,
            logs,
        ];
        const matches = filterPullRequestsBySearch(pullRequests, ' layout ');
        assert.deepEquals(matches, [
            layout,
        ]);
        assert.strictEquals(filterPullRequestsBySearch(pullRequests, 'LAYOUT'), matches);

        const updated = {
            ...logs,
            title: 'Log layout changes',
        };
        assert.deepEquals(
            filterPullRequestsBySearch(
                [
                    updated,
                ],
                'layout',
            ),
            [
                updated,
            ],
        );
        assert.deepEquals(filterPullRequestsBySearch(pullRequests, 'logs'), [
            logs,
        ]);
    });
});
