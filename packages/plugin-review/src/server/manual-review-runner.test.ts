import {ManualReviewStatus, ManualReviewVerdict} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {randomString} from '@augment-vir/common';
import {runShellCommand} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {assertNoDefunctChildren} from 'agent-storm-util/src/defunct-processes.mock.js';
import {ReviewStatus, type ReviewState} from 'manual-review';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewAction} from '../review-api.js';
import {ManualReviewProcessMethod} from './manual-review-process-call.js';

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
const {runInManualReviewProcess, runManualReview, submitManualReview, toStoredReviewEntry} =
    await import('./manual-review-runner.js');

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
const sentComment = {
    id: 'sent',
    path: 'a.ts',
    line: 1,
    body: 'sent',
};
const comments = [
    sentComment,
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
    sentCommentsById: Map.groupBy([sentComment], ({id}) => id),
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

    it('keeps a draft edited while its earlier version was posting', () => {
        const editedComment = {
            ...sentComment,
            body: 'edited while posting',
        };
        const entry = toStoredReviewEntry({
            ...entryParams,
            stored: {
                ...entryParams.stored,
                comments: [
                    editedComment,
                    keptComment,
                ],
            },
            state: reviewState,
        });
        assert.deepEquals(entry.comments, [
            editedComment,
            keptComment,
        ]);
    });
});

describe(runInManualReviewProcess.name, () => {
    it('leaves no defunct process after loading a TS rules config', async () => {
        const repoDir = join(dataDir, 'repo');
        mkdirSync(repoDir);
        /** No forge is known for this host, so the run stops right after it loads the config. */
        await runShellCommand(
            'git init --quiet && git remote add origin https://git.invalid/owner/repo.git',
            {
                cwd: repoDir,
                rejectOnError: true,
            },
        );
        writeFileSync(
            join(repoDir, 'manual-review.config.ts'),
            /** Tsx only starts esbuild for text it hasn't compiled before. */
            `// ${randomString()}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(repoDir, 'loaded'))}, ''); export default {};`,
        );
        await assert.throws(
            runInManualReviewProcess({
                repoDir,
                reviewCopiesDir: dataDir,
                reviewFolder: repoDir,
                call: {
                    method: ManualReviewProcessMethod.Reset,
                },
                onReviewStateChange() {},
            }),
            {
                matchMessage: 'git.invalid',
            },
        );
        assert.isTrue(existsSync(join(repoDir, 'loaded')));
        await assertNoDefunctChildren();
    });
});
