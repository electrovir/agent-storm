import {assert} from '@augment-vir/assert';
import {awaitedForEach, getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {startPerfTrace} from 'agent-storm-util';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {dropStaleReviewFiles, findStaleReviewFiles} from './stale-review-files.js';

const exec = promisify(execFile);

async function git(folder: string, args: ReadonlyArray<string>) {
    return (
        await exec('git', [
            '-C',
            folder,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            ...args,
        ])
    ).stdout.trim();
}

/** Writes `files` and commits them, returning the new commit's hash. */
async function commitFiles(folder: string, files: Readonly<Record<string, string>>) {
    await awaitedForEach(
        getObjectTypedEntries(files),
        async ([
            path,
            contents,
        ]) => {
            await writeFile(join(folder, path), contents);
        },
    );
    await git(folder, [
        'add',
        '--all',
    ]);
    await git(folder, [
        'commit',
        '--quiet',
        '-m',
        'Change files',
    ]);
    return await git(folder, [
        'rev-parse',
        'HEAD',
    ]);
}

/**
 * The PR changes `a.txt` and reverts an edit to a path with a newline. The review branch changes
 * both paths and `b.txt`. Returns the PR's head commit.
 */
async function createReviewRepo(folder: string) {
    const revertedPath = 'c\nreviewed.txt';
    await exec('git', [
        'init',
        '--quiet',
        '--initial-branch=main',
        folder,
    ]);
    await commitFiles(folder, {
        'a.txt': 'a',
        'b.txt': 'b',
        [revertedPath]: 'c',
    });
    await git(folder, [
        'checkout',
        '--quiet',
        '-b',
        'feature',
    ]);
    await commitFiles(folder, {
        'a.txt': 'a2',
        [revertedPath]: 'c2',
    });
    const headSha = await commitFiles(folder, {
        [revertedPath]: 'c',
    });
    await git(folder, [
        'checkout',
        '--quiet',
        '-b',
        'review__feature',
        'main',
    ]);
    await commitFiles(folder, {
        'a.txt': 'a2',
        'b.txt': 'b2',
        [revertedPath]: 'c2',
    });
    return headSha;
}

async function withReviewRepo(callback: (folder: string, headSha: string) => Promise<void>) {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'stale-review-files-')));
    try {
        await callback(folder, await createReviewRepo(folder));
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(findStaleReviewFiles.name, () => {
    it('skips Git for paths that are unavailable and scans again when the directory appears', async () => {
        await withReviewRepo(async (folder, headSha) => {
            const nestedFolder = join(folder, 'nested');
            await startPerfTrace(async ({spans}) => {
                const results = await Promise.all(
                    [
                        nestedFolder,
                        join(folder, 'a.txt'),
                        join(folder, 'a.txt', 'nested'),
                    ].map((unavailableFolder) => {
                        return findStaleReviewFiles({
                            folder: unavailableFolder,
                            headSha,
                        });
                    }),
                );
                assert.deepEquals(results, [
                    [],
                    [],
                    [],
                ]);
                assert.isEmpty(spans.filter(({name}) => name.startsWith('git ')));
            });

            await mkdir(nestedFolder);
            assert.deepEquals(
                await findStaleReviewFiles({
                    folder: nestedFolder,
                    headSha,
                }),
                ['b.txt'],
            );
        });
    });

    it('skips history when the PR still changes every reviewed file', async () => {
        await withReviewRepo(async (folder, headSha) => {
            await git(folder, [
                'checkout',
                '--quiet',
                '--detach',
                'main',
            ]);
            await commitFiles(folder, {
                'a.txt': 'a2',
            });

            await startPerfTrace(async ({spans}) => {
                assert.isEmpty(
                    await findStaleReviewFiles({
                        folder,
                        headSha,
                    }),
                );
                assert.isEmpty(spans.filter(({name}) => name === 'git log'));
            });
        });
    });
    it('lists reviewed files no PR commit touches, skipping ones the PR reverted', async () => {
        await withReviewRepo(async (folder, headSha) => {
            assert.deepEquals(
                await findStaleReviewFiles({
                    folder,
                    headSha,
                }),
                [
                    'b.txt',
                ],
            );
        });
    });
    it('keeps a file the PR only changes in a merge commit', async () => {
        await withReviewRepo(async (folder) => {
            await git(folder, [
                'checkout',
                '--quiet',
                'main',
            ]);
            await commitFiles(folder, {
                'd.txt': 'd',
            });
            await git(folder, [
                'checkout',
                '--quiet',
                'feature',
            ]);
            await git(folder, [
                'merge',
                '--quiet',
                '--no-commit',
                'main',
            ]);
            const headSha = await commitFiles(folder, {
                'b.txt': 'b2',
            });
            await git(folder, [
                'checkout',
                '--quiet',
                'review__feature',
            ]);
            assert.deepEquals(
                await findStaleReviewFiles({
                    folder,
                    headSha,
                }),
                [],
            );
        });
    });
    it('is empty when the PR head commit is missing', async () => {
        await withReviewRepo(async (folder) => {
            assert.deepEquals(
                await findStaleReviewFiles({
                    folder,
                    headSha: '0000000000000000000000000000000000000000',
                }),
                [],
            );
        });
    });
});

describe(dropStaleReviewFiles.name, () => {
    it('drops only the stale files and keeps the reviewed commits', async () => {
        await withReviewRepo(async (folder, headSha) => {
            await git(folder, [
                'config',
                'user.name',
                'Test',
            ]);
            await git(folder, [
                'config',
                'user.email',
                'test@example.com',
            ]);
            /** A reviewed new file that the PR has since renamed away. */
            const reviewedTip = await commitFiles(folder, {
                '[old].txt': '',
            });
            await dropStaleReviewFiles({
                folder,
                headSha,
            });
            assert.deepEquals(
                {
                    staleFiles: await findStaleReviewFiles({
                        folder,
                        headSha,
                    }),
                    droppedFiles: await git(folder, [
                        'diff',
                        '--name-only',
                        '--no-renames',
                        reviewedTip,
                        'HEAD',
                    ]),
                    reviewedTip: await git(folder, [
                        'rev-parse',
                        'HEAD~1',
                    ]),
                },
                {
                    staleFiles: [],
                    droppedFiles: '[old].txt\nb.txt',
                    reviewedTip,
                },
            );
        });
    });
});
