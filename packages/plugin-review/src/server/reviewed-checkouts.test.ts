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
    it('keeps an unmatched result for each branch when no checkout is a candidate', async () => {
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'feature',
        };
        assert.deepEquals(
            await findReviewedCheckouts({
                deps: {
                    listFolderPrStatuses() {
                        return [
                            {
                                path: '/fixture/checkout',
                                branch: 'main',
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
                        branchName: 'other-feature',
                    },
                ],
            }),
            [
                undefined,
                undefined,
            ],
        );
    });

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

    it('starts every candidate read when a remote lookup throws synchronously', async () => {
        const paths = [
            '/fixture/failing',
            '/fixture/next',
        ];
        const readPaths: string[] = [];
        setReviewHost({
            ...testReviewHost,
            getRepoSlug(path) {
                readPaths.push(path);
                if (path === paths[0]) {
                    throw new Error('Fixture remote lookup failed.');
                }
                return Promise.resolve(null);
            },
        });
        try {
            await assert.throws(
                findReviewedCheckouts({
                    deps: {
                        listFolderPrStatuses() {
                            return paths.map((path) => {
                                return {
                                    path,
                                    branch: 'feature',
                                    prUrl: null,
                                    prStatus: PrStatus.None,
                                };
                            });
                        },
                    },
                    branches: [
                        {
                            owner: 'owner',
                            repoName: 'repo',
                            branchName: 'feature',
                        },
                    ],
                }),
                {
                    matchMessage: 'Fixture remote lookup failed.',
                },
            );
            assert.deepEquals(readPaths, paths);
        } finally {
            setReviewHost(undefined);
        }
    });

    it('reads current remotes and uses new folder snapshots for the same assigned branches', async () => {
        const branch = {
            owner: 'owner',
            repoName: 'repo',
            branchName: 'Feature',
        };
        function createFolders(path: string) {
            return Object.freeze([
                Object.freeze({
                    path,
                    branch: branch.branchName,
                    prUrl: null,
                    prStatus: PrStatus.None,
                }),
            ]);
        }
        const firstFolders = createFolders('/fixture/first');
        const nextFolders = createFolders('/fixture/next');
        const current = {
            folders: firstFolders,
            owner: branch.owner,
        };
        const deps = {
            listFolderPrStatuses() {
                return current.folders;
            },
        };
        const request = {
            deps,
            branches: [
                branch,
            ],
        };
        setReviewHost({
            ...testReviewHost,
            getRepoSlug() {
                return Promise.resolve({
                    owner: current.owner,
                    name: branch.repoName,
                });
            },
        });
        try {
            const first = await findReviewedCheckouts(request);
            current.owner = 'other';
            const changedRemote = await findReviewedCheckouts(request);
            current.owner = branch.owner;
            current.folders = nextFolders;
            const changedLayout = await findReviewedCheckouts(request);
            assert.deepEquals(
                [
                    first,
                    changedRemote,
                    changedLayout,
                ],
                [
                    ['/fixture/first'],
                    [undefined],
                    ['/fixture/next'],
                ],
            );
        } finally {
            setReviewHost(undefined);
        }
    });

    it('finds the candidates again when the requested branch changes for one snapshot', async () => {
        const folders = Object.freeze(
            [
                'first',
                'second',
            ].map((branchName) => {
                return Object.freeze({
                    path: `/fixture/${branchName}`,
                    branch: branchName,
                    prUrl: null,
                    prStatus: PrStatus.None,
                });
            }),
        );
        async function findBranch(branchName: string) {
            return await findReviewedCheckouts({
                deps: {
                    listFolderPrStatuses() {
                        return folders;
                    },
                },
                branches: [
                    {
                        owner: 'owner',
                        repoName: 'repo',
                        branchName,
                    },
                ],
            });
        }
        setReviewHost({
            ...testReviewHost,
            getRepoSlug() {
                return Promise.resolve({
                    owner: 'owner',
                    name: 'repo',
                });
            },
        });
        try {
            assert.deepEquals(
                [
                    await findBranch('first'),
                    await findBranch('second'),
                ],
                [
                    ['/fixture/first'],
                    ['/fixture/second'],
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
