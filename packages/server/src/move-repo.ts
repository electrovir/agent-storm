import {getMemberAccess} from '@agent-storm/common';
import {isFolderTrusted, isReviewFolder, normalizePath, saveFolderTrust} from 'agent-storm-util';
import {stat} from 'node:fs/promises';
import {hasSavedRepoPath, updateAppState} from './app-state.js';
import {killFolderPanes} from './daemon/daemon-client.js';
import {moveActivity} from './folder-activity.js';
import {getCachedFolders, refreshFolderInfoNow} from './folder-info.js';
import {moveRepoThreads} from './plugin-folder-hooks.js';
import {findRequestUser} from './request-user.js';
import {moveFolderSessions} from './sessions.js';
import {moveFolderSettings} from './settings.js';
import {renameFolderStates} from './ui-layout.js';
import {getUserStore} from './users-database.js';

/**
 * Puts `to` in the sidebar in `from`'s place, along with `from`'s threads, tabs, and settings.
 * Files stay where they are, and `from`'s terminals close.
 */
export async function moveRepo({from: rawFrom, to: rawTo}: Readonly<{from: string; to: string}>) {
    const from = normalizePath(rawFrom);
    const to = normalizePath(rawTo);
    if (getMemberAccess(findRequestUser())) {
        throw new Error('Only an admin can move a folder.');
    } else if (!(await hasSavedRepoPath(from))) {
        throw new Error(`${from} isn't a folder in the sidebar.`);
    } else if (isReviewFolder(to)) {
        throw new Error(`${to} is a manual review copy, which can't take a folder's place.`);
    }
    const folders = await getCachedFolders();
    if (folders.some(({parentRepoPath}) => parentRepoPath === from)) {
        throw new Error(`${from} has worktrees, which can't move without their files.`);
    } else if (folders.some(({path}) => path === to)) {
        throw new Error(`${to} is already a folder in the sidebar.`);
    } else if (!(await stat(to).catch(() => undefined))?.isDirectory()) {
        throw new Error(`${to} isn't an existing directory.`);
    }
    /** First, since it refuses before changing anything when a thread's folder can't move. */
    await moveRepoThreads({
        from,
        to,
    });
    await updateAppState((state) => {
        return {
            ...state,
            repos: state.repos.map((repo) => {
                return repo.path === from
                    ? {
                          ...repo,
                          path: to,
                      }
                    : repo;
            }),
        };
    });
    /** The moved threads' AI won't start in an untrusted folder. */
    if ((await isFolderTrusted(from)) && !(await isFolderTrusted(to))) {
        await saveFolderTrust({
            folder: to,
            isTrusted: true,
        });
    }
    await killFolderPanes({
        folder: from,
    });
    await moveFolderSessions({
        from,
        to,
    });
    moveActivity({
        from,
        to,
    });
    await renameFolderStates((group) => {
        return group.folder === from
            ? {
                  ...group,
                  folder: to,
              }
            : group;
    });
    await (
        await getUserStore()
    ).renameAccess((access) => {
        return {
            ...access,
            folders: access.folders.map((folder) => (folder === from ? to : folder)),
        };
    });
    await moveFolderSettings({
        from,
        to,
    });
    await refreshFolderInfoNow();
}
