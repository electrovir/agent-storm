import {canAccessFolder, getMemberAccess, isInAudience, type PublicUser} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {wait} from '@augment-vir/common';
import {
    assertFolderTrusted,
    isFolderTrusted,
    normalizePath,
    saveFolderTrust,
    tracePerfSpan,
} from 'agent-storm-util';
import {dirname} from 'node:path';
import {readBranchPrStatus} from './branch-prs.js';
import {
    attachHostedProcess,
    fetchPaneStatuses,
    killFolderPanes,
    killHostedProcess,
    killPaneSession,
    listHostedProcessIds,
} from './daemon/daemon-client.js';
import {monorepoRoot} from './file-paths.js';
import {ActivityKind, forgetActivity, getActivityLookup} from './folder-activity.js';
import {
    findFolderRepoPath,
    findParentRepoPath,
    getCachedFolders,
    holdFolderPrStatus,
    listFolderPrStatuses,
    listenToFolderPrChanges,
    listenToNewFolderPrs,
    pauseGitHubForRateLimit,
    pauseGitHubForUnavailable,
    readGitHubPause,
    recordFolderPrStatus,
    recordFoldersBranchPr,
    refreshFolderInfoNow,
    resolveCheckoutPath,
} from './folder-info.js';
import {forgetFolderSettings, loadFolderSettings} from './folder-settings.js';
import {
    addWorktree,
    getCurrentBranch,
    getRepoSlug,
    isWorktreeRoot,
    listenToGitInfoChanges,
    removeWorktree,
} from './git.js';
import {rescindNotifications, sendNotification} from './notifications.js';
import {listenToFirstAdmin} from './ownerless-records.js';
import {
    isPaneRunningCommand,
    runInIdleFolderShell,
    runPostWorktreeCmd,
    sendPaneText,
    spawnPane,
} from './pane-launch.js';
import {isFolderBusyInPlugins, setPluginWatchMode} from './plugin-folder-hooks.js';
import {getLivePaneSessionIds, getPaneSessionStatusLookup} from './pty.js';
import {releaseBuild} from './release-build.js';
import {findRequestUser, runAsUser} from './request-user.js';
import {serveSandboxedPage} from './sandboxed-files.js';
import {
    createFolderSession,
    findFolderSession,
    forgetFolderSessions,
    getFolderSessions,
    renameFolderSession,
    scopeFolderSessions,
} from './sessions.js';
import {runSettingsFileInWorker} from './settings-file.js';
import {loadRequestUserSettings, loadSettings} from './settings.js';
import {deleteFolderState, moveFolderState} from './ui-layout.js';
import {listenToUserInput, readLastUserInputAt} from './user-input.js';
import {getUserStore} from './users-database.js';

async function canCreateWorktree(folder: string) {
    const normalizedFolder = normalizePath(folder);
    return (
        !!findParentRepoPath(normalizedFolder) ||
        (await isWorktreeRoot(normalizedFolder)) ||
        (await loadSettings()).allowPlainCheckoutWorktrees
    );
}

/** What every plugin's server part reaches the app's own state through. */
export const pluginServerHost = {
    readAgentStormCheckoutPath() {
        return releaseBuild ? undefined : monorepoRoot;
    },
    loadSettings: loadRequestUserSettings,
    loadFolderSettings,
    readConfigFileFresh: runSettingsFileInWorker,
    listFolders: getCachedFolders,
    async unhideThreadRepos(threads) {
        const isHidden = getActivityLookup({
            kind: ActivityKind.Hidden,
            user: undefined,
        });
        const hidden = threads.filter(({repoPath}) => repoPath && isHidden(repoPath));
        if (!hidden.length) {
            return;
        }
        const users = await (await getUserStore()).listActiveUsers();
        users.forEach((user) => {
            hidden.forEach((audience) => {
                if (
                    audience.repoPath &&
                    isInAudience({
                        user,
                        audience,
                    })
                ) {
                    forgetActivity({
                        kind: ActivityKind.Hidden,
                        path: audience.repoPath,
                        user,
                    });
                }
            });
        });
    },
    listFolderPrStatuses() {
        const access = getMemberAccess(findRequestUser());
        const rows = listFolderPrStatuses();
        return access
            ? rows.filter(({path}) => {
                  return canAccessFolder({
                      access,
                      repoPath: findFolderRepoPath(path) || path,
                  });
              })
            : rows;
    },
    findFolderRepoPath,
    resolveCheckoutPath,
    listenToNewFolderPrs,
    listenToFolderPrChanges,
    recordFolderPrStatus,
    readBranchPrStatus,
    holdPrStatus: holdFolderPrStatus,
    recordBranchPr: recordFoldersBranchPr,
    isFolderBusyInPlugins,
    setWatchMode: setPluginWatchMode,
    readGitHubPause,
    pauseGitHubForRateLimit,
    pauseGitHubForUnavailable,
    attachHostedProcess,
    listHostedProcessIds,
    killHostedProcess,
    async listPaneFolders() {
        return (await fetchPaneStatuses()).map((pane) => pane.folder);
    },
    killFolderPanes,
    killPaneSession,
    getPaneSessionStatusLookup,
    getLivePaneSessionIds,
    deleteFolderState,
    async moveFolderPaneGroup(params) {
        /** First, so the sessions are in the scope by the time a window sees the moved layout. */
        await scopeFolderSessions(params);
        await moveFolderState(params);
    },
    getFolderSessions,
    createFolderSession,
    findFolderSession,
    renameFolderSession,
    spawnPane,
    sendPaneText,
    isPaneRunningCommand,
    runInIdleFolderShell,
    getCurrentBranch,
    getRepoSlug,
    listenToGitInfoChanges,
    notify: sendNotification,
    rescindNotifications,
    readLastUserInputAt,
    listenToUserInput,
    findRequestUser,
    async readAiPrompt(ownerUserId) {
        return await (
            await getUserStore()
        ).readAiPrompt(ownerUserId satisfies string as PublicUser['id']);
    },
    async runAsOwner(ownerUserId, callback) {
        const userStore = await getUserStore();
        const owner = await userStore.findOwner(ownerUserId);
        if (ownerUserId && !owner) {
            throw new Error('The account that owns this no longer exists.');
        }
        return await runAsUser(owner, callback);
    },
    listenToFirstAdmin,
    serveSandboxedPage,
    canCreateWorktree,
    async createWorktree({folder, name, scope}) {
        const normalizedFolder = normalizePath(folder);
        /** Checking out the new worktree runs the repo's hooks and filters. */
        await assertFolderTrusted(normalizedFolder);
        const parentRepoPath = findParentRepoPath(normalizedFolder);
        const isRoot = await isWorktreeRoot(normalizedFolder);
        if (!parentRepoPath && !isRoot && !(await loadSettings()).allowPlainCheckoutWorktrees) {
            throw new Error(
                `${normalizedFolder} isn't a worktree root or one of its worktrees, and the "Allow worktrees of plain checkouts" setting is off. Work in it directly.`,
            );
        }
        const repoPath = (isRoot ? normalizedFolder : parentRepoPath) || dirname(normalizedFolder);
        const {worktreePath} = await addWorktree({
            repoPath,
            name,
            baseCheckout: isRoot ? undefined : normalizedFolder,
        });
        /** The folder is trusted, and a worktree of it is a version of the same repo. */
        if (!(await isFolderTrusted(worktreePath))) {
            await saveFolderTrust({
                folder: worktreePath,
                isTrusted: true,
            });
        }
        /**
         * A folder poll during the checkout, or before the trust above, cached the worktree as
         * having no settings file, and the thread starting here would read that for a while.
         */
        forgetFolderSettings(worktreePath);
        await tracePerfSpan('refresh folder info', refreshFolderInfoNow);
        await tracePerfSpan('post-worktree command', async () => {
            await runPostWorktreeCmd({
                repoPath,
                worktreePath,
                scope,
            });
        });
        return {
            worktreePath,
        };
    },
    async deleteWorktree({worktreePath}) {
        await killFolderPanes({
            folder: worktreePath,
        }).catch(() => {
            /* if the daemon has no live panes for this folder, continue with deletion */
        });
        await tracePerfSpan('wait after killing panes', async () => {
            await wait({
                milliseconds: 250,
            });
        });
        await removeWorktree({
            worktreePath,
        });
        /**
         * Drop the folder's session tabs now that the folder is gone. Worktree paths are derived
         * deterministically from the worktree name, so leaving them behind means a later worktree
         * created with the same name inherits this one's named, PTY-less tabs.
         */
        await forgetFolderSessions(worktreePath);
        forgetActivity({
            kind: ActivityKind.Folder,
            path: worktreePath,
            user: undefined,
        });
        await deleteFolderState(worktreePath);
        await tracePerfSpan('refresh folder info', refreshFolderInfoNow);
    },
} satisfies PluginServerHost;
