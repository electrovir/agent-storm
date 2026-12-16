import {ManualReviewStatus, ManualReviewVerdict} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ReviewStatus, type ReviewState} from 'manual-review';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewAction} from '../review-api.js';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-manual-review-runner-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {manualReviewSkillDir, manualReviewStatePath} = await import('agent-storm-util');
const {runManualReview, submitManualReview, toStoredReviewEntry} = await import(
    './manual-review-runner.js'
);

const reviewState: ReviewState = {
    repo: 'owner/repo',
    headBranch: 'feature',
    prNumber: 7,
    prUrl: 'https://github.com/owner/repo/pull/7',
    copyPath: '/review-copy',
    headSha: 'new-head',
    status: ReviewStatus.Approved,
    isPending: false,
};

const keptComment = {
    id: 'kept',
    path: 'b.ts',
    line: 2,
    body: 'kept',
};
const comments = [
    {
        id: 'sent',
        path: 'a.ts',
        line: 1,
        body: 'sent',
    },
    keptComment,
];

const entryParams = {
    stored: {
        headSha: 'old-head',
        folder: '/old-copy',
        comments,
    },
    previousStatus: undefined,
    author: 'someone',
    originFolder: undefined,
    verdict: ManualReviewVerdict.Approve,
    sentCommentIds: [
        'sent',
    ],
} as const;

describe('trust gate', () => {
    it('refuses to run or submit a review whose source and author are untrusted', async () => {
        const reviewFolder = join(manualReviewSkillDir, 'owner', 'repo', '7');
        mkdirSync(manualReviewSkillDir, {
            recursive: true,
        });
        writeFileSync(
            manualReviewStatePath,
            JSON.stringify({
                'owner/repo': {
                    feature: {
                        prNumber: 7,
                        prUrl: reviewState.prUrl,
                        author: 'someone',
                    },
                },
            }),
        );
        const ref = {
            owner: 'owner',
            repoName: 'repo',
            number: 7,
            folder: reviewFolder,
        };
        const expectedError = {
            matchMessage: /^Trust owner\/repo \(or all of owner\) and its author someone first\./,
        };
        await assert.throws(
            runManualReview({
                ...ref,
                action: ManualReviewAction.Start,
            }),
            expectedError,
        );
        await assert.throws(
            submitManualReview({
                ...ref,
                verdict: ManualReviewVerdict.Approve,
            }),
            expectedError,
        );
    });
});

describe(toStoredReviewEntry.name, () => {
    it('removes only the sent comments once a submit posts', () => {
        const entry = toStoredReviewEntry({
            ...entryParams,
            state: reviewState,
        });
        assert.deepEquals(
            {
                status: entry.status,
                failedVerdict: entry.failedVerdict,
                headSha: entry.headSha,
                comments: entry.comments,
            },
            {
                status: ManualReviewStatus.Approved,
                failedVerdict: undefined,
                headSha: 'new-head',
                comments: [
                    keptComment,
                ],
            },
        );
    });

    it('keeps every comment and the verdict to retry when the post fails', () => {
        const entry = toStoredReviewEntry({
            ...entryParams,
            state: {
                ...reviewState,
                status: ReviewStatus.PostFailed,
            },
        });
        assert.deepEquals(
            {
                status: entry.status,
                failedVerdict: entry.failedVerdict,
                comments: entry.comments,
            },
            {
                status: ManualReviewStatus.PostFailed,
                failedVerdict: ManualReviewVerdict.Approve,
                comments,
            },
        );
    });
});
