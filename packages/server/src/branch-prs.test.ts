import {PrStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {afterEach, mock} from 'node:test';
import {
    applyHeldPrStatus,
    holdPrStatus,
    readBranchPrStatus,
    recordBranchPr,
    repoPrCache,
} from './branch-prs.js';
import {type PrInfo} from './git.js';

const url = 'https://github.com/owner/repo/pull/1';
const repo = {
    owner: 'owner',
    name: 'repo',
    branchName: 'branch',
};

function createPr(overrides: Partial<PrInfo> = {}): PrInfo {
    return {
        url,
        status: PrStatus.AwaitingReview,
        ...overrides,
    };
}

describe('held PR status', () => {
    afterEach(() => {
        holdPrStatus({
            url,
            status: undefined,
        });
        mock.restoreAll();
    });

    it('replaces a status GitHub has not caught up on until the hold expires', () => {
        const nowMs = 1_000_000;
        const dateNow = mock.method(Date, 'now', () => nowMs);
        holdPrStatus({
            url,
            status: PrStatus.ChangesRequested,
        });

        assert.strictEquals(applyHeldPrStatus(createPr()).status, PrStatus.ChangesRequested);

        dateNow.mock.mockImplementation(() => nowMs + 15 * 60_000 + 1);
        assert.strictEquals(applyHeldPrStatus(createPr()).status, PrStatus.AwaitingReview);
    });

    it('ends the hold once GitHub reports a status the hold does not stand in for', () => {
        holdPrStatus({
            url,
            status: PrStatus.ChangesRequested,
        });

        assert.strictEquals(
            applyHeldPrStatus(
                createPr({
                    status: PrStatus.Merged,
                }),
            ).status,
            PrStatus.Merged,
        );
        assert.strictEquals(applyHeldPrStatus(createPr()).status, PrStatus.AwaitingReview);
    });
});

describe(recordBranchPr.name, () => {
    afterEach(() => {
        repoPrCache.clear();
    });

    it('keeps recorded fields the new answer leaves undefined for the same PR', () => {
        recordBranchPr({
            ...repo,
            prInfo: createPr({
                awaitedReviewers: {
                    count: 2,
                    names: [
                        'alice',
                        'bob',
                    ],
                },
            }),
        });
        const updated = recordBranchPr({
            ...repo,
            prInfo: createPr({
                status: PrStatus.Approved,
                awaitedReviewers: undefined,
            }),
        });

        assert.deepEquals(updated, {
            url,
            status: PrStatus.Approved,
            awaitedReviewers: {
                count: 2,
                names: [
                    'alice',
                    'bob',
                ],
            },
        });
    });

    it('reuses the recorded PR when a partial update leaves it unchanged', () => {
        const recorded = recordBranchPr({
            ...repo,
            prInfo: createPr({
                awaitedReviewers: {
                    count: 0,
                    names: [],
                },
            }),
        });

        assert.strictEquals(
            recordBranchPr({
                ...repo,
                prInfo: createPr(),
            }),
            recorded,
        );
    });

    it('drops the recorded fields when the branch now has a different PR', () => {
        recordBranchPr({
            ...repo,
            prInfo: createPr({
                awaitedReviewers: {
                    count: 2,
                    names: [],
                },
            }),
        });
        const otherUrl = 'https://github.com/owner/repo/pull/2';
        const updated = recordBranchPr({
            ...repo,
            prInfo: createPr({
                url: otherUrl,
            }),
        });

        assert.deepEquals(updated, {
            url: otherUrl,
            status: PrStatus.AwaitingReview,
        });
    });
});

describe(readBranchPrStatus.name, () => {
    afterEach(() => {
        repoPrCache.clear();
    });

    it('reads no status once the awaited reviewers differ from the recorded ones', () => {
        recordBranchPr({
            ...repo,
            prInfo: createPr({
                awaitedReviewers: {
                    count: 1,
                    names: [
                        'alice',
                    ],
                },
            }),
        });

        assert.deepEquals(
            [
                'alice',
                'bob',
            ].map((name) => {
                return readBranchPrStatus({
                    ...repo,
                    url,
                    awaitedReviewers: {
                        count: 1,
                        names: [
                            name,
                        ],
                    },
                });
            }),
            [
                PrStatus.AwaitingReview,
                undefined,
            ],
        );
    });
});
