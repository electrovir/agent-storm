import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {defineShape} from 'object-shape-tester';
import {
    findManualReviewEntry,
    listManualReviewEntries,
    readManualReviewFileSnapshot,
} from './manual-review-file.js';

async function withStateDir(callback: (stateDir: string) => Promise<void>) {
    const stateDir = await mkdtemp(join(await realpath(tmpdir()), 'agent-storm-review-state-'));
    try {
        await callback(stateDir);
    } finally {
        await rm(stateDir, {
            recursive: true,
            force: true,
        });
    }
}

describe(readManualReviewFileSnapshot.name, () => {
    it('reuses the parsed file until its contents or path change', async () => {
        await withStateDir(async (stateDir) => {
            const firstPath = join(stateDir, 'first.json');
            const secondPath = join(stateDir, 'second.json');
            const contents = JSON.stringify({
                'owner/repo': {
                    branch: {},
                },
            });
            await writeFile(firstPath, contents);
            await writeFile(secondPath, contents);

            const first = await readManualReviewFileSnapshot(firstPath);
            const unchanged = await readManualReviewFileSnapshot(firstPath);
            await writeFile(firstPath, '{}');
            const rewritten = await readManualReviewFileSnapshot(firstPath);
            const otherPath = await readManualReviewFileSnapshot(secondPath);

            assert.strictEquals(unchanged, first);
            assert.deepEquals(rewritten, {});
            assert.notStrictEquals(otherPath, rewritten);
            assert.deepEquals(otherPath, JSON.parse(contents));
        });
    });

    it('is empty when the file does not exist', async () => {
        await withStateDir(async (stateDir) => {
            assert.deepEquals(
                await readManualReviewFileSnapshot(join(stateDir, 'missing.json')),
                {},
            );
        });
    });
});

describe(listManualReviewEntries.name, () => {
    const entryShape = defineShape({
        status: '',
    });
    const file = {
        'owner/repo': {
            main: {
                status: 'started',
            },
            feature: {
                status: 'approved',
            },
            broken: {
                status: 5,
            },
        },
        'not-a-repo-key': {
            main: {
                status: 'started',
            },
        },
        'other/repo': {
            feature: {
                status: 'started',
            },
        },
    };

    it('lists valid entries from well-formed repo keys', () => {
        assert.deepEquals(
            listManualReviewEntries({
                file,
                entryShape,
            }).map(({owner, repoName, branchName, entry}) => {
                return [
                    `${owner}/${repoName}`,
                    branchName,
                    entry.status,
                ];
            }),
            [
                [
                    'owner/repo',
                    'main',
                    'started',
                ],
                [
                    'owner/repo',
                    'feature',
                    'approved',
                ],
                [
                    'other/repo',
                    'feature',
                    'started',
                ],
            ],
        );
    });

    it('filters to one branch across repos, and finds nothing for an unknown branch', () => {
        assert.deepEquals(
            [
                'feature',
                'missing',
            ].map((branchName) => {
                return listManualReviewEntries({
                    file,
                    entryShape,
                    branchName,
                }).map(({owner}) => owner);
            }),
            [
                [
                    'owner',
                    'other',
                ],
                [],
            ],
        );
    });
});

describe(findManualReviewEntry.name, () => {
    it('uses the current snapshot order for case variants of the same repository', async () => {
        await withStateDir(async (stateDir) => {
            const statePath = join(stateDir, 'state.json');
            const entry = {
                prNumber: 7,
            };
            const earlier = {
                'Owner/Repo': {
                    first: entry,
                },
            };
            const later = {
                'owner/repo': {
                    second: entry,
                },
            };
            const target = {
                owner: 'owner',
                repoName: 'repo',
                number: 7,
                entryShape: defineShape({
                    prNumber: 0,
                }),
            };
            await writeFile(
                statePath,
                JSON.stringify({
                    ...earlier,
                    ...later,
                }),
            );
            const firstSnapshot = await readManualReviewFileSnapshot(statePath);
            const firstMatch = findManualReviewEntry({
                ...target,
                file: firstSnapshot,
            });
            await writeFile(
                statePath,
                JSON.stringify({
                    ...later,
                    ...earlier,
                }),
            );
            assert.deepEquals(
                [
                    firstMatch?.branchName,
                    findManualReviewEntry({
                        ...target,
                        file: await readManualReviewFileSnapshot(statePath),
                    })?.branchName,
                    findManualReviewEntry({
                        ...target,
                        file: firstSnapshot,
                    })?.branchName,
                ],
                [
                    'first',
                    'second',
                    'first',
                ],
            );
        });
    });

    it('returns the first valid matching PR across case variants of a repository', () => {
        const entry = {
            prNumber: 7,
            status: 'started',
        };
        assert.deepEquals(
            findManualReviewEntry({
                file: {
                    'Owner/Repo': {
                        broken: {
                            prNumber: 7,
                        },
                        other: {
                            ...entry,
                            prNumber: 8,
                        },
                        feature: entry,
                    },
                    'owner/repo': {
                        feature: {
                            ...entry,
                            status: 'approved',
                        },
                    },
                },
                entryShape: defineShape({
                    prNumber: 0,
                    status: '',
                }),
                owner: 'owner',
                repoName: 'repo',
                number: 7,
            }),
            {
                owner: 'Owner',
                repoName: 'Repo',
                branchName: 'feature',
                entry,
            },
        );
    });
});
