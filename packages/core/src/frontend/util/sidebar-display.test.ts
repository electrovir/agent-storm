import {
    folderInfoShape,
    PrReviewNotReadyReason,
    PrStatus,
    type FolderInfo,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    formatAwaitedReviewersTooltip,
    formatReviewNotReadyTooltip,
    getPrRingDisplay,
    getPrRingRank,
} from './sidebar-display.js';

function createFolder({
    prStatus,
    isDirty,
}: Readonly<{
    prStatus: PrStatus;
    isDirty: boolean;
}>): FolderInfo {
    return {
        ...folderInfoShape.default,
        prUrl: prStatus === PrStatus.None ? '' : 'https://github.com/owner/name/pull/1',
        prStatus,
        git: {
            ...folderInfoShape.default.git,
            dirty: isDirty,
        },
    };
}

describe(getPrRingRank.name, () => {
    it('ranks no PR below local changes, and local changes below every open PR ring', () => {
        assert.deepEquals(
            [
                createFolder({
                    prStatus: PrStatus.None,
                    isDirty: false,
                }),
                createFolder({
                    prStatus: PrStatus.Approved,
                    isDirty: true,
                }),
                createFolder({
                    prStatus: PrStatus.Approved,
                    isDirty: false,
                }),
                createFolder({
                    prStatus: PrStatus.Merged,
                    isDirty: true,
                }),
            ].map(getPrRingRank),
            [
                -1,
                0,
                1,
                11,
            ],
        );
    });
});

describe(formatAwaitedReviewersTooltip.name, () => {
    it('lists awaited reviewer names and falls back to counts when names are missing or truncated', () => {
        function format(names: string[], count: number) {
            return formatAwaitedReviewersTooltip({
                prefix: 'PR is waiting on',
                fallback: 'PR is waiting on other reviews.',
                awaitedReviewers: {
                    count,
                    names,
                },
            });
        }

        assert.deepEquals(
            [
                format(['alice'], 1),
                format(
                    [
                        'alice',
                        'bob',
                    ],
                    2,
                ),
                format(
                    [
                        'alice',
                        'bob',
                        'carol',
                    ],
                    3,
                ),
                format(['alice'], 2),
                format(
                    [
                        'alice',
                        'bob',
                    ],
                    4,
                ),
                format([], 1),
                format([], 2),
                format([], 0),
                formatAwaitedReviewersTooltip({
                    prefix: 'PR is waiting on',
                    fallback: 'PR is waiting on other reviews.',
                    awaitedReviewers: undefined,
                }),
            ],
            [
                'PR is waiting on alice.',
                'PR is waiting on alice and bob.',
                'PR is waiting on alice, bob, and carol.',
                'PR is waiting on alice and 1 other reviewer.',
                'PR is waiting on alice, bob, and 2 other reviewers.',
                'PR is waiting on 1 other reviewer.',
                'PR is waiting on 2 other reviewers.',
                'PR is waiting on other reviews.',
                'PR is waiting on other reviews.',
            ],
        );
    });
});

describe(getPrRingDisplay.name, () => {
    it('includes awaited reviewer logins in the tooltip for AwaitingOtherReviews', () => {
        const display = getPrRingDisplay({
            ...createFolder({
                prStatus: PrStatus.AwaitingOtherReviews,
                isDirty: false,
            }),
            prAwaitedReviewers: {
                count: 2,
                names: [
                    'alice',
                    'bob',
                ],
            },
        });
        assert.strictEquals(display.tooltip, 'PR is waiting on alice and bob.');
    });

    it('explains why an awaited review is not ready yet', () => {
        const display = getPrRingDisplay({
            ...createFolder({
                prStatus: PrStatus.AwaitingReview,
                isDirty: false,
            }),
            prReviewNotReadyReason: PrReviewNotReadyReason.ChecksRunning,
        });
        assert.strictEquals(
            display.tooltip,
            'Your review is requested, but PR checks are still running.',
        );
    });

    it('explains why a re-requested review is not ready yet', () => {
        const display = getPrRingDisplay({
            ...createFolder({
                prStatus: PrStatus.ReReviewRequested,
                isDirty: false,
            }),
            prReviewNotReadyReason: PrReviewNotReadyReason.WritingReviewExplanations,
        });
        assert.strictEquals(
            display.tooltip,
            'You requested changes and were asked to review again, but AI review explanations are still being written.',
        );
    });
});

describe(formatReviewNotReadyTooltip.name, () => {
    it('falls back to the generic tooltip when no reason is provided', () => {
        assert.strictEquals(
            formatReviewNotReadyTooltip({
                prStatus: PrStatus.AwaitingReview,
                reason: undefined,
            }),
            'Your review is requested, but it is not ready to review yet.',
        );
        assert.strictEquals(
            formatReviewNotReadyTooltip({
                prStatus: PrStatus.ReReviewRequested,
                reason: undefined,
            }),
            'You requested changes and were asked to review again, but it is not ready to review yet.',
        );
    });
});
