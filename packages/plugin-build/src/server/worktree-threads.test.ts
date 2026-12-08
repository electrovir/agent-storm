import {folderInfoShape} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {findUnthreadedWorktrees} from './worktree-threads.js';

describe(findUnthreadedWorktrees.name, () => {
    it('returns linked worktrees on a branch that no thread runs in', async () => {
        const root = await mkdtemp(join(tmpdir(), 'worktree-threads-'));
        try {
            const folderPaths = {
                unthreaded: join(root, 'unthreaded'),
                threaded: join(root, 'threaded'),
                detached: join(root, 'detached'),
                clone: join(root, 'clone'),
            };
            await Promise.all(
                [
                    folderPaths.unthreaded,
                    folderPaths.threaded,
                    folderPaths.detached,
                ].map(async (folder) => {
                    await mkdir(folder);
                    await writeFile(join(folder, '.git'), 'points at the repo');
                }),
            );
            await mkdir(join(folderPaths.clone, '.git'), {
                recursive: true,
            });

            const worktrees = await findUnthreadedWorktrees({
                folders: [
                    folderPaths.unthreaded,
                    folderPaths.threaded,
                    folderPaths.detached,
                    folderPaths.clone,
                ].map((path) => {
                    return {
                        ...folderInfoShape.default,
                        path,
                        parentRepoPath: root,
                        branch: path === folderPaths.detached ? undefined : 'some-branch',
                    };
                }),
                findFoldersWithSidebarThreads(paths) {
                    assert.deepEquals(paths, [
                        folderPaths.unthreaded,
                        folderPaths.threaded,
                        folderPaths.clone,
                    ]);
                    return new Set([
                        folderPaths.threaded,
                    ]);
                },
            });

            assert.deepEquals(
                worktrees.map(({path}) => path),
                [
                    folderPaths.unthreaded,
                ],
            );
        } finally {
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });

    it('skips folders outside a worktree root', async () => {
        assert.deepEquals(
            await findUnthreadedWorktrees({
                folders: [
                    {
                        ...folderInfoShape.default,
                        path: '/repos/app',
                        branch: 'main',
                    },
                ],
                findFoldersWithSidebarThreads(paths) {
                    assert.isLengthExactly(paths, 0);
                    return new Set<string>();
                },
            }),
            [],
        );
    });
});
