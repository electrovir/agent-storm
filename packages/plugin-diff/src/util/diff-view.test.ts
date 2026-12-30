import {DiffView, ManualReviewStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {resolveDiffView} from './diff-view.js';

const startedReview = {
    status: ManualReviewStatus.Started,
    isPending: false,
    lastUpdatedAt: 1,
};

describe(resolveDiffView.name, () => {
    const baseParams = {
        chosen: DiffView.ManualReview,
        hasChanges: true,
        reviewCopyFolder: undefined,
        review: undefined,
        isManualReviewStarting: false,
        hasPullRequest: false,
    } as const;

    it('falls back to a view with something to show', () => {
        assert.strictEquals(resolveDiffView(baseParams).diffView, DiffView.Source);
    });

    it('keeps a chosen manual review while it is starting or available', () => {
        assert.deepEquals(
            [
                resolveDiffView({
                    ...baseParams,
                    isManualReviewStarting: true,
                }).diffView,
                resolveDiffView({
                    ...baseParams,
                    hasChanges: false,
                    reviewCopyFolder: '/repos/copy',
                    review: startedReview,
                }).diffView,
            ],
            [
                DiffView.ManualReview,
                DiffView.ManualReview,
            ],
        );
    });

    it('keeps source or pull request when both are available', () => {
        assert.deepEquals(
            [
                resolveDiffView({
                    ...baseParams,
                    chosen: DiffView.Source,
                    hasPullRequest: true,
                }).diffView,
                resolveDiffView({
                    ...baseParams,
                    chosen: DiffView.PullRequest,
                    hasPullRequest: true,
                }).diffView,
            ],
            [
                DiffView.Source,
                DiffView.PullRequest,
            ],
        );
    });
});
