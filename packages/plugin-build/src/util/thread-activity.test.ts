import {PrStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isReviewTabsWanted} from './thread-activity.js';

describe(isReviewTabsWanted.name, () => {
    it('wants review tabs for a PR the viewer must review, or a thread with no messages', () => {
        assert.deepEquals(
            [
                {
                    userMessageCount: 3,
                    prStatus: PrStatus.AwaitingReview,
                },
                {
                    userMessageCount: 0,
                    prStatus: PrStatus.ChecksFailed,
                },
                {
                    userMessageCount: 3,
                    prStatus: PrStatus.ChecksFailed,
                },
            ].map(({userMessageCount, prStatus}) => {
                return isReviewTabsWanted({
                    thread: {
                        userMessageCount,
                    },
                    folder: {
                        prUrl: 'https://github.com/owner/repo/pull/1',
                        prStatus,
                    },
                });
            }),
            [
                true,
                true,
                false,
            ],
        );
    });

    it('wants no review tabs without a PR', () => {
        assert.isFalse(
            isReviewTabsWanted({
                thread: {
                    userMessageCount: 0,
                },
                folder: {
                    prUrl: undefined,
                    prStatus: PrStatus.None,
                },
            }),
        );
    });
});
