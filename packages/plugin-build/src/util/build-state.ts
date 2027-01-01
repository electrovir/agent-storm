// cspell:words unpushed
import {PrStatus, type PluginCallResponse} from '@agent-storm/common';
import {type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, filterMap, type SelectFrom} from '@augment-vir/common';
import {Observable} from 'element-vir';
import {
    buildPluginId,
    RuntimeMode,
    type buildApi,
    type SidebarThread,
    type SidebarThreadId,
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
        threads: new Observable<ReadonlyArray<Readonly<SidebarThread>> | undefined>({
            defaultValue: undefined,
            /** The default comparison walks unchanged thread objects even when they are shared. */
            equalityCheck: check.deepEquals,
        }),
        /**
         * Whether the lists hold a full load since the socket last connected, so a chat missing
         * from them is gone rather than missed while the socket was closed.
         */
        hasLoadedThreads: new Observable<boolean>({
            defaultValue: false,
        }),
        /** Every active AI chat belonging to a sidebar thread. */
        chats: new Observable<ReadonlyArray<Readonly<Thread>>>({
            defaultValue: [],
            equalityCheck: check.deepEquals,
        }),
        /** Every active standalone chat not belonging to a sidebar thread. */
        paneThreads: new Observable<ReadonlyArray<Readonly<Thread>>>({
            defaultValue: [],
            equalityCheck: check.deepEquals,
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
        markedUnreadThreadId: new Observable<SidebarThread['id'] | undefined>({
            defaultValue: undefined,
        }),
    };
}

export type BuildState = ReturnType<typeof createBuildState>;

export type ActiveThreadLists = SelectFrom<BuildState, {chats: true; paneThreads: true}>;

/** The Build activity's state. Undefined while the plugin is off. */
export function findBuildState({
    activityStates,
}: Readonly<SelectFrom<AppContext, {activityStates: true}>>) {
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
    context: SelectFrom<AppContext, {activityStates: true; navigate: true}>;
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
    context: SelectFrom<AppContext, {activityStates: true; folderData: true}>;
    thread: Readonly<SidebarThread>;
}>) {
    if (!context.folderData.value.live) {
        await context.folderData.refresh();
    }
    const folderInfo = context.folderData.value.folderInfo.get(thread.cwd);
    /** Mirrors the server's `archiveSidebarThread`, which keeps a worktree another thread works in. */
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

const pendingThreadLoads = new WeakMap<
    Readonly<BuildState>,
    Readonly<{
        changedThreadIds: Set<string>;
        reading: Promise<void>;
    }>
>();

function mergeThreadChanges<Entry extends Readonly<{id: string}>>({
    snapshot,
    current,
    changedThreadIds,
}: Readonly<{
    snapshot: ReadonlyArray<Entry>;
    current: ReadonlyArray<Entry>;
    changedThreadIds: ReadonlySet<string>;
}>) {
    if (!changedThreadIds.size) {
        return snapshot;
    }
    const changedThreads: Entry[] = [];
    const changedById = new Map<string, Entry>();
    current.forEach((thread) => {
        if (changedThreadIds.has(thread.id)) {
            changedThreads.push(thread);
            changedById.set(thread.id, thread);
        }
    });
    const newThreadIds = new Set(changedById.keys());
    const mergedSnapshot = filterMap(
        snapshot,
        (thread) => {
            if (!changedThreadIds.has(thread.id)) {
                return thread;
            }
            newThreadIds.delete(thread.id);
            return changedById.get(thread.id);
        },
        check.isDefined,
    );
    return newThreadIds.size
        ? [
              ...changedThreads.filter(({id}) => newThreadIds.has(id)),
              ...mergedSnapshot,
          ]
        : mergedSnapshot;
}

/** Loads the active thread lists, keeping changes received while the request is in flight. */
export function loadThreads(state: Readonly<BuildState>) {
    const pending = pendingThreadLoads.get(state);
    if (pending) {
        return pending.reading;
    }
    const changedThreadIds = new Set<string>();
    const reading = readSnapshot();
    pendingThreadLoads.set(state, {
        changedThreadIds,
        reading,
    });
    return reading;

    async function readSnapshot() {
        try {
            const {threads, chats, paneThreads} = await buildClient.call('listThreads', {});
            if (pendingThreadLoads.get(state)?.changedThreadIds !== changedThreadIds) {
                return;
            }
            state.threads.setValue(
                mergeThreadChanges({
                    snapshot: threads,
                    current: state.threads.value || [],
                    changedThreadIds,
                }),
            );
            state.chats.setValue(
                mergeThreadChanges({
                    snapshot: chats,
                    current: state.chats.value,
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
            state.loadError.setValue(undefined);
            state.hasLoadedThreads.setValue(true);
        } catch (error) {
            if (pendingThreadLoads.get(state)?.changedThreadIds === changedThreadIds) {
                state.loadError.setValue(extractErrorMessage(error));
            }
        } finally {
            if (pendingThreadLoads.get(state)?.changedThreadIds === changedThreadIds) {
                pendingThreadLoads.delete(state);
            }
        }
    }
}

/** Adds or replaces one sidebar thread in the state's list. */
export function storeSidebarThread(
    state: Readonly<BuildState>,
    sidebarThread: Readonly<SidebarThread>,
) {
    if (sidebarThread.archivedAt != undefined) {
        removeSidebarThread(state, sidebarThread.id);
        return;
    }
    pendingThreadLoads.get(state)?.changedThreadIds.add(sidebarThread.id);
    state.threads.setValue(upsertThread(state.threads.value || [], sidebarThread));
}

/**
 * Adds or replaces one chat in the state's list, such as one a call just returned. An archived chat
 * is dropped instead, since the server keeps changing a chat while it stops it after archiving.
 */
export function storeChat(state: Readonly<BuildState>, thread: Readonly<Thread>) {
    if (thread.archivedAt != undefined) {
        removeChat(state, thread.id);
        return;
    }
    pendingThreadLoads.get(state)?.changedThreadIds.add(thread.id);
    const threadGroup = thread.sidebarThreadId ? state.chats : state.paneThreads;
    threadGroup.setValue(upsertThread(threadGroup.value, thread));
}

/** Skips re-indexing a thread list by id on every lookup while the same list is current. */
const threadIndexesByList = new WeakMap<
    ReadonlyArray<Readonly<{id: string}>>,
    {
        byId: Map<string, Readonly<{id: string}>>;
        nextIndex: number;
    }
>();

export function findListedThread<Entry extends Readonly<{id: string}>>(
    threads: ReadonlyArray<Entry> | undefined,
    threadId: Entry['id'] | undefined,
): Entry | undefined {
    if (threadId == undefined || !threads?.length) {
        return undefined;
    }
    const previous = threadIndexesByList.get(threads);
    const firstThread = previous ? undefined : threads[0];
    if (firstThread?.id === threadId) {
        return firstThread;
    }
    const index = previous || {
        byId: new Map<string, Readonly<{id: string}>>(),
        nextIndex: 0,
    };
    if (!previous) {
        threadIndexesByList.set(threads, index);
    }
    const cached = index.byId.get(threadId);
    if (cached) {
        return cached as Entry;
    }
    while (index.nextIndex < threads.length) {
        const thread = threads[index.nextIndex++];
        if (!thread) {
            continue;
        }
        const id = thread.id;
        if (!index.byId.has(id)) {
            index.byId.set(id, thread);
            if (id === threadId) {
                return thread;
            }
        }
    }
    return undefined;
}

export function findSidebarThread(state: Readonly<BuildState>, threadId: SidebarThread['id']) {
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
        state.hasLoadedThreads.value &&
        !findSidebarThread(state, firstSubPath satisfies string as SidebarThreadId);
    return subPaths.length > 2 ||
        (firstSubPath === newThreadSubPath && !state.draftRepoPath.value) ||
        isUnknownThread
        ? []
        : undefined;
}

export function findActiveThread(
    {chats, paneThreads}: Readonly<ActiveThreadLists>,
    threadId: Thread['id'],
) {
    return findListedThread(chats.value, threadId) || findListedThread(paneThreads.value, threadId);
}

/** Drops one sidebar thread from the state's list. */
export function removeSidebarThread(
    state: Readonly<BuildState>,
    sidebarThreadId: SidebarThread['id'],
) {
    pendingThreadLoads.get(state)?.changedThreadIds.add(sidebarThreadId);
    const threads = state.threads.value;
    if (threads?.some((thread) => thread.id === sidebarThreadId)) {
        state.threads.setValue(threads.filter((thread) => thread.id !== sidebarThreadId));
    }
}

/** Drops one chat from the state's list, such as one archived or one that failed to create. */
export function removeChat(state: Readonly<BuildState>, threadId: Thread['id']) {
    pendingThreadLoads.get(state)?.changedThreadIds.add(threadId);
    [
        state.chats,
        state.paneThreads,
    ].forEach((threadList) => {
        const threads = threadList.value;
        if (threads.some((thread) => thread.id === threadId)) {
            threadList.setValue(threads.filter((thread) => thread.id !== threadId));
        }
    });
}

/** Loads the thread list and keeps it current from the server's events. Returns the remover. */
export function startThreadSync(state: Readonly<BuildState>) {
    void loadThreads(state);
    const removers = [
        buildClient.listen('sidebarThreadChanged', (sidebarThread) => {
            storeSidebarThread(state, sidebarThread);
        }),
        buildClient.listen('sidebarThreadArchived', ({sidebarThreadId}) => {
            removeSidebarThread(state, sidebarThreadId);
        }),
        buildClient.listen('threadChanged', (thread) => {
            storeChat(state, thread);
        }),
        buildClient.listen('threadArchived', ({threadId}) => {
            removeChat(state, threadId);
        }),
    ];
    const removeReconnectListener = buildClient.listenToReconnect(() => {
        /** The in-flight response may predate events missed while the socket was closed. */
        pendingThreadLoads.delete(state);
        state.hasLoadedThreads.setValue(false);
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
export function findThreadRepos({
    folderData,
}: Readonly<SelectFrom<AppContext, {folderData: true}>>) {
    const folderInfo = folderData.value.folderInfo;
    const cached = threadReposByFolderData.get(folderData);
    if (cached?.folderInfo === folderInfo) {
        return cached.repos;
    }
    /**
     * Copies only from the first changed repo onward, so an unchanged folder list allocates nothing
     * and keeps the cached array.
     */
    let changedRepos: ThreadRepo[] | undefined;
    let repoIndex = 0;
    for (const folder of folderInfo.values()) {
        if (folder.parentRepoPath) {
            continue;
        }
        const name = folder.name || findPathName(folder.path);
        const previousRepo = cached?.repos[repoIndex];
        if (previousRepo?.path === folder.path && previousRepo.name === name) {
            changedRepos?.push(previousRepo);
        } else {
            changedRepos ||= cached?.repos.slice(0, repoIndex) || [];
            changedRepos.push({
                path: folder.path,
                name,
            });
        }
        repoIndex++;
    }
    /**
     * The sidebar keys its group cache on this array, so it stays the same one while paths and
     * names are unchanged.
     */
    const repos =
        changedRepos ||
        (cached?.repos.length === repoIndex ? cached.repos : cached?.repos.slice(0, repoIndex)) ||
        [];
    threadReposByFolderData.set(folderData, {
        folderInfo,
        repos,
    });
    return repos;
}
