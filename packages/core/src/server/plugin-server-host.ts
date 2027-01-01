import {
    type AwaitedReviewers,
    type FolderInfo,
    type FolderSessions,
    type GitHubPollingDisableReason,
    type NotifyParams,
    type OwnerAudience,
    type PaneKind,
    type PaneSessionStatus,
    type PrReviewNotReadyReason,
    type PrStatus,
    type PublicUser,
    type SessionMeta,
    type Settings,
} from '@agent-storm/common';
import {type AgentStormConfig} from '@agent-storm/config';
import {type MaybePromise, type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';

/** A GitHub repo, as a checkout's `origin` remote names it. */
export type RepoSlug = {
    owner: string;
    name: string;
};

/** A branch's PR as the app's PR polling last saw it. */
export type BranchPrInfo = {
    url: string;
    status: PrStatus;
} & PartialWithUndefined<{
    baseBranch: string;
    awaitedReviewers: AwaitedReviewers;
}>;

/** A checkout's git state as the app last read it. */
export type FolderGitInfo = {
    /** Null when the folder isn't a checkout or is on a detached HEAD. */
    branch: string | null;
    dirty: boolean;
    notPushed: boolean;
};

/** One tab of a folder's pane. */
export type PaneSessionTarget = Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId: string;
}>;

/**
 * A process the pty daemon runs for a plugin, outside any terminal, so it outlives the app's
 * server.
 */
export type HostedProcessAttachment = Readonly<{
    /** False when the process was already running, so this attach took it over mid-flight. */
    isNew: boolean;
    write(data: Buffer | string): void;
    /** Stops listening to the process without stopping it. */
    detach(): void;
}>;

/** How a hosted process ended. */
export type HostedProcessExit = Readonly<{
    /** Null when the process was killed by a signal or the daemon dropped the connection. */
    exitCode: number | null;
    signal: string | null;
    /** The end of what the process wrote to stderr. */
    stderr: string;
}>;

/**
 * The app's own state and machinery a plugin's server part reaches through, so the plugin never
 * imports the app's server. Every listener registration returns a function that removes it, which a
 * plugin must call from its `stop`.
 */
export type PluginServerHost = Readonly<{
    /**
     * The git checkout Agent Storm runs from. Undefined when it runs from a release, such as
     * through `npx agent-storm`.
     */
    readAgentStormCheckoutPath(): string | undefined;
    /**
     * Resolves the settings, with the request user's own value for each of `accountSettingKeys`.
     * For the app's own work, those are the values of the admin who inherits ownerless records.
     */
    loadSettings(): Promise<Settings>;
    /** The folder's settings files, nearest first. Only the ones the user approved. */
    loadFolderSettings(folder: string): Promise<AgentStormConfig[]>;
    /** Runs a TS, JS, JSON, YAML, or TOML config file as it is now and returns its contents. */
    readConfigFileFresh(path: string): Promise<unknown>;
    /** The sidebar's folders. */
    listFolders(): Promise<ReadonlyArray<Readonly<FolderInfo>>>;
    /** Children of worktree roots with a cached branch, in sidebar order. */
    listWorktreeFolders(): ReadonlyArray<Readonly<{path: string; name: string; branch: string}>>;
    /** Clears each repo's hidden mark for the accounts that can see its open threads. */
    unhideThreadRepos(threads: ReadonlyArray<OwnerAudience>): Promise<void>;
    /** Cached branches and PR states for the sidebar's discovered folders. */
    listFolderPrStatuses(): ReadonlyArray<
        Readonly<
            SelectFrom<
                FolderInfo,
                {path: true; branch: true; prUrl: true; prStatus: true; prBaseBranch: true}
            >
        >
    >;
    /** The repo a discovered folder belongs to. Undefined for an unlisted folder. */
    findFolderRepoPath(folder: string): string | undefined;
    /** A worktree root's newest discovered checkout, or the normalized input folder. */
    resolveCheckoutPath(folder: string): string;
    /**
     * Calls `listener` when a sweep finds a PR on a folder whose previous sweep found none. A
     * folder's first sweep never counts.
     */
    listenToNewFolderPrs(listener: (info: Readonly<FolderInfo>) => void): () => void;
    /**
     * Calls `listener` whenever a folder's PR or PR status changes, however the app learned it. A
     * folder's first read never counts.
     */
    listenToFolderPrChanges(listener: (info: Readonly<FolderInfo>) => void): () => void;
    /**
     * Records a PR state the plugin learned before the app's own polling would, and refreshes the
     * folder's sidebar entry.
     */
    recordFolderPrStatus(
        params: Readonly<{
            folder: string;
            slug: Readonly<RepoSlug>;
            branchName: string;
            prInfo: Readonly<BranchPrInfo>;
        }>,
    ): Promise<void>;
    /** Reads the status of the recorded PR at `url` when the supplied fields match. */
    readBranchPrStatus(
        params: Readonly<
            RepoSlug &
                SelectFrom<
                    BranchPrInfo,
                    {
                        url: true;
                        baseBranch: true;
                        awaitedReviewers: true;
                    }
                > & {
                    branchName: string;
                }
        >,
    ): PrStatus | undefined;
    /**
     * Shows `status` for the PR at `url` in every sidebar and PR list right away, for a change made
     * in agent-storm that GitHub doesn't show yet, like a verdict sent from the Approve button. It
     * stands over GitHub's answers until they catch up. An undefined `status` drops it.
     */
    holdPrStatus(
        params: Readonly<{
            url: string;
            status: PrStatus | undefined;
        }>,
    ): Promise<void>;
    /**
     * Records a branch's PR in the app's PR cache, and refreshes the sidebar entry of each folder
     * on the branch that doesn't show that PR or its status yet.
     */
    recordBranchPr(
        params: Readonly<
            RepoSlug & {
                branchName: string;
                prInfo: Readonly<BranchPrInfo>;
            }
        >,
    ): Promise<void>;
    /** Whether any running plugin's `isFolderBusy` says an agent it runs is mid-turn in the folder. */
    isFolderBusyInPlugins(folder: string): Promise<boolean>;
    /**
     * Turns the folder's watch mode on or off through the running plugin with a `setWatchMode`
     * folder hook. Rejects when none is running.
     */
    setWatchMode(params: Readonly<{folder: string; isEnabled: boolean}>): Promise<void>;
    /** Undefined unless the app has paused its GitHub calls, as after a rate limit. */
    readGitHubPause(): {reason: GitHubPollingDisableReason; resumeAtMs: number} | undefined;
    /**
     * Pauses the app's GitHub polling until the rate limit a plugin's own GitHub call hit resets,
     * so the app's calls and the plugin's stop spending the same budget. Supplying the rejecting
     * response's headers lets the host set the pause directly.
     */
    pauseGitHubForRateLimit(message: string, responseHeaders?: string | undefined): Promise<void>;
    /** Briefly pauses background polling when the GitHub CLI could not return a response. */
    pauseGitHubForUnavailable?(message: string): void;
    /**
     * Attaches to the daemon-hosted process `processId`, starting it from `spawn` when none runs.
     * The process's stdout written while nobody was attached arrives first. `onExit` also fires
     * when the daemon drops the connection for another reason, such as another attach taking the
     * process over, but never after `detach`.
     */
    attachHostedProcess(
        params: Readonly<{
            processId: string;
            spawn: Readonly<{
                command: string;
                args: string[];
                cwd: string;
                env: Record<string, string>;
            }>;
            /**
             * The process speaks JSON-RPC, one message per line. Its requests a previous attach got but
             * never answered are sent again on the next attach.
             */
            isJsonRpc?: boolean | undefined;
            onStdout(data: Buffer): void;
            onExit(exit: HostedProcessExit): void;
        }>,
    ): Promise<HostedProcessAttachment>;
    listHostedProcessIds(): Promise<string[]>;
    /** Kills the hosted process and everything it started. Does nothing when it isn't running. */
    killHostedProcess(processId: string): Promise<void>;
    /** Every folder the pty daemon holds a pane in. */
    listPaneFolders(): Promise<string[]>;
    killFolderPanes(params: Readonly<{folder: string}>): Promise<void>;
    /** Kills the tab's process and everything it started, keeping the tab. */
    killPaneSession(params: PaneSessionTarget): Promise<void>;
    getPaneSessionStatusLookup(): Promise<(folder: string) => ReadonlyArray<PaneSessionStatus>>;
    /** The tabs of the folder's pane the daemon holds a running process for. */
    getLivePaneSessionIds(folder: string, kind: PaneKind): Promise<ReadonlyArray<string>>;
    /** Deletes the UI state the app keeps for the folder, for a folder that's being deleted. */
    deleteFolderState(folder: string): Promise<void>;
    getFolderSessions(folder: string): Promise<FolderSessions>;
    createFolderSession(
        params: Readonly<{
            folder: string;
            kind: PaneKind;
            /** The pane group the tab joins, as `VirPaneGroup`'s `scope`. Empty for the folder's own. */
            scope?: string | undefined;
        }>,
    ): Promise<FolderSessions>;
    findFolderSession(params: PaneSessionTarget): Promise<SessionMeta | undefined>;
    renameFolderSession(
        params: Readonly<
            PaneSessionTarget & {
                name: string;
            }
        >,
    ): Promise<FolderSessions>;
    /** Starts the tab's process if it isn't running, the way opening its pane would. */
    spawnPane(params: PaneSessionTarget): Promise<void>;
    /** Types `text` into the tab and submits it, starting the tab's process first if needed. */
    sendPaneText(
        params: Readonly<
            PaneSessionTarget & {
                text: string;
            }
        >,
    ): Promise<void>;
    /**
     * Whether the tab's foreground process is something other than its shell, such as a command
     * typed into it. Always false on Windows, where the foreground process can't be read.
     */
    isPaneRunningCommand(params: PaneSessionTarget): Promise<boolean>;
    /**
     * Types `command` into the folder's first shell tab, making one when it has none. False,
     * without typing anything, while that tab is running something.
     */
    runInIdleFolderShell(params: Readonly<{folder: string; command: string}>): Promise<boolean>;
    /**
     * Whether `createWorktree` accepts `folder`: a worktree root or one of its worktrees, or a
     * plain checkout while the "Allow worktrees of plain checkouts" setting is on. Doesn't check
     * that the folder is trusted.
     */
    canCreateWorktree(folder: string): Promise<boolean>;
    /**
     * Creates a worktree named `name` beside the repo's other worktrees, branched from the checkout
     * at `folder`, or from origin's default branch when `folder` is a worktree root, then runs the
     * post-worktree command in it the way the app's own "new worktree" does.
     */
    createWorktree(
        params: Readonly<{
            folder: string;
            /** The new folder's name, which is also its new branch's name. */
            name: string;
            /**
             * The pane group, such as a Build thread's, that gets a new shell tab to run the
             * post-worktree command in. Without one, the folder's first shell tab runs it.
             */
            scope?: string | undefined;
        }>,
    ): Promise<{worktreePath: string}>;
    /**
     * Deletes the worktree folder the way the app's own "delete worktree" does, uncommitted changes
     * included, and closes its panes. Its branch stays.
     */
    deleteWorktree(params: Readonly<{worktreePath: string}>): Promise<void>;
    /**
     * Puts `to` in the sidebar in `from`'s place, along with `from`'s threads, tabs, and settings.
     * Files stay where they are, and `from`'s terminals close. Admins only.
     */
    moveRepo(params: Readonly<{from: string; to: string}>): Promise<void>;
    getCurrentBranch(folder: string): Promise<string | null>;
    getRepoSlug(folder: string): Promise<RepoSlug | null>;
    /**
     * Notifies the user by each delivery their settings turn on for the type, and for the folder
     * when one is given. List the type in the plugin's `notificationTypes` too, so Settings shows
     * it.
     */
    notify(params: NotifyParams): Promise<void>;
    /**
     * Takes back the saved toasts of `type` that open `paths`, in every open window. A push
     * notification a device already shows stays.
     */
    rescindNotifications(
        params: Readonly<SelectFrom<NotifyParams, {type: true; paths: true}>>,
    ): Promise<void>;
    /** Calls `listener` whenever a read of a folder's git state finds it changed. */
    listenToGitInfoChanges(
        listener: (
            change: Readonly<{
                /** Normalized path. */
                folder: string;
                previous: Readonly<FolderGitInfo>;
                info: Readonly<FolderGitInfo>;
            }>,
        ) => void,
    ): () => void;
    /**
     * Epoch milliseconds of the user's last input in any open copy of the app, which reports it
     * throttled. Undefined until their first.
     */
    readLastUserInputAt(): Promise<number | undefined>;
    /** Calls `listener` whenever the app reports the user's input. */
    listenToUserInput(listener: () => void): () => void;
    /**
     * The logged-in account whose call or request is running. Undefined for the app's own work,
     * such as watch mode or a timer, even when a user's call started it.
     */
    findRequestUser(): PublicUser | undefined;
    readAiPrompt(ownerUserId: string): Promise<string | undefined>;
    /**
     * Runs `callback` as the account that owns a record, such as the thread whose agent called a
     * tool, so it sees only what that account can. An ownerless record's work runs as the admin
     * that inherits ownerless records. Rejects when the owner's account was deleted.
     */
    runAsOwner<Result>(
        /** A string rather than a user id, as plugins store owners outside the users database. */
        ownerUserId: string | undefined,
        callback: () => MaybePromise<Result>,
    ): Promise<Result>;
    /**
     * Calls `listener` once with the admin account that inherits records kept without an owner,
     * such as from before accounts existed: right away when there is one, otherwise once setup
     * creates the first admin. A plugin gives that admin its own ownerless records from it.
     */
    listenToFirstAdmin(listener: (adminUserId: PublicUser['id']) => void): () => void;
    /**
     * Serves the file at `path`, and every other file in its folder or beneath it, at URLs that
     * need no login but carry an unguessable token, so a page loaded from the returned URL path
     * finds the files it links by relative path. The folder is the file's real one, after symlinks,
     * and a path that resolves outside it, such as through a symlink, isn't served. Every page runs
     * as in an `<iframe sandbox="allow-scripts">`, even when opened on its own.
     */
    serveSandboxedPage(path: string): Promise<string>;
}>;

/** Result of a plugin's `overridePrStatus` hook. */
export type PrStatusOverride = Readonly<{
    prStatus: PrStatus;
    reviewNotReadyReason?: PrReviewNotReadyReason | undefined;
}>;

/** What a plugin's server part adds to the app's own folder info. */
export type PluginFolderHooks = Readonly<{
    /** Stops and archives the requesting account's threads across the repo's worktrees. */
    archiveRepoThreads?: ((repoPath: string) => Promise<void>) | undefined;
    /**
     * Moves every account's threads in the repo to `to`, each one's AI restarting there after its
     * turn. Throws, changing nothing, when a thread works in one of the repo's worktrees.
     */
    moveRepoThreads?: ((params: Readonly<{from: string; to: string}>) => Promise<void>) | undefined;
    /** Changes the PR status the app shows for a branch, such as to mark a review in progress. */
    overridePrStatus?:
        | ((
              params: Readonly<{
                  prStatus: PrStatus;
                  /** The checkout the branch is in. */
                  folder: string;
                  owner: string;
                  repoName: string;
                  branchName: string;
                  url?: string | undefined;
              }>,
          ) => MaybePromise<PrStatus | PrStatusOverride>)
        | undefined;
    /** The folder's watch mode state. */
    readWatchMode?: ((folder: string) => FolderInfo['watchMode']) | undefined;
    /** Turns the folder's watch mode on, starting from a fresh PR check, or off. */
    setWatchMode?:
        | ((params: Readonly<{folder: string; isEnabled: boolean}>) => Promise<void>)
        | undefined;
    /**
     * Whether an agent the plugin runs outside the folder's terminal tabs is mid-turn in the
     * folder, so automation that commits or pushes there, like watch mode, waits for it.
     */
    isFolderBusy?: ((folder: string) => MaybePromise<boolean>) | undefined;
}>;
