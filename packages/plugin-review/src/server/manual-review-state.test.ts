// cspell:words fcwd
import {ManualReviewStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    isInReviewFolder,
    parseLsofFolders,
    readManualReviewStateLookup,
} from './manual-review-state.js';

describe(readManualReviewStateLookup.name, () => {
    it('ignores reviews of a different PR on the same branch', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'manual-review-state-'));
        const statePath = join(folder, 'state.json');
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'feature',
        };
        const review = {
            status: ManualReviewStatus.Started,
            isPending: false,
            lastUpdatedAt: 123,
            headSha: 'reviewed-head',
            folder: '/review-copy',
        };
        const originalPrUrl = 'https://github.com/owner/repo/pull/17';
        try {
            await writeFile(
                statePath,
                JSON.stringify({
                    'owner/repo': {
                        feature: {
                            ...review,
                            prNumber: 17,
                            prUrl: originalPrUrl,
                        },
                        legacy: review,
                    },
                }),
            );
            const findReview = await readManualReviewStateLookup(statePath);
            assert.deepEquals(
                [
                    findReview({
                        ...branch,
                        number: 17,
                        url: originalPrUrl,
                    }),
                    findReview({
                        ...branch,
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        url: 'https://github.com/owner/repo/pull/18',
                    }),
                    findReview({
                        ...branch,
                        branchName: 'legacy',
                        number: 18,
                    }),
                ],
                [
                    review,
                    undefined,
                    undefined,
                    review,
                ],
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('matches an alternate repo spelling for the same PR and exact branch', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'manual-review-state-'));
        const statePath = join(folder, 'state.json');
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'feature',
        };
        const review = {
            status: ManualReviewStatus.Started,
            isPending: true,
            lastUpdatedAt: 456,
            headSha: 'current-head',
            folder: '/review-copy',
        };
        const previousReview = {
            ...review,
            status: ManualReviewStatus.Approved,
            isPending: false,
            lastUpdatedAt: 123,
            headSha: 'previous-head',
        };
        const prUrl = 'https://github.com/Owner/Repo/pull/18';
        const currentEntry = {
            ...review,
            prNumber: 18,
            prUrl,
        };
        try {
            await writeFile(
                statePath,
                JSON.stringify({
                    'owner/repo': {
                        feature: {
                            ...previousReview,
                            prNumber: 17,
                            prUrl: 'https://github.com/Owner/Repo/pull/17',
                        },
                    },
                    'Owner/Repo': {
                        feature: currentEntry,
                        ['__proto__']: currentEntry,
                    },
                }),
            );
            const findReview = await readManualReviewStateLookup(statePath);
            assert.deepEquals(
                [
                    findReview({
                        ...branch,
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        url: prUrl,
                    }),
                    findReview({
                        ...branch,
                        owner: 'OWNER',
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        owner: 'OWNER',
                    }),
                    findReview(branch),
                    findReview({
                        ...branch,
                        number: 17,
                    }),
                    findReview({
                        ...branch,
                        number: 19,
                    }),
                    findReview({
                        ...branch,
                        branchName: 'Feature',
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        repoName: 'other',
                        number: 18,
                    }),
                    findReview({
                        ...branch,
                        branchName: '__proto__',
                        number: 18,
                    }),
                ],
                [
                    review,
                    review,
                    review,
                    undefined,
                    previousReview,
                    previousReview,
                    undefined,
                    undefined,
                    undefined,
                    review,
                ],
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(parseLsofFolders.name, () => {
    it('pairs each pid with the path listed after it', () => {
        assert.deepEquals(
            parseLsofFolders(
                [
                    'p101',
                    'fcwd',
                    'n/reviews/owner/repo/1',
                    'p202',
                    'fcwd',
                    'n/reviews/owner/repo/2',
                    '',
                ].join('\n'),
            ),
            {
                '101': '/reviews/owner/repo/1',
                '202': '/reviews/owner/repo/2',
            },
        );
    });

    it('skips a path listed before any pid', () => {
        assert.deepEquals(
            parseLsofFolders(
                [
                    'n/orphan',
                    'p101',
                    'n/reviews/owner/repo/1',
                ].join('\n'),
            ),
            {
                '101': '/reviews/owner/repo/1',
            },
        );
    });
});

describe(isInReviewFolder.name, () => {
    it('counts the folder itself and its subfolders, but not a sibling', () => {
        assert.deepEquals(
            [
                '/reviews/owner/repo/1',
                '/reviews/owner/repo/1/src',
                '/reviews/owner/repo/12',
            ].map((cwd) => {
                return isInReviewFolder({
                    folder: '/reviews/owner/repo/1',
                    cwd,
                });
            }),
            [
                true,
                true,
                false,
            ],
        );
    });
});
