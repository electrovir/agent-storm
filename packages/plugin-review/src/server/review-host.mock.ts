import {type PluginServerHost} from '@agent-storm/core/server';
import {tryGit} from 'agent-storm-util';

function throwUnmocked(): never {
    throw new Error('Not available in the test host.');
}

/**
 * A host for tests that reads a folder's branch and `origin` straight from git and throws from
 * everything else.
 */
export const testReviewHost: PluginServerHost = {
    readAgentStormCheckoutPath: throwUnmocked,
    loadSettings: throwUnmocked,
    loadFolderSettings: throwUnmocked,
    readConfigFileFresh: throwUnmocked,
    listFolders: throwUnmocked,
    listWorktreeFolders: throwUnmocked,
    unhideThreadRepos: throwUnmocked,
    listFolderPrStatuses: throwUnmocked,
    findFolderRepoPath: throwUnmocked,
    resolveCheckoutPath: throwUnmocked,
    findRequestUser: throwUnmocked,
    readAiPrompt: throwUnmocked,
    runAsOwner: throwUnmocked,
    isFolderBusyInPlugins: throwUnmocked,
    setWatchMode: throwUnmocked,
    listenToNewFolderPrs: throwUnmocked,
    listenToFolderPrChanges: throwUnmocked,
    recordFolderPrStatus: throwUnmocked,
    readBranchPrStatus: throwUnmocked,
    holdPrStatus: throwUnmocked,
    recordBranchPr: throwUnmocked,
    notify: throwUnmocked,
    rescindNotifications: throwUnmocked,
    serveSandboxedPage: throwUnmocked,
    readGitHubPause: throwUnmocked,
    pauseGitHubForRateLimit: throwUnmocked,
    attachHostedProcess: throwUnmocked,
    listHostedProcessIds: throwUnmocked,
    killHostedProcess: throwUnmocked,
    listPaneFolders: throwUnmocked,
    killFolderPanes: throwUnmocked,
    killPaneSession: throwUnmocked,
    getPaneSessionStatusLookup: throwUnmocked,
    getLivePaneSessionIds: throwUnmocked,
    deleteFolderState: throwUnmocked,
    getFolderSessions: throwUnmocked,
    createFolderSession: throwUnmocked,
    findFolderSession: throwUnmocked,
    renameFolderSession: throwUnmocked,
    canCreateWorktree: throwUnmocked,
    createWorktree: throwUnmocked,
    deleteWorktree: throwUnmocked,
    moveRepo: throwUnmocked,
    spawnPane: throwUnmocked,
    sendPaneText: throwUnmocked,
    isPaneRunningCommand: throwUnmocked,
    runInIdleFolderShell: throwUnmocked,
    async getCurrentBranch(folder) {
        return (
            (
                await tryGit(folder, [
                    'branch',
                    '--show-current',
                ])
            )?.trim() || null
        );
    },
    async getRepoSlug(folder) {
        const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
            (
                await tryGit(folder, [
                    'remote',
                    'get-url',
                    'origin',
                ])
            )?.trim() || '',
        );
        return match?.[1] && match[2]
            ? {
                  owner: match[1],
                  name: match[2],
              }
            : null;
    },
    listenToGitInfoChanges: throwUnmocked,
    readLastUserInputAt: throwUnmocked,
    listenToUserInput: throwUnmocked,
    listenToFirstAdmin: throwUnmocked,
};
