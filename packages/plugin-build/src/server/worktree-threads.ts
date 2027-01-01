import {type PluginServerHost} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {awaitedFilter, filterMap, type MaybePromise} from '@augment-vir/common';
import {normalizePath} from 'agent-storm-util';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';

/**
 * The sidebar's git worktrees that no sidebar thread, archived ones included, has run in, such as
 * the ones a script made with `git worktree add`.
 */
export async function findUnthreadedWorktrees({
    folders,
    findFoldersWithSidebarThreads,
}: Readonly<{
    folders: ReturnType<PluginServerHost['listWorktreeFolders']>;
    findFoldersWithSidebarThreads: (
        folders: ReadonlyArray<string>,
    ) => MaybePromise<ReadonlySet<string>>;
}>) {
    const candidates = folders.map((folder) => {
        return {
            folder,
            normalizedPath: normalizePath(folder.path),
        };
    });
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
