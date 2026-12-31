import {aiChatPaneId, botsPluginId, PrStatus, type NotifyParams} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {selectFrom, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    buildPluginId,
    ThreadOrigin,
    ThreadStatus,
    type ChatThreadId,
    type SidebarThreadId,
} from '../build-api.js';
import {BuildNotificationName, buildNotificationTypes} from '../notification-types.js';
import {
    createThreadNotifier,
    findThreadNotification,
    type NotifierFolder,
    type NotifierSidebarThread,
    type NotifierThread,
} from './thread-notifications.js';

const userThread: NotifierThread = {
    id: 'thread-1' satisfies string as ChatThreadId,
    cwd: '/repos/app-feature',
    title: 'Fix the build',
    status: ThreadStatus.Idle,
    isPriority: false,
    isAskingQuestion: false,
    backgroundTaskCount: 0,
    origin: ThreadOrigin.User,
    prUrl: null,
    sidebarThreadId: 'thread-1' satisfies string as SidebarThreadId,
    ownerUserId: null,
};

const userSidebarThread: NotifierSidebarThread = {
    id: 'thread-1' satisfies string as SidebarThreadId,
    title: 'Fix the build',
    isPriority: false,
    ownerUserId: null,
};

const sidebarThreads = new Map([
    [
        userSidebarThread.id,
        userSidebarThread,
    ],
]);

const runningThread: NotifierThread = {
    ...userThread,
    status: ThreadStatus.Running,
};

const reviewFolder: NotifierFolder = {
    path: userThread.cwd,
    prUrl: 'https://github.com/example/app/pull/12',
    prStatus: PrStatus.ReviewStarted,
};

function findTypeId({
    isPriority,
    ...params
}: Readonly<{previous: NotifierThread; thread: NotifierThread; isPriority?: boolean}>) {
    return findThreadNotification({
        ...params,
        threads: new Map(),
        sidebarThreads: new Map([
            [
                userSidebarThread.id,
                {
                    ...userSidebarThread,
                    isPriority: !!isPriority,
                },
            ],
        ]),
    })?.type.id;
}

describe(findThreadNotification.name, () => {
    it("opens the exact AI Chat thread that asked a bot's question", () => {
        const botThread = {
            ...runningThread,
            origin: ThreadOrigin.Bot,
        };
        assert.deepEquals(
            findThreadNotification({
                previous: botThread,
                thread: {
                    ...botThread,
                    status: ThreadStatus.NeedsApproval,
                    isAskingQuestion: true,
                },
                threads: new Map(),
                sidebarThreads,
            })?.paths,
            [
                botsPluginId,
                botThread.id,
                aiChatPaneId,
            ],
        );
    });

    it('picks the finish type by priority and skips a thread whose background tasks still work', () => {
        assert.deepEquals(
            [
                findTypeId({
                    previous: runningThread,
                    thread: userThread,
                }),
                findTypeId({
                    previous: runningThread,
                    thread: userThread,
                    isPriority: true,
                }),
                findTypeId({
                    previous: runningThread,
                    thread: {
                        ...userThread,
                        backgroundTaskCount: 1,
                    },
                }),
            ],
            [
                buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                buildNotificationTypes[BuildNotificationName.PriorityThreadFinished].id,
                undefined,
            ],
        );
    });

    it('asks for attention once per status and routes a review thread to its PR', () => {
        const reviewThread: NotifierThread = {
            ...runningThread,
            origin: ThreadOrigin.Review,
            prUrl: 'https://github.com/example/app/pull/12',
        };
        const questionThread: NotifierThread = {
            ...reviewThread,
            status: ThreadStatus.NeedsApproval,
            isAskingQuestion: true,
        };
        assert.deepEquals(
            [
                findThreadNotification({
                    previous: reviewThread,
                    thread: questionThread,
                    threads: new Map(),
                    sidebarThreads,
                }),
                findThreadNotification({
                    previous: questionThread,
                    thread: questionThread,
                    threads: new Map(),
                    sidebarThreads,
                }),
            ],
            [
                {
                    type: buildNotificationTypes[BuildNotificationName.NeedsAttention],
                    title: 'Fix the build',
                    reason: 'Asked you a question',
                    paths: [
                        'review',
                        'example',
                        'app',
                        '12',
                    ],
                    folder: userThread.cwd,
                    audience: {
                        ownerUserId: undefined,
                    },
                },
                undefined,
            ],
        );
    });

    it("routes an ownerless watch thread to its folder's sidebar thread, or to its PR without one", () => {
        const watchThread: NotifierThread = {
            ...runningThread,
            id: 'watch-thread' satisfies string as ChatThreadId,
            title: 'PR 12 rebase',
            origin: ThreadOrigin.Watch,
            prUrl: 'https://github.com/example/app/pull/12',
        };
        const questionThread: NotifierThread = {
            ...watchThread,
            status: ThreadStatus.NeedsApproval,
            isAskingQuestion: true,
        };
        assert.deepEquals(
            [
                findThreadNotification({
                    previous: watchThread,
                    thread: questionThread,
                    threads: new Map([
                        [
                            userThread.id,
                            userThread,
                        ],
                    ]),
                    sidebarThreads,
                }),
                findThreadNotification({
                    previous: watchThread,
                    thread: questionThread,
                    threads: new Map([
                        [
                            userThread.id,
                            {
                                ...userThread,
                                ownerUserId: 'user-1',
                            },
                        ],
                    ]),
                    sidebarThreads: new Map([
                        [
                            userSidebarThread.id,
                            {
                                ...userSidebarThread,
                                ownerUserId: 'user-1',
                            },
                        ],
                    ]),
                }),
                findThreadNotification({
                    previous: watchThread,
                    thread: questionThread,
                    threads: new Map(),
                    sidebarThreads,
                }),
            ].map((notification) => {
                return (
                    notification &&
                    selectFrom(notification, {
                        title: true,
                        reason: true,
                        paths: true,
                    })
                );
            }),
            [
                {
                    title: userThread.title,
                    reason: 'AI Watch asked you a question',
                    paths: [
                        buildPluginId,
                        userThread.id,
                        watchThread.id,
                    ],
                },
                {
                    title: watchThread.title,
                    reason: 'Asked you a question',
                    paths: [
                        buildPluginId,
                        userThread.id,
                        watchThread.id,
                    ],
                },
                {
                    title: watchThread.title,
                    reason: 'Asked you a question',
                    paths: [
                        'review',
                        'example',
                        'app',
                        '12',
                    ],
                },
            ],
        );
    });

    it('names the sidebar thread, not its chat tab, when a tab asks a question', () => {
        const tabThread: NotifierThread = {
            ...runningThread,
            id: 'tab-thread' satisfies string as ChatThreadId,
            title: 'AI Chat',
        };
        assert.deepEquals(
            selectFrom(
                assertWrap.isDefined(
                    findThreadNotification({
                        previous: tabThread,
                        thread: {
                            ...tabThread,
                            status: ThreadStatus.NeedsApproval,
                            isAskingQuestion: true,
                        },
                        threads: new Map(),
                        sidebarThreads,
                    }),
                ),
                {
                    title: true,
                    paths: true,
                },
            ),
            {
                title: userSidebarThread.title,
                paths: [
                    buildPluginId,
                    userSidebarThread.id,
                    tabThread.id,
                ],
            },
        );
    });

    it("asks for attention when an ask_user question opens and doesn't report its turn ending", () => {
        const askingThread: NotifierThread = {
            ...runningThread,
            isAskingQuestion: true,
        };
        assert.deepEquals(
            [
                findTypeId({
                    previous: runningThread,
                    thread: askingThread,
                }),
                findTypeId({
                    previous: askingThread,
                    thread: {
                        ...askingThread,
                        status: ThreadStatus.Idle,
                    },
                }),
            ],
            [
                buildNotificationTypes[BuildNotificationName.NeedsAttention].id,
                undefined,
            ],
        );
    });
});

describe(createThreadNotifier.name, () => {
    it('names the sidebar chat when its Watch tab asks a question', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const watchThread: NotifierThread = {
            ...runningThread,
            id: 'watch-thread' satisfies string as ChatThreadId,
            title: 'Refresh PR checks',
            origin: ThreadOrigin.Watch,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                userThread,
                watchThread,
            ],
            folders: [],
        });
        notifier.observeThread({
            ...watchThread,
            status: ThreadStatus.NeedsApproval,
            isAskingQuestion: true,
        });

        assert.deepEquals(
            sent.map((notification) => {
                return selectFrom(notification, {
                    paths: true,
                    reason: true,
                    title: true,
                });
            }),
            [
                {
                    paths: [
                        buildPluginId,
                        userThread.id,
                        watchThread.id,
                    ],
                    reason: 'AI Watch asked you a question',
                    title: userThread.title,
                },
            ],
        );
    });

    it('takes back the attention notification once the question is answered', () => {
        const rescinded: SelectFrom<NotifyParams, {type: true; paths: true}>[] = [];
        const notifier = createThreadNotifier({
            notify() {},
            rescind(params) {
                rescinded.push(params);
            },
        });
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
            ],
            folders: [],
        });
        notifier.observeThread({
            ...runningThread,
            status: ThreadStatus.NeedsApproval,
            isAskingQuestion: true,
        });
        const whileAsking = rescinded.length;
        notifier.observeThread(runningThread);
        assert.deepEquals(
            {
                whileAsking,
                rescinded,
            },
            {
                whileAsking: 0,
                rescinded: [
                    {
                        type: buildNotificationTypes[BuildNotificationName.NeedsAttention],
                        paths: [
                            buildPluginId,
                            userThread.id,
                            userThread.id,
                        ],
                    },
                ],
            },
        );
    });

    it('uses a folder PR change received during startup when the thread finishes', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        notifier.observeFolder(reviewFolder);
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
            ],
            folders: [
                {
                    ...reviewFolder,
                    prStatus: PrStatus.AwaitingReview,
                },
            ],
        });
        const whileSeeding = sent.length;

        notifier.observeThread(userThread);
        assert.deepEquals(
            {
                whileSeeding,
                types: sent.map(({type}) => type.id),
            },
            {
                whileSeeding: 0,
                types: [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                    buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview].id,
                ],
            },
        );
    });

    it('holds a finish until after-turn work ends, and drops it if the thread runs again', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
            ],
            folders: [],
        });
        const releaseFirstFinish = notifier.holdFinish(userThread.id);
        notifier.observeThread(userThread);
        notifier.observeThread(runningThread);
        releaseFirstFinish();
        const afterContinuation = sent.length;
        const releaseNextFinish = notifier.holdFinish(userThread.id);
        notifier.observeThread(userThread);
        const whileHeld = sent.length;
        releaseNextFinish();
        assert.deepEquals(
            [
                afterContinuation,
                whileHeld,
                sent.map((params) => params.type.id),
            ],
            [
                0,
                0,
                [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                ],
            ],
        );
    });

    it("waits for the folder's AI Watch tab to stop before notifying a finish", () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const watchThread: NotifierThread = {
            ...userThread,
            id: 'thread-2' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
        };
        const runningWatchThread: NotifierThread = {
            ...watchThread,
            status: ThreadStatus.Running,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
                runningWatchThread,
            ],
            folders: [],
        });
        notifier.observeThread(userThread);
        const whileWatchWorks = sent.length;
        notifier.observeThread(watchThread);
        const afterWatchStops = sent.length;

        notifier.observeThread(runningWatchThread);
        notifier.observeThread(runningThread);
        notifier.observeThread(userThread);
        notifier.observeThread(runningThread);
        notifier.observeThread(watchThread);
        const afterThreadRanAgain = sent.length;
        notifier.observeThread(userThread);
        assert.deepEquals(
            {
                whileWatchWorks,
                afterWatchStops,
                afterThreadRanAgain,
                types: sent.map((params) => params.type.id),
            },
            {
                whileWatchWorks: 0,
                afterWatchStops: 1,
                afterThreadRanAgain: 1,
                types: [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                ],
            },
        );
    });

    it('holds Finished while a companion waits for an answer', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const companion = {
            ...runningThread,
            id: 'companion' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
            sidebarThreadId: null,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
                companion,
            ],
            folders: [
                reviewFolder,
            ],
        });
        notifier.observeThread(userThread);
        notifier.observeThread({
            ...companion,
            status: ThreadStatus.NeedsApproval,
            isAskingQuestion: true,
        });
        const whileQuestionOpen = sent.map(({type}) => type.id);

        notifier.observeThread(runningThread);
        notifier.observeThread(userThread);
        const afterAnotherFinish = sent.length;
        notifier.observeThread(companion);
        const afterAnswer = sent.length;
        notifier.observeThread({
            ...companion,
            status: ThreadStatus.Idle,
        });
        assert.deepEquals(
            {
                whileQuestionOpen,
                afterAnotherFinish,
                afterAnswer,
                allTypes: sent.map(({type}) => type.id),
            },
            {
                whileQuestionOpen: [
                    buildNotificationTypes[BuildNotificationName.NeedsAttention].id,
                ],
                afterAnotherFinish: 1,
                afterAnswer: 1,
                allTypes: [
                    buildNotificationTypes[BuildNotificationName.NeedsAttention].id,
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                    buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview].id,
                ],
            },
        );
    });

    it('releases a waiting finish when its companion moves to another checkout', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const companion = {
            ...runningThread,
            id: 'companion' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
            sidebarThreadId: null,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
                companion,
            ],
            folders: [],
        });
        notifier.observeThread(userThread);
        const whileWaiting = sent.length;
        notifier.observeThread({
            ...companion,
            cwd: '/repos/other-checkout',
        });

        assert.deepEquals(
            {
                whileWaiting,
                types: sent.map(({type}) => type.id),
            },
            {
                whileWaiting: 0,
                types: [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                ],
            },
        );
    });

    it('waits for a companion to release its finish after reporting idle', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const watchThread: NotifierThread = {
            ...runningThread,
            id: 'thread-2' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
                watchThread,
            ],
            folders: [],
        });
        notifier.observeThread(userThread);
        const releaseFinish = notifier.holdFinish(watchThread.id);
        notifier.observeThread({
            ...watchThread,
            status: ThreadStatus.Idle,
        });
        const whileHeld = sent.length;

        releaseFinish();
        releaseFinish();
        assert.deepEquals(
            {
                whileHeld,
                types: sent.map((params) => params.type.id),
            },
            {
                whileHeld: 0,
                types: [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                ],
            },
        );
    });

    it('tracks holds on idle companions both before and after seeding', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const watchThread: NotifierThread = {
            ...userThread,
            id: 'watch-thread' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
        };
        const releaseSeededHold = notifier.holdFinish(watchThread.id);
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
                watchThread,
            ],
            folders: [],
        });
        notifier.observeThread(userThread);
        const whileSeededHold = sent.length;
        releaseSeededHold();
        const afterSeededHold = sent.length;

        const releaseIdleHold = notifier.holdFinish(watchThread.id);
        notifier.observeThread(runningThread);
        notifier.observeThread(userThread);
        const whileIdleHold = sent.length;
        notifier.forgetThread(watchThread.id);
        releaseIdleHold();
        assert.deepEquals(
            {
                whileSeededHold,
                afterSeededHold,
                whileIdleHold,
                types: sent.map(({type}) => type.id),
            },
            {
                whileSeededHold: 0,
                afterSeededHold: 1,
                whileIdleHold: 1,
                types: [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                ],
            },
        );
    });

    it('waits for after-turn work before notifying that a worktree is ready for review', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        const watchThread: NotifierThread = {
            ...runningThread,
            id: 'thread-2' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                userThread,
                watchThread,
            ],
            folders: [
                reviewFolder,
            ],
        });
        const releaseFinish = notifier.holdFinish(watchThread.id);
        notifier.observeThread({
            ...watchThread,
            status: ThreadStatus.Idle,
        });
        const whileHeld = sent.length;

        releaseFinish();
        assert.deepEquals(
            {
                whileHeld,
                types: sent.map((params) => params.type.id),
            },
            {
                whileHeld: 0,
                types: [
                    buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview].id,
                ],
            },
        );
    });

    it('waits for every overlapping hold before notifying that a thread and its worktree are ready', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
            ],
            folders: [
                reviewFolder,
            ],
        });
        const releaseAfterTurn = notifier.holdFinish(userThread.id);
        const releaseRecovery = notifier.holdFinish(userThread.id);
        notifier.observeThread(userThread);
        releaseAfterTurn();
        releaseAfterTurn();
        const whileHeld = sent.length;

        releaseRecovery();
        assert.deepEquals(
            {
                whileHeld,
                types: sent.map((params) => params.type.id),
            },
            {
                whileHeld: 0,
                types: [
                    buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
                    buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview].id,
                ],
            },
        );
    });

    it('waits for a thread to finish after asking for approval before notifying review readiness', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                runningThread,
            ],
            folders: [
                reviewFolder,
            ],
        });
        notifier.observeThread({
            ...runningThread,
            status: ThreadStatus.NeedsApproval,
        });
        const whileWaiting = sent.map((params) => params.type.id);
        notifier.observeThread(userThread);

        assert.deepEquals(
            {
                whileWaiting,
                allTypes: sent.map((params) => params.type.id),
            },
            {
                whileWaiting: [
                    buildNotificationTypes[BuildNotificationName.NeedsAttention].id,
                ],
                allTypes: [
                    buildNotificationTypes[BuildNotificationName.NeedsAttention].id,
                    buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview].id,
                ],
            },
        );
    });

    it('stays silent for the seeded review, even after its threads work again', () => {
        const sent: NotifyParams[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind() {},
        });
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                userThread,
            ],
            folders: [
                reviewFolder,
            ],
        });
        notifier.observeThread(runningThread);
        notifier.observeThread(userThread);
        notifier.observeFolder(reviewFolder);
        assert.deepEquals(
            sent.map((params) => params.type.id),
            [
                buildNotificationTypes[BuildNotificationName.ThreadFinished].id,
            ],
        );
    });

    it('notifies a review once its threads stop working, takes it back when the PR stops being ready, and notifies again once it is', () => {
        const sent: NotifyParams[] = [];
        const rescinded: SelectFrom<NotifyParams, {type: true; paths: true}>[] = [];
        const notifier = createThreadNotifier({
            notify(params) {
                sent.push(params);
            },
            rescind(params) {
                rescinded.push(params);
            },
        });
        const watchThread: NotifierThread = {
            ...userThread,
            id: 'thread-2' satisfies string as ChatThreadId,
            origin: ThreadOrigin.Watch,
        };
        const runningWatchThread: NotifierThread = {
            ...watchThread,
            status: ThreadStatus.Running,
        };
        notifier.seed({
            sidebarThreads: [
                userSidebarThread,
            ],
            threads: [
                userThread,
                runningWatchThread,
            ],
            folders: [],
        });
        notifier.observeFolder(reviewFolder);
        const whileWorking = sent.length;
        notifier.observeThread(watchThread);
        notifier.observeFolder({
            ...reviewFolder,
            prStatus: PrStatus.None,
            prUrl: null,
        });
        notifier.observeFolder(reviewFolder);
        notifier.observeThread(runningWatchThread);
        notifier.observeThread(watchThread);
        const whileReady = {
            sent: sent.length,
            rescinded: rescinded.length,
        };
        notifier.observeFolder({
            ...reviewFolder,
            prStatus: PrStatus.AwaitingReview,
        });
        const afterLeaving = sent.length;
        notifier.observeFolder(reviewFolder);
        const reviewNotification = {
            type: buildNotificationTypes[BuildNotificationName.WorktreeNeedsReview],
            paths: [
                buildPluginId,
                userThread.id,
            ],
        };
        assert.deepEquals(
            {
                whileWorking,
                whileReady,
                afterLeaving,
                sent: sent.map((params) => {
                    return selectFrom(params, {
                        type: true,
                        paths: true,
                    });
                }),
                rescinded,
            },
            {
                whileWorking: 0,
                whileReady: {
                    sent: 1,
                    rescinded: 0,
                },
                afterLeaving: 1,
                sent: [
                    reviewNotification,
                    reviewNotification,
                ],
                rescinded: [
                    reviewNotification,
                ],
            },
        );
    });
});
