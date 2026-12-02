import {type FolderInfo} from '@agent-storm/common';
import {awaitedFilter} from '@augment-vir/common';
import {normalizePath} from 'agent-storm-util';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';

/**
 * The sidebar's git worktrees that no sidebar thread, archived ones included, has run in, such as
 * the ones a script made with `git worktree add`. Skips a worktree on a detached HEAD, since a
 * thread can only delete a worktree it knows the branch of.
 */
export async function findUnthreadedWorktrees({
    folders,
    threadFolders,
}: Readonly<{
    folders: ReadonlyArray<Readonly<FolderInfo>>;
    /** The `cwd` of every sidebar thread, archived ones included. */
    threadFolders: ReadonlyArray<string>;
}>) {
    return await awaitedFilter(
        folders.filter((folder) => {
            return (
                !!folder.parentRepoPath &&
                !!folder.branch &&
                !threadFolders.includes(normalizePath(folder.path))
            );
        }),
        async (folder) => {
            /** A linked worktree's `.git` is a file pointing at its repo; a clone's is a folder. */
            return await stat(join(folder.path, '.git')).then(
                (gitStats) => gitStats.isFile(),
                () => false,
            );
        },
    );
}
