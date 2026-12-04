// cspell:words unpushed
import {PrStatus, sidebarThreadOrigins, type PluginCallResponse} from '@agent-storm/common';
import {indexContributionsById, type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, filterMap, getOrSetFromMap} from '@augment-vir/common';
import {Observable} from 'element-vir';
import {
    buildPluginId,
    RuntimeMode,
    ThreadOrigin,
    type buildApi,
    type Thread,
} from '../build-api.js';
import {buildClient} from './build-client.js';
import {collapsedRepoPaths} from './build-local-db.client.js';
import {buildMemory, toComposerDraftKey} from './build-memory.js';
import {findPathName, upsertThread, type ThreadRepo} from './thread-timeline.js';

export const buildActivityId = buildPluginId;

/** The route's first sub path while the stage shows the new-thread composer. */
export const newThreadSubPath = 'new';

/** The new-thread composer's pane group scope, whose AI Chat tab starts sidebar threads. */
export const newThreadScope = `build:${newThreadSubPath}`;

/** Everything the Build plugin keeps for the app's whole life. */
export function createBuildState() {
    const draftRepoPath = new Observable<string | undefined>({
        defaultValue: buildMemory.draftRepoPath.read(),
    });
    draftRepoPath.listen(false, (value) => {
        buildMemory.draftRepoPath.write(value);
    });
    return {
        collapsedRepoPaths,
        /** Active sidebar threads. Live updates can fill this before the first full list loads. */
        threads: new Observable<ReadonlyArray<Readonly<Thread>> | undefined>({
            defaultValue: undefined,
        }),
        hasLoadedInitialThreads: new Observable<boolean>({
            defaultValue: false,
        }),
        /** Every `ThreadOrigin.SideChat` thread that isn't archived. */
        sideChats: new Observable<ReadonlyArray<Readonly<Thread>>>({
            defaultValue: [],
        }),
        /**
         * Every thread that isn't archived and isn't a `User` or side chat thread. Other plugins
         * show these, so only their AI Chat tab icons read them.
         */
        paneThreads: new Observable<ReadonlyArray<Readonly<Thread>>>({
            defaultValue: [],
        }),
        /**
         * Repo path → epoch milliseconds of its latest thread activity, archived threads included,
         * so archiving a thread doesn't move its repo in the sidebar's activity sort.
         */
        repoActivityAtMs: new Observable<ReadonlyMap<string, number>>({
            defaultValue: new Map(),
        }),
        /** Whether the sidebar shows the folders the user hid. */
        showHiddenRepos: new Observable<boolean>({
            defaultValue: false,
        }),
        loadError: new Observable<string | undefined>({
            defaultValue: undefined,
        }),
        /** The checkout the new-thread composer starts its thread in. */
        draftRepoPath,
        /**
         * The open thread the user marked unread. Its chat leaves it unread until the chat goes out
         * of view or another thread is opened.
         */
        markedUnreadThreadId: new Observable<string | undefined>({
            defaultValue: undefined,
        }),
    };
}

export type BuildState = ReturnType<typeof createBuildState>;

export type ActiveThreadLists = Pick<BuildState, 'threads' | 'sideChats' | 'paneThreads'>;

/** The Build activity's state. Undefined while the plugin is off. */
export function findBuildState({activityStates}: Readonly<Pick<AppContext, 'activityStates'>>) {
    return activityStates[buildActivityId] satisfies unknown as BuildState | undefined;
}

/**
 * Opens the new-thread composer in `repoPath` with `text` added to its unsent message, and `title`
 * as the thread's title unless one is already typed. For other plugins that start threads about
 * their own content.
 */
export function openThreadDraft({
    context,
    repoPath,
    text,
    title,
}: Readonly<{
    context: Pick<AppContext, 'activityStates' | 'navigate'>;
    repoPath: string;
    text: string;
    title: string;
}>) {
    const state = findBuildState(context);
    if (!state) {
        throw new Error('Turn on the Build tab to start threads.');
    }
    const draftKey = toComposerDraftKey({
        threadId: undefined,
        repoPath,
    });
    const draft = buildMemory.composerDrafts.readFolder(draftKey) || '';
    if (!draft.includes(text)) {
        buildMemory.composerDrafts.writeFolder({
            folder: draftKey,
            value: draft ? `${draft}\n\n${text}` : text,
        });
    }
    const settings = buildMemory.newThreadSettings.readFolder(draftKey);
    if (!settings?.title) {
        buildMemory.newThreadSettings.writeFolder({
            folder: draftKey,
            value: {
                runtimeMode: RuntimeMode.FullAccess,
                isPriority: false,
                ...settings,
                title,
            },
        });
    }
    state.draftRepoPath.setValue(repoPath);
    context.navigate([
        buildActivityId,
        newThreadSubPath,
    ]);
}

/** The archive confirmation's text for what the worktree's `readWorktreeChanges` call found. */
export function describeArchiveLoss({
    branch,
    cwd,
    changes,
}: Readonly<{
    branch: string;
    cwd: string;
    changes: Readonly<PluginCallResponse<typeof buildApi, 'readWorktreeChanges'>>;
}>) {
    const isNothingLost = !changes.hasUncommittedChanges && !changes.branchCommitCount;
    return [
        changes.branchCommitCount
            ? unmergedWorktreeWarning(branch)
            : 'Archiving this thread also deletes its worktree.',
        cwd,
        isNothingLost
            ? `Nothing will be lost: there are no uncommitted changes, and the branch "${branch}" has no commits of its own. Archive?`
            : [
                  changes.hasUncommittedChanges ? 'Its uncommitted changes will be lost.' : '',
                  changes.branchCommitCount
                      ? changes.unpushedCommitCount
                          ? `The branch stays, but ${changes.unpushedCommitCount} of its commits only exist locally.`
                          : 'The branch stays, and its commits are pushed.'
                      : 'The branch has no commits of its own.',
                  'Archive anyway?',
              ]
                  .filter(Boolean)
                  .join(' '),
    ].join('\n\n');
}

function unmergedWorktreeWarning(branch: string) {
    return `Archiving this thread also deletes its worktree, but its branch "${branch}" hasn't been merged yet.`;
}

/**
 * Asks the user before archiving a thread would delete a worktree whose branch isn't merged yet.
 * Resolves to `true` when the archive should go ahead, including when there's nothing to ask about.
 * Waits for the first folder poll when it hasn't answered yet.
 */
export async function confirmThreadArchive({
    context,
    thread,
}: Readonly<{
    context: Pick<AppContext, 'activityStates' | 'folderData'>;
    thread: Readonly<Thread>;
}>) {
    if (!context.folderData.value.live) {
        await context.folderData.refresh();
    }
    const folderInfo = context.folderData.value.folderInfo.get(thread.cwd);
    /** Mirrors the server's `archiveThread`, which keeps a worktree another thread works in. */
    const isWorktreeShared = !!findBuildState(context)?.threads.value?.some((other) => {
        return other.id !== thread.id && other.cwd === thread.cwd;
    });
    if (
        !thread.worktreeBranch ||
        !folderInfo ||
        folderInfo.prStatus === PrStatus.Merged ||
        isWorktreeShared
    ) {
        return true;
    }
    try {
        return globalThis.confirm(
            describeArchiveLoss({
                branch: thread.worktreeBranch,
                cwd: thread.cwd,
                changes: await buildClient.call('readWorktreeChanges', {
                    threadId: thread.id,
                }),
            }),
        );
    } catch (error) {
        return globalThis.confirm(
            [
                unmergedWorktreeWarning(thread.worktreeBranch),
                thread.cwd,
                `Checking it for changes failed: ${extractErrorMessage(error)}`,
                'Uncommitted changes in the worktree will be lost. The branch itself stays. Archive anyway?',
            ].join('\n\n'),
        );
    }
}

const pendingThreadLoads = new WeakMap<Readonly<BuildState>, Set<string>>();

function mergeThreadChanges({
    snapshot,
    current,
    changedThreadIds,
}: Readonly<{
    snapshot: ReadonlyArray<Readonly<Thread>>;
    current: ReadonlyArray<Readonly<Thread>>;
    changedThreadIds: ReadonlySet<string>;
}>) {
    if (!changedThreadIds.size) {
        return snapshot;
    }
    const snapshotIds = new Set(snapshot.map(({id}) => id));
    const changedThreads = current.filter(({id}) => changedThreadIds.has(id));
    const changedById = new Map(
        changedThreads.map((thread) => {
            return [
                thread.id,
                thread,
            ];
        }),
    );
    return [
        ...changedThreads.filter(({id}) => !snapshotIds.has(id)),
        ...filterMap(
            snapshot,
            (thread) => (changedThreadIds.has(thread.id) ? changedById.get(thread.id) : thread),
            check.isDefined,
        ),
    ];
}

/** Loads the active thread lists, keeping changes received while the request is in flight. */
export async function loadThreads(state: Readonly<BuildState>) {
    const changedThreadIds = new Set<string>();
    const activityBeforeLoad = state.repoActivityAtMs.value;
    pendingThreadLoads.set(state, changedThreadIds);
    try {
        const {threads, sideChats, paneThreads, repoActivity} = await buildClient.call(
            'listThreads',
            {},
        );
        if (pendingThreadLoads.get(state) !== changedThreadIds) {
            return;
        }
        state.threads.setValue(
            mergeThreadChanges({
                snapshot: threads,
                current: state.threads.value || [],
                changedThreadIds,
            }),
        );
        state.sideChats.setValue(
            mergeThreadChanges({
                snapshot: sideChats,
                current: state.sideChats.value,
                changedThreadIds,
            }),
        );
        state.paneThreads.setValue(
            mergeThreadChanges({
                snapshot: paneThreads,
                current: state.paneThreads.value,
                changedThreadIds,
            }),
        );
        const loadedActivity = new Map(
            repoActivity.map(({repoPath, updatedAt}) => {
                return [
                    repoPath,
                    updatedAt,
                ];
            }),
        );
        state.repoActivityAtMs.setValue(
            state.repoActivityAtMs.value === activityBeforeLoad
                ? loadedActivity
                : new Map([
                      ...loadedActivity,
                      ...[...state.repoActivityAtMs.value].filter(
                          ([
                              repoPath,
                              updatedAt,
                          ]) => {
                              return (
                                  updatedAt !== activityBeforeLoad.get(repoPath) &&
                                  updatedAt > (loadedActivity.get(repoPath) ?? 0)
                              );
                          },
                      ),
                  ]),
        );
        state.loadError.setValue(undefined);
        state.hasLoadedInitialThreads.setValue(true);
    } catch (error) {
        if (pendingThreadLoads.get(state) === changedThreadIds) {
            state.loadError.setValue(extractErrorMessage(error));
        }
    } finally {
        if (pendingThreadLoads.get(state) === changedThreadIds) {
            pendingThreadLoads.delete(state);
        }
    }
}

/** Adds or replaces one thread in the state's list, such as one a call just returned. */
export function storeThread(state: Readonly<BuildState>, thread: Readonly<Thread>) {
    pendingThreadLoads.get(state)?.add(thread.id);
    const threadGroup =
        thread.origin === ThreadOrigin.SideChat
            ? state.sideChats
            : sidebarThreadOrigins.includes(thread.origin)
              ? state.threads
              : state.paneThreads;
    threadGroup.setValue(upsertThread(threadGroup.value || [], thread));
    if (
        threadGroup === state.threads &&
        thread.updatedAt > (state.repoActivityAtMs.value.get(thread.repoPath) || 0)
    ) {
        state.repoActivityAtMs.setValue(
            new Map([
                ...state.repoActivityAtMs.value,
                [
                    thread.repoPath,
                    thread.updatedAt,
                ],
            ]),
        );
    }
}

/** Skips re-indexing a thread list by id on every lookup while the same list is current. */
const threadIndexesByList = new WeakMap<
    ReadonlyArray<Readonly<Thread>>,
    ReadonlyMap<Thread['id'], Readonly<Thread>>
>();

function findListedThread(
    threads: ReadonlyArray<Readonly<Thread>> | undefined,
    threadId: Thread['id'],
) {
    if (!threads?.length) {
        return undefined;
    }
    const firstThread = threads[0];
    if (firstThread?.id === threadId) {
        return firstThread;
    }
    return getOrSetFromMap(threadIndexesByList, threads, () => {
        return indexContributionsById(threads);
    }).get(threadId);
}

export function findStateThread(state: Readonly<BuildState>, threadId: Thread['id']) {
    return findListedThread(state.threads.value, threadId);
}

export function findBuildRedirect({
    subPaths,
    state,
}: Readonly<{subPaths: ReadonlyArray<string>; state: Readonly<BuildState>}>) {
    const [firstSubPath] = subPaths;
    const isUnknownThread =
        !!firstSubPath &&
        firstSubPath !== newThreadSubPath &&
        state.hasLoadedInitialThreads.value &&
        !findStateThread(state, firstSubPath);
    return subPaths.length > 1 ||
        (firstSubPath === newThreadSubPath && !state.draftRepoPath.value) ||
        isUnknownThread
        ? []
        : undefined;
}

export function findActiveThread(
    {threads, sideChats, paneThreads}: Readonly<ActiveThreadLists>,
    threadId: Thread['id'],
) {
    return (
        findListedThread(threads.value, threadId) ||
        findListedThread(sideChats.value, threadId) ||
        findListedThread(paneThreads.value, threadId)
    );
}

/** Drops one thread from the state's list, such as one archived or one that failed to create. */
export function removeThread(state: Readonly<BuildState>, threadId: string) {
    pendingThreadLoads.get(state)?.add(threadId);
    state.threads.setValue(state.threads.value?.filter((thread) => thread.id !== threadId));
    if (state.sideChats.value.some((sideChat) => sideChat.id === threadId)) {
        state.sideChats.setValue(
            state.sideChats.value.filter((sideChat) => sideChat.id !== threadId),
        );
    }
    if (state.paneThreads.value.some((paneThread) => paneThread.id === threadId)) {
        state.paneThreads.setValue(
            state.paneThreads.value.filter((paneThread) => paneThread.id !== threadId),
        );
    }
}

/** Loads the thread list and keeps it current from the server's events. Returns the remover. */
export function startThreadSync(state: Readonly<BuildState>) {
    void loadThreads(state);
    const removers = [
        buildClient.listen('threadChanged', (thread) => {
            storeThread(state, thread);
        }),
        buildClient.listen('threadArchived', ({threadId}) => {
            removeThread(state, threadId);
        }),
    ];
    const removeReconnectListener = buildClient.listenToReconnect(() => {
        void loadThreads(state);
    });
    return () => {
        pendingThreadLoads.delete(state);
        removeReconnectListener();
        void Promise.all(removers.map(async (remove) => await remove()));
    };
}

const threadReposByFolderData = new WeakMap<
    AppContext['folderData'],
    Readonly<{
        folderInfo: AppContext['folderData']['value']['folderInfo'];
        repos: ReadonlyArray<ThreadRepo>;
    }>
>();

/** The checkouts the sidebar lists: every top-level folder in the app's folder list. */
export function findThreadRepos({folderData}: Readonly<Pick<AppContext, 'folderData'>>) {
    const cached = threadReposByFolderData.get(folderData);
    if (cached?.folderInfo === folderData.value.folderInfo) {
        return cached.repos;
    }
    const listedRepos = [
        ...folderData.value.folderInfo.values(),
    ]
        .filter((folder) => !folder.parentRepoPath)
        .map((folder): ThreadRepo => {
            return {
                path: folder.path,
                name: folder.name || findPathName(folder.path),
            };
        });
    /**
     * The sidebar keys its group cache on this array, so it stays the same one while paths and
     * names are unchanged.
     */
    const repos =
        cached?.repos.length === listedRepos.length &&
        listedRepos.every((repo, index) => {
            const previousRepo = cached.repos[index];
            return previousRepo?.path === repo.path && previousRepo.name === repo.name;
        })
            ? cached.repos
            : listedRepos;
    threadReposByFolderData.set(folderData, {
        folderInfo: folderData.value.folderInfo,
        repos,
    });
    return repos;
}
