import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {findUnthreadedWorktrees} from './worktree-threads.js';

describe(findUnthreadedWorktrees.name, () => {
    it('returns linked worktrees that no thread runs in', async () => {
        const root = await mkdtemp(join(tmpdir(), 'worktree-threads-'));
        try {
            const folderPaths = {
                unthreaded: join(root, 'unthreaded'),
                threaded: join(root, 'threaded'),
                missing: join(root, 'missing'),
                clone: join(root, 'clone'),
            };
            await Promise.all(
                [
                    folderPaths.unthreaded,
                    folderPaths.threaded,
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
                    folderPaths.clone,
                    folderPaths.missing,
                ].map((path) => {
                    return {
                        path,
                        name: 'Worktree',
                        branch: 'some-branch',
                    };
                }),
                findFoldersWithSidebarThreads(paths) {
                    assert.deepEquals(paths, [
                        folderPaths.unthreaded,
                        folderPaths.threaded,
                        folderPaths.clone,
                        folderPaths.missing,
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
});
