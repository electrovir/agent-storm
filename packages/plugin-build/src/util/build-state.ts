// cspell:words unpushed
import {PrStatus, sidebarThreadOrigins, type PluginCallResponse} from '@agent-storm/common';
import {type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, filterMap} from '@augment-vir/common';
import {Observable} from 'element-vir';
import {buildPluginId, ThreadOrigin, type buildApi, type Thread} from '../build-api.js';
import {buildClient} from './build-client.js';
import {collapsedRepoPaths} from './build-local-db.client.js';
import {buildMemory} from './build-memory.js';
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
        /** Every archived thread while the sidebar shows them. Undefined while it doesn't. */
        archivedThreads: new Observable<ReadonlyArray<Readonly<Thread>> | undefined>({
            defaultValue: undefined,
        }),
        loadError: new Observable<string | undefined>({
            defaultValue: undefined,
        }),
        archivedLoadError: new Observable<string | undefined>({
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
const pendingArchivedThreadLoads = new WeakMap<Readonly<BuildState>, Set<string>>();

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

/** Keeps archive and restore changes received while loading the sidebar's archived threads. */
export async function loadArchivedThreads(state: Readonly<BuildState>) {
    const changedThreadIds = new Set<string>();
    pendingArchivedThreadLoads.set(state, changedThreadIds);
    try {
        const {threads} = await buildClient.call('listArchivedThreads', {});
        const current = state.archivedThreads.value;
        if (current && pendingArchivedThreadLoads.get(state) === changedThreadIds) {
            state.archivedThreads.setValue(
                mergeThreadChanges({
                    snapshot: threads,
                    current,
                    changedThreadIds,
                }),
            );
            state.archivedLoadError.setValue(undefined);
        }
    } catch (error) {
        if (
            state.archivedThreads.value &&
            pendingArchivedThreadLoads.get(state) === changedThreadIds
        ) {
            state.archivedLoadError.setValue(extractErrorMessage(error));
        }
    } finally {
        if (pendingArchivedThreadLoads.get(state) === changedThreadIds) {
            pendingArchivedThreadLoads.delete(state);
        }
    }
}

/**
 * Adds or replaces one thread in the state's list, such as one a call just returned, and drops it
 * from the archived list, since the server only sends changes to threads that aren't archived.
 */
export function storeThread(state: Readonly<BuildState>, thread: Readonly<Thread>) {
    pendingThreadLoads.get(state)?.add(thread.id);
    pendingArchivedThreadLoads.get(state)?.add(thread.id);
    const threadGroup =
        thread.origin === ThreadOrigin.SideChat
            ? state.sideChats
            : sidebarThreadOrigins.includes(thread.origin)
              ? state.threads
              : state.paneThreads;
    threadGroup.setValue(upsertThread(threadGroup.value || [], thread));
    if (state.archivedThreads.value?.some((archived) => archived.id === thread.id)) {
        state.archivedThreads.setValue(
            state.archivedThreads.value.filter((archived) => archived.id !== thread.id),
        );
    }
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

/** Finds a thread in the state's list or, while the sidebar shows them, among archived threads. */
export function findStateThread(state: Readonly<BuildState>, threadId: string) {
    function matchesThread(thread: Readonly<Thread>) {
        return thread.id === threadId;
    }
    return (
        state.threads.value?.find(matchesThread) || state.archivedThreads.value?.find(matchesThread)
    );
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
    threadId: string,
) {
    function matchesThread(thread: Readonly<Thread>) {
        return thread.id === threadId;
    }
    return (
        threads.value?.find(matchesThread) ||
        sideChats.value.find(matchesThread) ||
        paneThreads.value.find(matchesThread)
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

/** Moves one thread from the state's list to the archived list, when the sidebar shows that list. */
export function markThreadArchived(state: Readonly<BuildState>, threadId: string) {
    function matchesThread(thread: Readonly<Thread>) {
        return thread.id === threadId;
    }
    const thread =
        state.threads.value?.find(matchesThread) ||
        state.sideChats.value.find(matchesThread) ||
        state.paneThreads.value.find(matchesThread);
    removeThread(state, threadId);
    if (thread && state.archivedThreads.value) {
        pendingArchivedThreadLoads.get(state)?.add(threadId);
        state.archivedThreads.setValue(upsertThread(state.archivedThreads.value, thread));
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
            markThreadArchived(state, threadId);
        }),
    ];
    const removeReconnectListener = buildClient.listenToReconnect(() => {
        void loadThreads(state);
        if (state.archivedThreads.value) {
            void loadArchivedThreads(state);
        }
    });
    return () => {
        pendingThreadLoads.delete(state);
        pendingArchivedThreadLoads.delete(state);
        removeReconnectListener();
        void Promise.all(removers.map(async (remove) => await remove()));
    };
}

/** The checkouts the sidebar lists: every top-level folder in the app's folder list. */
export function findThreadRepos({folderData}: Readonly<Pick<AppContext, 'folderData'>>) {
    return [
        ...folderData.value.folderInfo.values(),
    ]
        .filter((folder) => !folder.parentRepoPath)
        .map((folder): ThreadRepo => {
            return {
                path: folder.path,
                name: folder.name || findPathName(folder.path),
            };
        });
}
