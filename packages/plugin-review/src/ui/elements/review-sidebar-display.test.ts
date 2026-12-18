import {reviewQueuePrShape, reviewQueueResponseShape} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {PrQueueKind} from '../../util/pr-queues.js';
import {filterPullRequestsBySearch, findNextListedPullRequest} from './review-sidebar-display.js';

describe(filterPullRequestsBySearch.name, () => {
    it('reuses normalized searches and restores matches when the query broadens', () => {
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
        assert.deepEquals(filterPullRequestsBySearch(pullRequests, 'the layout'), [
            layout,
        ]);
        assert.deepEquals(filterPullRequestsBySearch(pullRequests, ' L '), pullRequests);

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

describe(findNextListedPullRequest.name, () => {
    const otherRepoPr = {
        ...reviewQueuePrShape.default,
        owner: 'owner',
        repoName: 'second',
        number: 1,
    };
    const firstPr = {
        ...otherRepoPr,
        repoName: 'first',
        number: 2,
    };
    const hiddenPr = {
        ...firstPr,
        number: 3,
    };
    const queues = {
        [PrQueueKind.Review]: {
            queue: {
                ...reviewQueueResponseShape.default,
                pullRequests: [
                    otherRepoPr,
                    firstPr,
                    hiddenPr,
                ],
            },
            loadError: undefined,
        },
        [PrQueueKind.Local]: {
            queue: undefined,
            loadError: undefined,
        },
    };

    it('takes the next row in the same repository before moving to another repository', () => {
        assert.strictEquals(
            findNextListedPullRequest({
                pullRequest: firstPr,
                queues,
                queueKind: PrQueueKind.Review,
                hiddenPullRequests: [],
            }),
            hiddenPr,
        );
    });

    it('ignores the same PR number in another repository when the current PR is unlisted', () => {
        assert.isUndefined(
            findNextListedPullRequest({
                pullRequest: {
                    ...otherRepoPr,
                    number: firstPr.number,
                },
                queues,
                queueKind: PrQueueKind.Review,
                hiddenPullRequests: [],
            }),
        );
    });

    it('follows the sidebar order, skipping hidden rows', () => {
        assert.deepEquals(
            [
                firstPr,
                otherRepoPr,
            ].map((pullRequest) => {
                return findNextListedPullRequest({
                    pullRequest,
                    queues,
                    queueKind: PrQueueKind.Review,
                    hiddenPullRequests: [
                        'owner/first/3',
                    ],
                });
            }),
            [
                otherRepoPr,
                undefined,
            ],
        );
    });
});
