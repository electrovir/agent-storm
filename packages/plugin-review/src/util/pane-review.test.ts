import {ManualReviewStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isReviewBusy} from './pane-review.js';

const idleState = {
    review: {
        status: ManualReviewStatus.Started,
        isPending: false,
        lastUpdatedAt: 1,
    },
    verdictSentAt: undefined,
    isActionRunning: false,
    isReviewRunning: false,
} as const;

describe(isReviewBusy.name, () => {
    it('allows actions on an idle review', () => {
        assert.isFalse(isReviewBusy(idleState));
    });
    it('blocks actions while the server starts a review that has no recorded state yet', () => {
        assert.isTrue(
            isReviewBusy({
                ...idleState,
                review: undefined,
                isReviewRunning: true,
            }),
        );
    });
    it('blocks actions until a sent verdict changes the review', () => {
        assert.deepEquals(
            [
                1,
                0,
            ].map((verdictSentAt) => {
                return isReviewBusy({
                    ...idleState,
                    verdictSentAt,
                });
            }),
            [
                true,
                false,
            ],
        );
    });
    it('blocks actions while the review is pending or a local action runs', () => {
        assert.deepEquals(
            [
                isReviewBusy({
                    ...idleState,
                    review: {
                        ...idleState.review,
                        isPending: true,
                    },
                }),
                isReviewBusy({
                    ...idleState,
                    isActionRunning: true,
                }),
            ],
            [
                true,
                true,
            ],
        );
    });
});
