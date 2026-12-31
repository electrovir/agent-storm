import {
    aiChatPaneId,
    botsPluginId,
    type NotifyParams,
    PrStatus,
    sidebarThreadOrigins,
    threadTabNames,
    toReviewPrPaths,
} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {type SelectFrom, setFirstLetterCasing, StringCase} from '@augment-vir/common';
import {
    buildPluginId,
    busyThreadStatuses,
    type ChatThreadId,
    type SidebarThread,
    type SidebarThreadId,
    type Thread,
    ThreadOrigin,
    ThreadStatus,
} from '../build-api.js';
import {BuildNotificationName, buildNotificationTypes} from '../notification-types.js';
import {isThreadWorking, readShownThreadStatus} from '../util/thread-activity.js';

/** The parts of a thread its notifications depend on. */
export type NotifierThread = Readonly<
    SelectFrom<
        Thread,
        {
            id: true;
            cwd: true;
            title: true;
            status: true;
            isPriority: true;
            isAskingQuestion: true;
            backgroundTaskCount: true;
            origin: true;
            prUrl: true;
            sidebarThreadId: true;
            ownerUserId: true;
        }
    >
>;

/** The parts of a sidebar thread its tabs' notifications depend on. */
export type NotifierSidebarThread = Readonly<
    SelectFrom<
        SidebarThread,
        {
            id: true;
            title: true;
            isPriority: true;
            ownerUserId: true;
        }
    >
>;

/** The parts of a folder its review notification depends on. */
export type NotifierFolder = ReturnType<PluginServerHost['listFolderPrStatuses']>[number];

/**
 * What a thread entering each status did, for the statuses that need the user, as a phrase that
 * follows the name of the tab that did it.
 */
const attentionReasons: Readonly<
    Record<ThreadStatus, ((thread: NotifierThread) => string) | undefined>
> = {
    [ThreadStatus.Idle]: undefined,
    [ThreadStatus.Running]: undefined,
    [ThreadStatus.NeedsApproval](thread) {
        return thread.isAskingQuestion ? 'asked you a question' : 'waits on your approval';
    },
    [ThreadStatus.Failed]() {
        return 'failed';
    },
};

/**
 * Whether a thread of each origin notifies when it finishes. Review and Watch threads are other
 * plugins' background work.
 */
const notifiesOnFinish: Readonly<Record<ThreadOrigin, boolean>> = {
    [ThreadOrigin.User]: true,
    [ThreadOrigin.SideChat]: true,
    [ThreadOrigin.PaneChat]: true,
    [ThreadOrigin.Review]: false,
    [ThreadOrigin.Watch]: false,
    [ThreadOrigin.SelfImprove]: false,
    /** The Bots plugin reports on its bots' runs instead. */
    [ThreadOrigin.Bot]: false,
};

/** The Review activity's route for the PR at `prUrl`, if it is a GitHub-style PR URL. */
function findReviewPaths(prUrl: string | null | undefined) {
    const segments = prUrl ? URL.parse(prUrl)?.pathname.split('/').filter(Boolean) : undefined;
    if (!segments || !check.isLengthExactly(segments, 4)) {
        return undefined;
    }
    const [
        owner,
        repoName,
        pullSegment,
        number,
    ] = segments;
    return pullSegment === 'pull' && /^\d+$/.test(number)
        ? toReviewPrPaths({
              owner,
              repoName,
              number,
          })
        : undefined;
}

/**
 * Routes to the chat's sidebar thread followed by its own chat id so the Build activity shows its
 * chat tab, not whichever tab was last open.
 */
function findOwnThreadPaths({thread}: Readonly<{thread: NotifierThread}>) {
    return [
        buildPluginId,
        thread.sidebarThreadId || thread.id,
        thread.id,
    ];
}

type ThreadRouteParams = Readonly<{
    thread: NotifierThread;
    threads: ReadonlyMap<NotifierThread['id'], NotifierThread>;
}>;

/**
 * The route of the sidebar thread whose tabs show `thread`, the user's own thread in its folder,
 * followed by `thread`'s id so the Build activity shows its tab.
 */
function findFolderThreadPaths({thread, threads}: ThreadRouteParams) {
    for (const candidate of threads.values()) {
        if (
            candidate.sidebarThreadId &&
            candidate.cwd === thread.cwd &&
            /** Watch mode starts its threads outside any request, so they have no owner. */
            (!thread.ownerUserId || candidate.ownerUserId === thread.ownerUserId)
        ) {
            return [
                buildPluginId,
                candidate.sidebarThreadId,
                thread.id,
            ];
        }
    }
    return undefined;
}

/** A Build folder's AI Review and AI Watch tabs show there, and a review folder's in Review. */
function findPrThreadPaths(params: ThreadRouteParams) {
    return (
        findFolderThreadPaths(params) ||
        findReviewPaths(params.thread.prUrl) || [
            buildPluginId,
        ]
    );
}

/** The route that shows each origin's thread. */
const threadPathFinders: Readonly<Record<ThreadOrigin, (params: ThreadRouteParams) => string[]>> = {
    [ThreadOrigin.User]: findOwnThreadPaths,
    [ThreadOrigin.SelfImprove]: findOwnThreadPaths,
    [ThreadOrigin.Bot]({thread}) {
        return [
            botsPluginId,
            thread.id,
            aiChatPaneId,
        ];
    },
    [ThreadOrigin.SideChat]: findOwnThreadPaths,
    [ThreadOrigin.PaneChat](params) {
        return (
            findFolderThreadPaths(params) || [
                buildPluginId,
            ]
        );
    },
    [ThreadOrigin.Review]: findPrThreadPaths,
    [ThreadOrigin.Watch]: findPrThreadPaths,
};

/**
 * The notification `thread` changing from `previous` calls for, if any. `previous` is undefined for
 * a thread not seen before. `threads` are every other known thread, to route pane chats to.
 */
export function findThreadNotification({
    previous,
    thread,
    threads,
    sidebarThreads,
}: Readonly<
    ThreadRouteParams & {
        previous: NotifierThread | undefined;
        sidebarThreads: ReadonlyMap<NotifierSidebarThread['id'], NotifierSidebarThread>;
    }
>) {
    const status = readShownThreadStatus(thread);
    const attentionReason =
        previous && readShownThreadStatus(previous) === status
            ? undefined
            : attentionReasons[status]?.(thread);
    const isFinished =
        !!previous &&
        notifiesOnFinish[thread.origin] &&
        status === ThreadStatus.Idle &&
        isThreadWorking(previous) &&
        !isThreadWorking(thread);
    /** A chat in a sidebar thread is flagged through that thread, not its own row. */
    const isPriority = thread.sidebarThreadId
        ? !!sidebarThreads.get(thread.sidebarThreadId)?.isPriority
        : thread.isPriority;
    const type = attentionReason
        ? buildNotificationTypes[BuildNotificationName.NeedsAttention]
        : isFinished
          ? buildNotificationTypes[
                isPriority
                    ? BuildNotificationName.PriorityThreadFinished
                    : BuildNotificationName.ThreadFinished
            ]
          : undefined;
    if (!type) {
        return undefined;
    }
    const paths = threadPathFinders[thread.origin]({
        thread,
        threads,
    });
    /**
     * A thread shown in a sidebar thread's tabs goes by the title of the sidebar thread it opens,
     * since its own title never shows in the sidebar, and its tab's name.
     */
    const sidebarThread =
        paths[0] === buildPluginId && paths[1] != undefined
            ? sidebarThreads.get(paths[1] satisfies string as SidebarThreadId)
            : undefined;
    const shownThread =
        (sidebarThread?.ownerUserId || undefined) === (thread.ownerUserId || undefined)
            ? sidebarThread
            : undefined;
    const action = attentionReason || 'finished';
    return {
        type,
        title: shownThread?.title || thread.title || 'Untitled thread',
        reason: shownThread
            ? `${threadTabNames[thread.origin]} ${action}`
            : setFirstLetterCasing(action, StringCase.Upper),
        paths,
        folder: thread.cwd,
        audience: {
            ownerUserId: thread.ownerUserId || undefined,
        },
    };
}

/**
 * Tracks every thread and folder to notify on their changes. Nothing notifies until `seed` gives
 * the state the app started with, so restoring that state stays silent.
 */
export function createThreadNotifier({
    notify,
    rescind,
}: Readonly<{
    notify: (params: NotifyParams) => void;
    /** Takes back the notifications of `type` that open `paths`. */
    rescind: (params: Readonly<SelectFrom<NotifyParams, {type: true; paths: true}>>) => void;
}>) {
    const threads = new Map<NotifierThread['id'], NotifierThread>();
    const sidebarThreads = new Map<NotifierSidebarThread['id'], NotifierSidebarThread>();
    const unfinishedThreads = new Map<string, NotifierThread>();
    const folders = new Map<string, NotifierFolder>();
    /**
     * The review each folder already notified of and the route that notification opens, so a review
     * notifies once and is taken back once its PR stops being ready. Its threads working again or
     * its status flickering to no PR between GitHub lookups doesn't take it back.
     */
    const notifiedReviews = new Map<
        string,
        Readonly<{
            prUrl: string;
            paths: ReadonlyArray<string>;
        }>
    >();
    /** Threads with unfinished follow-up work and their working snapshot before a held finish. */
    const heldThreads = new Map<
        string,
        Readonly<{
            releases: ReadonlyArray<() => void>;
            workingThread: NotifierThread | undefined;
        }>
    >();
    /**
     * Sidebar threads whose finish waits on another thread's work, each with how it looked while
     * still working.
     */
    const waitingFinishes = new Map<NotifierThread['id'], NotifierThread>();
    const notifierState = {
        isSeeded: false,
        shouldRecheckAllFinishes: false,
    };

    function isThreadCompanion({
        thread,
        companion,
    }: Readonly<{thread: NotifierThread; companion: NotifierThread}>) {
        return (
            companion.id !== thread.id &&
            ((!!thread.sidebarThreadId && companion.sidebarThreadId === thread.sidebarThreadId) ||
                (companion.cwd === thread.cwd &&
                    !companion.sidebarThreadId &&
                    !sidebarThreadOrigins.includes(companion.origin)))
        );
    }

    function refreshUnfinishedThread(thread: NotifierThread) {
        if (
            busyThreadStatuses[thread.status] ||
            isThreadWorking(thread) ||
            heldThreads.has(thread.id)
        ) {
            unfinishedThreads.set(thread.id, thread);
        } else {
            unfinishedThreads.delete(thread.id);
        }
    }

    function rememberThread(thread: NotifierThread) {
        threads.set(thread.id, thread);
        refreshUnfinishedThread(thread);
    }

    /** A companion can report idle while after-turn actions or session recovery still run. */
    function hasUnfinishedCompanionWork(thread: NotifierThread) {
        if (!sidebarThreadOrigins.includes(thread.origin)) {
            return false;
        }
        for (const other of unfinishedThreads.values()) {
            if (
                isThreadCompanion({
                    thread,
                    companion: other,
                })
            ) {
                return true;
            }
        }
        return false;
    }

    function sendFinish({
        workingThread,
        thread,
        notification,
    }: Readonly<{
        workingThread: NotifierThread;
        thread: NotifierThread;
        notification?: NotifyParams | undefined;
    }>) {
        if (hasUnfinishedCompanionWork(thread)) {
            waitingFinishes.set(thread.id, workingThread);
            return;
        }
        waitingFinishes.delete(thread.id);
        const resolvedNotification =
            notification ||
            findThreadNotification({
                previous: workingThread,
                thread,
                threads,
                sidebarThreads,
            });
        if (resolvedNotification) {
            notify(resolvedNotification);
        }
    }

    function sendWaitingFinishes({
        changedThread,
        previous,
    }: Readonly<{
        changedThread: NotifierThread | undefined;
        previous?: NotifierThread | undefined;
    }>) {
        const shouldRecheckAll = notifierState.shouldRecheckAllFinishes;
        notifierState.shouldRecheckAllFinishes = false;
        waitingFinishes.forEach((workingThread, threadId) => {
            const thread = threads.get(threadId);
            if (
                thread &&
                !heldThreads.has(threadId) &&
                (shouldRecheckAll ||
                    !changedThread ||
                    threadId === changedThread.id ||
                    isThreadCompanion({
                        thread,
                        companion: changedThread,
                    }) ||
                    (previous &&
                        isThreadCompanion({
                            thread,
                            companion: previous,
                        })))
            ) {
                sendFinish({
                    workingThread,
                    thread,
                });
            }
        });
    }

    function checkFolder(
        path: string,
        threadsByFolder?: ReadonlyMap<string, ReadonlyArray<NotifierThread>> | undefined,
    ) {
        const folder = folders.get(path);
        const notified = notifiedReviews.get(path);
        if (
            folder &&
            notified &&
            folder.prStatus !== PrStatus.None &&
            (folder.prUrl !== notified.prUrl || folder.prStatus !== PrStatus.ReviewStarted)
        ) {
            notifiedReviews.delete(path);
            rescind({
                type: buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview],
                paths: notified.paths,
            });
        }
        if (
            !folder?.prUrl ||
            folder.prStatus !== PrStatus.ReviewStarted ||
            notifiedReviews.has(path)
        ) {
            return;
        }
        let userThread: NotifierThread | undefined;
        const folderThreads = threadsByFolder ? threadsByFolder.get(path) || [] : threads.values();
        for (const thread of folderThreads) {
            if (!threadsByFolder && thread.cwd !== path) {
                continue;
            } else if (unfinishedThreads.has(thread.id)) {
                return;
            } else if (thread.origin === ThreadOrigin.User) {
                userThread ||= thread;
            }
        }
        if (userThread) {
            const paths = [
                buildPluginId,
                userThread.sidebarThreadId || userThread.id,
            ];
            notifiedReviews.set(path, {
                prUrl: folder.prUrl,
                paths,
            });
            if (notifierState.isSeeded) {
                notify({
                    type: buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview],
                    title:
                        (userThread.sidebarThreadId &&
                            sidebarThreads.get(userThread.sidebarThreadId)?.title) ||
                        userThread.title ||
                        'Untitled thread',
                    reason: 'Ready for your review',
                    paths,
                    folder: folder.path,
                    audience: {
                        ownerUserId: userThread.ownerUserId || undefined,
                    },
                });
            }
        }
    }

    return {
        seed({
            threads: seedThreads,
            sidebarThreads: seedSidebarThreads,
            folders: seedFolders,
        }: Readonly<{
            threads: ReadonlyArray<NotifierThread>;
            sidebarThreads: ReadonlyArray<NotifierSidebarThread>;
            folders: ReadonlyArray<NotifierFolder>;
        }>) {
            notifierState.shouldRecheckAllFinishes ||=
                !!seedThreads.length && !!waitingFinishes.size;
            seedThreads.forEach(rememberThread);
            seedSidebarThreads.forEach((sidebarThread) => {
                sidebarThreads.set(sidebarThread.id, sidebarThread);
            });
            /** A folder's PR can change while the startup thread list is still loading. */
            seedFolders.forEach((folder) => {
                if (!folders.has(folder.path)) {
                    folders.set(folder.path, folder);
                }
            });
            const threadsByFolder =
                !notifierState.isSeeded &&
                Array.from(folders.values()).some(
                    ({prStatus, prUrl}) => prStatus === PrStatus.ReviewStarted && !!prUrl,
                )
                    ? Map.groupBy(threads.values(), ({cwd}) => cwd)
                    : undefined;
            folders.forEach(({path}) => checkFolder(path, threadsByFolder));
            notifierState.isSeeded = true;
        },
        observeThread(thread: NotifierThread) {
            const previous = threads.get(thread.id);
            rememberThread(thread);
            if (!notifierState.isSeeded) {
                return;
            }
            const notification = findThreadNotification({
                previous,
                thread,
                threads,
                sidebarThreads,
            });
            /** A question answered or a failure retried anywhere no longer needs the user. */
            if (
                previous &&
                attentionReasons[readShownThreadStatus(previous)] &&
                !attentionReasons[readShownThreadStatus(thread)]
            ) {
                rescind({
                    type: buildNotificationTypes[BuildNotificationName.NeedsAttention],
                    paths: threadPathFinders[thread.origin]({
                        thread,
                        threads,
                    }),
                });
            }
            const hold = heldThreads.get(thread.id);
            const isWorking = isThreadWorking(thread);
            if (hold && isWorking) {
                heldThreads.set(thread.id, {
                    ...hold,
                    workingThread: undefined,
                });
            }
            if (thread.status !== ThreadStatus.Idle || isWorking) {
                waitingFinishes.delete(thread.id);
            }
            const isFinish =
                !!notification &&
                notification.type !== buildNotificationTypes[BuildNotificationName.NeedsAttention];
            if (hold && isFinish) {
                heldThreads.set(thread.id, {
                    ...hold,
                    workingThread: previous,
                });
            } else if (isFinish && previous) {
                sendFinish({
                    workingThread: previous,
                    thread,
                    notification,
                });
            } else if (notification) {
                notify(notification);
            }
            sendWaitingFinishes({
                changedThread: thread,
                previous,
            });
            checkFolder(thread.cwd);
            if (previous && previous.cwd !== thread.cwd) {
                checkFolder(previous.cwd);
            }
        },
        /** The returned function releases just this hold and can safely be called again. */
        holdFinish(threadId: ChatThreadId) {
            function release() {
                const hold = heldThreads.get(threadId);
                if (!hold?.releases.includes(release)) {
                    return;
                }
                const releases = hold.releases.filter((pending) => pending !== release);
                if (releases.length) {
                    heldThreads.set(threadId, {
                        ...hold,
                        releases,
                    });
                    return;
                }
                heldThreads.delete(threadId);
                const thread = threads.get(threadId);
                if (!thread) {
                    return;
                }
                refreshUnfinishedThread(thread);
                if (hold.workingThread && thread.status === ThreadStatus.Idle) {
                    sendFinish({
                        workingThread: hold.workingThread,
                        thread,
                    });
                }
                sendWaitingFinishes({
                    changedThread: thread,
                });
                checkFolder(thread.cwd);
            }

            const hold = heldThreads.get(threadId);
            heldThreads.set(threadId, {
                workingThread: hold?.workingThread,
                releases: [
                    ...(hold?.releases || []),
                    release,
                ],
            });
            const thread = threads.get(threadId);
            if (thread) {
                refreshUnfinishedThread(thread);
            }
            return release;
        },
        forgetThread(threadId: ChatThreadId) {
            const previous = threads.get(threadId);
            threads.delete(threadId);
            unfinishedThreads.delete(threadId);
            heldThreads.delete(threadId);
            waitingFinishes.delete(threadId);
            sendWaitingFinishes({
                changedThread: previous,
            });
            if (previous) {
                checkFolder(previous.cwd);
            }
        },
        observeSidebarThread(sidebarThread: NotifierSidebarThread) {
            sidebarThreads.set(sidebarThread.id, sidebarThread);
        },
        forgetSidebarThread(sidebarThreadId: SidebarThreadId) {
            sidebarThreads.delete(sidebarThreadId);
        },
        observeFolder(folder: NotifierFolder) {
            folders.set(folder.path, folder);
            if (notifierState.isSeeded) {
                checkFolder(folder.path);
            }
        },
    };
}
