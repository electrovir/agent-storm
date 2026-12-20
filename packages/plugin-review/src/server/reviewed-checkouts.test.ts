import {PrStatus} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {setReviewHost} from './review-host.js';
import {testReviewHost} from './review-host.mock.js';
import {findReviewedCheckouts} from './reviewed-checkouts.js';

const exec = promisify(execFile);

describe(findReviewedCheckouts.name, () => {
    it('keeps the first matching checkout for repeated requests', async () => {
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'Feature',
        };
        setReviewHost({
            ...testReviewHost,
            getRepoSlug() {
                return Promise.resolve({
                    owner: 'Owner',
                    name: 'Repo',
                });
            },
        });
        try {
            assert.deepEquals(
                await findReviewedCheckouts({
                    deps: {
                        listFolderPrStatuses() {
                            return [
                                '/fixture/first',
                                '/fixture/second',
                            ].map((path) => {
                                return {
                                    path,
                                    branch: branch.branchName,
                                    prUrl: null,
                                    prStatus: PrStatus.None,
                                };
                            });
                        },
                    },
                    branches: [
                        branch,
                        {
                            ...branch,
                            owner: 'OWNER',
                        },
                    ],
                }),
                [
                    '/fixture/first',
                    '/fixture/first',
                ],
            );
        } finally {
            setReviewHost(undefined);
        }
    });

    it('matches differently cased GitHub remotes and keeps branch names case-sensitive', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'watch-checkout-'));
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'Feature',
        };
        setReviewHost(testReviewHost);
        try {
            await exec('git', [
                'init',
                '--quiet',
                `--initial-branch=${branch.branchName}`,
                folder,
            ]);
            await exec('git', [
                '-C',
                folder,
                'remote',
                'add',
                'origin',
                'git@github.com:Owner/Repo.git',
            ]);
            const localBranch = await testReviewHost.getCurrentBranch(folder);
            assert.deepEquals(
                await findReviewedCheckouts({
                    deps: {
                        listFolderPrStatuses() {
                            return [
                                {
                                    path: folder,
                                    branch: localBranch,
                                    prUrl: null,
                                    prStatus: PrStatus.None,
                                },
                            ];
                        },
                    },
                    branches: [
                        branch,
                        {
                            ...branch,
                            branchName: branch.branchName.toLowerCase(),
                        },
                        {
                            ...branch,
                            repoName: 'other-repo',
                        },
                    ],
                }),
                [
                    folder,
                    undefined,
                    undefined,
                ],
            );
        } finally {
            setReviewHost(undefined);
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});
