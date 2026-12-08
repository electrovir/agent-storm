import {type FolderInfo} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {awaitedFilter, filterMap, type MaybePromise} from '@augment-vir/common';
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
    findFoldersWithSidebarThreads,
}: Readonly<{
    folders: ReadonlyArray<Readonly<FolderInfo>>;
    findFoldersWithSidebarThreads: (
        folders: ReadonlyArray<string>,
    ) => MaybePromise<ReadonlySet<string>>;
}>) {
    const candidates = filterMap(
        folders,
        (folder) => {
            if (folder.parentRepoPath && folder.branch) {
                return {
                    folder,
                    normalizedPath: normalizePath(folder.path),
                };
            }
            return undefined;
        },
        check.isDefined,
    );
    const threadFolders = await findFoldersWithSidebarThreads(
        candidates.map(({normalizedPath}) => normalizedPath),
    );
    return await awaitedFilter(
        filterMap(
            candidates,
            ({folder, normalizedPath}) => (threadFolders.has(normalizedPath) ? undefined : folder),
            check.isDefined,
        ),
        async (folder) => {
            /** A linked worktree's `.git` is a file pointing at its repo; a clone's is a folder. */
            return await stat(join(folder.path, '.git')).then(
                (gitStats) => gitStats.isFile(),
                () => false,
            );
        },
    );
}
