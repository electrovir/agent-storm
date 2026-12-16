import {PrStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {afterEach, mock} from 'node:test';
import {applyHeldPrStatus, holdPrStatus, recordBranchPr, repoPrCache} from './branch-prs.js';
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
                awaitedReviewerCount: 2,
            }),
        });
        const updated = recordBranchPr({
            ...repo,
            prInfo: createPr({
                status: PrStatus.Approved,
                awaitedReviewerCount: undefined,
            }),
        });

        assert.deepEquals(updated, {
            url,
            status: PrStatus.Approved,
            awaitedReviewerCount: 2,
        });
    });

    it('reuses the recorded PR when a partial update leaves it unchanged', () => {
        const recorded = recordBranchPr({
            ...repo,
            prInfo: createPr({
                awaitedReviewerCount: 0,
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
                awaitedReviewerCount: 2,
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
