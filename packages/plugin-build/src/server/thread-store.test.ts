import {UserRole, type PublicUser} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {awaitedForEach, createArray, selectFrom, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    applySqliteMigrations,
    createSqliteWorkerAdapter,
    startPerfTrace,
    takePerfTrace,
} from 'agent-storm-util';
import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {
    AiProvider,
    ApprovalDecision,
    ApprovalKind,
    RuntimeMode,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadOrigin,
    ThreadStatus,
    type buildApi,
} from '../build-api.js';
import {PrismaClient} from './generated/client.js';
import {createThreadStore} from './thread-store.js';

const testThread = {
    id: 'thread-1',
    repoPath: '/repo',
    provider: AiProvider.Codex,
    model: 'test-model',
    runtimeMode: RuntimeMode.FullAccess,
    title: 'Test thread',
};

async function withThreadDatabase(callback: (prismaClient: PrismaClient) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'thread-store-'));
    const databasePath = join(dir, 'build.db');
    await applySqliteMigrations({
        databasePath,
        migrationsDir: resolve(import.meta.dirname, '..', '..', 'prisma', 'migrations'),
    });
    const prismaClient = new PrismaClient({
        adapter: createSqliteWorkerAdapter({
            databasePath,
            workerPath: await bundleSqliteWorker(dir),
        }),
    });
    try {
        await callback(prismaClient);
    } finally {
        await prismaClient.$disconnect();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

describe(createThreadStore.name, () => {
    it('reports new and restored threads and selects only open threads in the account and repo', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const owner = {
                id: 'owner' satisfies string as PublicUser['id'],
                role: UserRole.Admin,
            };
            const opened: string[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return owner;
                },
                onThreadOpened({id}) {
                    opened.push(id);
                },
                emit() {},
            });
            const thread = await store.createThread({
                ...testThread,
                ownerUserId: owner.id,
            });
            await store.archiveThread(thread.id);
            await store.createThread({
                ...testThread,
                id: 'side',
                origin: ThreadOrigin.SideChat,
                cwd: '/worktree',
                ownerUserId: owner.id,
            });
            await store.createThread({
                ...testThread,
                id: 'watch',
                origin: ThreadOrigin.Watch,
            });
            await store.createThread({
                ...testThread,
                id: 'other-owner',
                ownerUserId: 'other',
            });
            await store.createThread({
                ...testThread,
                id: 'other-repo',
                repoPath: '/other',
            });
            assert.deepEquals(
                (await store.listActiveRepoThreads(testThread.repoPath))
                    .map(({id}) => id)
                    .toSorted(),
                [
                    'side',
                    'watch',
                ],
            );
            await store.unarchiveThread({
                threadId: thread.id,
                cwd: undefined,
            });
            assert.deepEquals(opened, [
                thread.id,
                'side',
                'watch',
                'other-owner',
                'other-repo',
                thread.id,
            ]);
        });
    });

    it('reads the title and provider details in a single query', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await store.createThread({
                ...testThread,
                cwd: '/repo',
                origin: ThreadOrigin.SideChat,
                hasCustomTitle: true,
            });
            await startPerfTrace(async ({spans}) => {
                const details = await store.findTitleDetails(testThread.id);
                assert.deepEquals(
                    selectFrom(details, {
                        title: true,
                        origin: true,
                        hasCustomTitle: true,
                        provider: true,
                        model: true,
                    }),
                    {
                        title: testThread.title,
                        origin: ThreadOrigin.SideChat,
                        hasCustomTitle: true,
                        provider: testThread.provider,
                        model: testThread.model,
                    },
                );
                assert.deepEquals(
                    spans
                        .filter(({name}) => name.startsWith('sqlite SELECT'))
                        .map(({name}) => name),
                    [
                        'sqlite SELECT Thread',
                    ],
                );
            });
        });
    });

    it('leaves the saved title alone when generation finishes after archive', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await store.createThread(testThread);
            await store.archiveThread(testThread.id);
            await assert.throws(
                store.setGeneratedTitle({
                    threadId: testThread.id,
                    title: 'Late title',
                    isFinal: true,
                }),
            );
            assert.strictEquals(
                (await store.findArchivedThread(testThread.id)).title,
                testThread.title,
            );
        });
    });

    it('finds the newest active plugin threads by checkout or origin in request order', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const review = {
                ...testThread,
                cwd: '/repo/review',
                origin: ThreadOrigin.Review,
                status: ThreadStatus.Idle,
                createdAt: '1970-01-01T00:00:00.000Z',
                updatedAt: '1970-01-01T00:00:00.003Z',
            };
            const newest = {
                ...review,
                id: 'newest',
                status: ThreadStatus.Running,
                createdAt: '1970-01-01T00:00:00.001Z',
                updatedAt: '1970-01-01T00:00:00.001Z',
            };
            const other = {
                ...review,
                id: 'other',
                cwd: "/repo/another reviewer's checkout",
            };
            const watch = {
                ...newest,
                id: 'watch-thread',
                origin: ThreadOrigin.Watch,
            };
            const watchPreview = selectFrom(watch, {
                id: true,
                status: true,
                origin: true,
            });
            await prismaClient.thread.createMany({
                data: [
                    review,
                    newest,
                    other,
                    watch,
                    {
                        ...newest,
                        id: 'archived',
                        createdAt: '1970-01-01T00:00:00.002Z',
                        deactivatedAt: '1970-01-01T00:00:00.003Z',
                    },
                    {
                        ...newest,
                        id: 'user-thread',
                        origin: ThreadOrigin.User,
                        createdAt: '1970-01-01T00:00:00.002Z',
                    },
                ],
            });
            await store.addRequest({
                threadId: other.id,
                kind: ApprovalKind.Question,
                title: 'Question',
                detail: '',
                reason: '',
                questions: [],
            });
            const expected = [
                newest,
                undefined,
                {
                    ...other,
                    status: ThreadStatus.NeedsApproval,
                },
                newest,
            ].map((thread) => {
                return (
                    thread &&
                    selectFrom(thread, {
                        id: true,
                        status: true,
                        origin: true,
                    })
                );
            });
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    {
                        batch: await store.findNewestThreads({
                            folders: [
                                newest.cwd,
                                '/repo/missing',
                                other.cwd,
                                newest.cwd,
                            ],
                            origin: ThreadOrigin.Review,
                        }),
                        single: await store.findNewestThreads({
                            folders: [
                                other.cwd,
                            ],
                            origin: ThreadOrigin.Review,
                        }),
                        empty: await store.findNewestThreads({
                            folders: [],
                            origin: ThreadOrigin.Review,
                        }),
                        byOrigin: await store.findNewestThreads({
                            cwd: newest.cwd,
                            origins: [
                                ThreadOrigin.Watch,
                                ThreadOrigin.Review,
                                ThreadOrigin.Bot,
                                ThreadOrigin.Watch,
                            ],
                        }),
                        emptyByOrigin: await store.findNewestThreads({
                            cwd: newest.cwd,
                            origins: [],
                        }),
                        queries: spans.length,
                    },
                    {
                        batch: expected,
                        single: [
                            expected[2],
                        ],
                        empty: [],
                        byOrigin: [
                            watchPreview,
                            expected[0],
                            undefined,
                            watchPreview,
                        ],
                        emptyByOrigin: [],
                        queries: 3,
                    },
                );
            });
        });
    });

    it('reads the most recent distinct sidebar folders visible to the account', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const ownerUserId = 'fixture-member' satisfies string as PublicUser['id'];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return {
                        id: ownerUserId,
                        role: UserRole.Restricted,
                        access: {
                            folders: [testThread.repoPath],
                        },
                    };
                },
                emit() {},
            });
            const folders = [
                {
                    id: 'older',
                    cwd: '/repo/older',
                    updatedAt: '1970-01-01T00:00:00.001Z',
                },
                {
                    id: 'second',
                    cwd: '/repo/second',
                    origin: ThreadOrigin.SelfImprove,
                    updatedAt: '1970-01-01T00:00:00.002Z',
                },
                {
                    id: 'earlier-worktree-thread',
                    cwd: '/repo/worktree',
                    updatedAt: '1970-01-01T00:00:00.003Z',
                },
                {
                    id: 'latest-worktree-thread',
                    cwd: '/repo/worktree',
                    updatedAt: '1970-01-01T00:00:00.004Z',
                },
                {
                    id: 'review',
                    cwd: '/repo/review',
                    origin: ThreadOrigin.Review,
                    updatedAt: '1970-01-01T00:00:00.005Z',
                },
                {
                    id: 'archived',
                    cwd: '/repo/archived',
                    deactivatedAt: '1970-01-01T00:00:00.006Z',
                    updatedAt: '1970-01-01T00:00:00.006Z',
                },
                {
                    id: 'other-account',
                    cwd: '/repo/older',
                    updatedAt: '1970-01-01T00:00:00.007Z',
                    ownerUserId: 'fixture-other-account',
                },
            ];
            await prismaClient.thread.createMany({
                data: folders.map((folder) => {
                    return {
                        ...testThread,
                        status: ThreadStatus.Idle,
                        ownerUserId,
                        ...folder,
                    };
                }),
            });

            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    {
                        folders: await store.listRecentSidebarThreadFolders(2),
                        queries: spans.map(({name}) => name),
                    },
                    {
                        folders: [
                            '/repo/worktree',
                            '/repo/second',
                        ],
                        queries: [
                            'sqlite SELECT Thread',
                        ],
                    },
                );
            });
        });
    });

    it('checks candidate folders for sidebar threads, including another account’s archived threads', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return {
                        id: 'fixture-member' satisfies string as PublicUser['id'],
                        role: UserRole.Restricted,
                    };
                },
                emit() {},
            });
            const thread = {
                ...testThread,
                status: ThreadStatus.Idle,
                cwd: '/repo/worktree',
            };
            await prismaClient.thread.createMany({
                data: [
                    {
                        ...thread,
                        ownerUserId: 'other-member',
                        origin: ThreadOrigin.SelfImprove,
                        deactivatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        ...thread,
                        id: 'review',
                        cwd: '/repo/review',
                        origin: ThreadOrigin.Review,
                    },
                    {
                        ...thread,
                        id: 'other-folder',
                        cwd: '/repo/other',
                    },
                ],
            });
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    {
                        folders: [...(await store.findFoldersWithSidebarThreads([]))],
                        queries: spans.map(({name}) => name),
                    },
                    {
                        folders: [],
                        queries: [],
                    },
                );
            });
            assert.deepEquals(
                [
                    ...(await store.findFoldersWithSidebarThreads([
                        '/repo/worktree',
                        '/repo/review',
                        '/repo/new-worktree',
                    ])),
                ],
                [
                    '/repo/worktree',
                ],
            );
        });
    });

    it('uses only user messages for listed and opened thread statistics', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const empty = await store.createThread({
                ...testThread,
                id: 'empty-thread',
            });
            const latest = {
                threadId: thread.id,
                turnId: 'first-turn',
                kind: ThreadItemKind.UserMessage,
                status: ThreadItemStatus.Completed,
                title: '',
                text: 'Test message',
                order: 1,
                createdAt: '1970-01-01T00:00:02.000Z',
            };
            await prismaClient.threadItem.createMany({
                data: [
                    latest,
                    {
                        ...latest,
                        order: 2,
                        createdAt: '1970-01-01T00:00:01.000Z',
                    },
                    {
                        ...latest,
                        order: 3,
                        kind: ThreadItemKind.AssistantMessage,
                        createdAt: '1970-01-01T00:00:03.000Z',
                    },
                ],
            });
            const {threads} = await store.listActiveThreadGroups();
            const statsSelection = {
                id: true,
                userMessageCount: true,
                lastUserMessageAt: true,
            } as const;
            const expectedStats = [
                {
                    id: empty.id,
                    userMessageCount: 0,
                    lastUserMessageAt: empty.createdAt,
                },
                {
                    id: thread.id,
                    userMessageCount: 2,
                    lastUserMessageAt: Date.parse(latest.createdAt),
                },
            ];
            await startPerfTrace(async ({spans}) => {
                const opened = await Promise.all([
                    store.readThread(empty.id),
                    store.readThread(thread.id),
                ]);
                assert.deepEquals(
                    {
                        listed: threads
                            .map((thread) => selectFrom(thread, statsSelection))
                            .toSorted((first, second) => first.id.localeCompare(second.id)),
                        opened: opened.map(({thread}) => selectFrom(thread, statsSelection)),
                        itemQueries: spans.filter(({name}) => name === 'sqlite SELECT ThreadItem')
                            .length,
                    },
                    {
                        listed: expectedStats,
                        opened: expectedStats,
                        /** One timeline per thread, plus one batched statistics query for both. */
                        itemQueries: 3,
                    },
                );
            });

            await store.archiveThread(thread.id);
            await store.archiveThread(empty.id);
            const archived = await store.listArchivedThreads({
                searchQuery: '',
            });
            assert.deepEquals(
                archived.threads
                    .map(({thread}) => selectFrom(thread, statsSelection))
                    .toSorted((first, second) => first.id.localeCompare(second.id)),
                expectedStats,
            );
        });
    });

    it('reads ordered notification groups and pending questions without reading thread items', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const companionThread = {
                ...testThread,
                cwd: testThread.repoPath,
                status: ThreadStatus.Idle,
            };
            await prismaClient.thread.createMany({
                data: [
                    {
                        ...companionThread,
                        id: 'older-side-chat',
                        origin: ThreadOrigin.SideChat,
                        updatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        ...companionThread,
                        id: 'newer-side-chat',
                        origin: ThreadOrigin.SideChat,
                        updatedAt: '1970-01-01T00:00:00.002Z',
                    },
                    {
                        ...companionThread,
                        id: 'pane-chat',
                        origin: ThreadOrigin.PaneChat,
                        updatedAt: '1970-01-01T00:00:00.003Z',
                    },
                ],
            });
            await prismaClient.approvalRequest.create({
                data: {
                    threadId: thread.id,
                    kind: ApprovalKind.Question,
                    title: 'Question',
                    detail: '',
                    reason: '',
                },
                select: {
                    id: true,
                },
            });

            await startPerfTrace(async ({spans}) => {
                const threads = await store.listNotificationThreads();
                assert.deepEquals(
                    threads.map((thread) => {
                        return selectFrom(thread, {
                            id: true,
                            isAskingQuestion: true,
                        });
                    }),
                    [
                        {
                            id: thread.id,
                            isAskingQuestion: true,
                        },
                        {
                            id: 'newer-side-chat',
                            isAskingQuestion: false,
                        },
                        {
                            id: 'older-side-chat',
                            isAskingQuestion: false,
                        },
                        {
                            id: 'pane-chat',
                            isAskingQuestion: false,
                        },
                    ],
                );
                assert.deepEquals(
                    spans
                        .filter(({name}) => name.startsWith('sqlite SELECT'))
                        .map(({name}) => name),
                    [
                        'sqlite SELECT Thread',
                        'sqlite SELECT ApprovalRequest',
                    ],
                );
            });
        });
    });

    it('reads an opened thread’s requests once and skips them for a status check', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const question = await store.addRequest({
                threadId: thread.id,
                kind: ApprovalKind.Question,
                title: 'Question',
                detail: '',
                reason: '',
                questions: [
                    {
                        header: 'File name',
                        question: 'What should I name the new file?',
                        isMultiSelect: false,
                        options: [],
                    },
                ],
            });

            await startPerfTrace(async ({spans}) => {
                const {thread: openedThread, requests} = await store.readThread(thread.id);
                const openReads = spans.length;
                const status = await store.readThreadStatus(thread.id);
                assert.deepEquals(
                    {
                        isAskingQuestion: openedThread.isAskingQuestion,
                        requests,
                        status,
                        statusQueries: spans.slice(openReads).map(({name}) => name),
                        reads: spans.filter(({name}) => name === 'sqlite SELECT ApprovalRequest')
                            .length,
                    },
                    {
                        isAskingQuestion: true,
                        requests: [
                            question,
                        ],
                        status: thread.status,
                        statusQueries: [
                            'sqlite SELECT Thread',
                        ],
                        reads: 1,
                    },
                );
            });
        });
    });

    it('publishes an archived thread’s remaining questions and status from one approval read', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: {
                name: string;
                value: unknown;
            }[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(name, value) {
                    events.push({
                        name,
                        value,
                    });
                },
            });
            const thread = await store.createThread(testThread);
            const request = {
                threadId: thread.id,
                detail: '',
                reason: '',
                questions: [],
            };
            const permission = await store.addRequest({
                ...request,
                kind: ApprovalKind.Permission,
                title: 'Permission',
            });
            const question = await store.addRequest({
                ...request,
                kind: ApprovalKind.Question,
                title: 'Question',
            });
            await store.archiveThread(thread.id);
            const {thread: archived} = await store.readThread(thread.id);
            events.length = 0;

            await startPerfTrace(async ({spans}) => {
                const remaining = await store.resolveRequest({
                    requestId: permission.id,
                    decision: ApprovalDecision.Decline,
                });
                assert.deepEquals(
                    {
                        remaining,
                        events,
                        reads: spans.filter(({name}) => name === 'sqlite SELECT ApprovalRequest')
                            .length,
                    },
                    {
                        remaining: [
                            question,
                        ],
                        events: [
                            {
                                name: 'requestsChanged',
                                value: {
                                    threadId: thread.id,
                                    requests: [
                                        question,
                                    ],
                                },
                            },
                            {
                                name: 'threadChanged',
                                value: {
                                    ...archived,
                                    isAskingQuestion: true,
                                },
                            },
                        ],
                        reads: 1,
                    },
                );
            });
        });
    });

    it('keeps overlapping messages in order for the conversation handoff', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const item = {
                threadId: thread.id,
                turnId: 'first-turn',
                kind: ThreadItemKind.UserMessage,
                status: ThreadItemStatus.Completed,
                title: '',
            };
            const [
                first,
                second,
            ] = await Promise.all([
                store.putItem({
                    ...item,
                    text: 'First message',
                }),
                store.putItem({
                    ...item,
                    text: 'Follow-up message',
                }),
            ]);

            assert.deepEquals(
                {
                    orders: [
                        first.order,
                        second.order,
                    ],
                    earlierMessages: (
                        await store.readConversationMessages({
                            threadId: thread.id,
                            kinds: [ThreadItemKind.UserMessage],
                            beforeOrder: second.order,
                        })
                    ).map(({text}) => text),
                },
                {
                    orders: [
                        0,
                        1,
                    ],
                    earlierMessages: ['First message'],
                },
            );
        });
    });

    it('updates a provider item in place without a separate lookup', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const item = {
                threadId: thread.id,
                turnId: 'first-turn',
                kind: ThreadItemKind.Reasoning,
                providerItemId: 'trace-item',
                title: '',
            };
            const first = await store.putItem({
                ...item,
                status: ThreadItemStatus.InProgress,
                text: 'Draft',
            });
            store.appendDelta({
                threadId: thread.id,
                providerItemId: item.providerItemId,
                delta: ' output',
            });
            const readOptions = {
                threadId: thread.id,
                kinds: [item.kind],
            };
            const streamed = await store.readConversationMessages(readOptions);

            await startPerfTrace(async ({spans}) => {
                const completed = await store.putItem({
                    ...item,
                    turnId: 'second-turn',
                    status: ThreadItemStatus.Completed,
                    text: 'Final',
                });
                assert.deepEquals(completed, {
                    ...first,
                    status: ThreadItemStatus.Completed,
                    text: 'Final',
                    updatedAt: completed.updatedAt,
                });
                assert.deepEquals(
                    spans.filter(({name}) => name.endsWith(' ThreadItem')).map(({name}) => name),
                    [
                        'sqlite UPDATE ThreadItem',
                    ],
                );
            });
            store.appendDelta({
                threadId: thread.id,
                providerItemId: item.providerItemId,
                delta: ' ignored',
            });
            assert.deepEquals(
                {
                    streamed,
                    completed: await store.readConversationMessages(readOptions),
                },
                {
                    streamed: [
                        {
                            kind: item.kind,
                            text: 'Draft output',
                        },
                    ],
                    completed: [
                        {
                            kind: item.kind,
                            text: 'Final',
                        },
                    ],
                },
            );
        });
    });

    it('batches interrupted items with saved text alongside streamed output', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: unknown[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(event, data) {
                    if (event === 'itemsChanged') {
                        events.push(data);
                    }
                },
            });
            const thread = await store.createThread(testThread);
            const itemFields = {
                threadId: thread.id,
                turnId: 'interrupted-turn',
                kind: ThreadItemKind.ToolCall,
                status: ThreadItemStatus.InProgress,
                title: '',
            };
            const streamedId = 'interrupted-item-1';
            const providerItemId = 'live-tool';
            const items = createArray(513, (order) => {
                const id = `interrupted-item-${order}`;
                return {
                    ...itemFields,
                    id,
                    order,
                    text: `Saved output ${order}`,
                    providerItemId: id === streamedId ? providerItemId : null,
                };
            });
            await prismaClient.threadItem.createMany({
                data: items,
            });
            await store.putItem({
                ...itemFields,
                providerItemId,
                text: 'Saved output 1',
            });
            const delta = '\nMore output';
            store.appendDelta({
                threadId: thread.id,
                providerItemId,
                delta,
            });
            events.length = 0;
            const unfinished = await prismaClient.threadItem.findMany({
                where: {
                    threadId: thread.id,
                    status: ThreadItemStatus.InProgress,
                },
                select: {
                    id: true,
                },
            });
            const updates = await startPerfTrace(async ({spans}) => {
                await store.failUnfinishedItems(thread.id);
                return spans.filter(({name}) => name === 'sqlite UPDATE ThreadItem');
            });
            const failed = (
                await store.readThreadItems({
                    threadId: thread.id,
                })
            ).items;
            const failedById = new Map(
                failed.map((item) => {
                    return [
                        item.id,
                        item,
                    ] as const;
                }),
            );
            assert.deepEquals(
                failed.map((item) => {
                    return selectFrom(item, {
                        id: true,
                        text: true,
                        status: true,
                    });
                }),
                items.map(({id, text}) => {
                    return {
                        id,
                        text: id === streamedId ? text + delta : text,
                        status: ThreadItemStatus.Failed,
                    };
                }),
            );
            assert.deepEquals(events, [
                {
                    threadId: thread.id,
                    items: unfinished.map(({id}) => failedById.get(id)),
                },
            ]);
            assert.isLengthExactly(updates, 3);
        });
    });

    it('reads a page of the latest items back to the start of a turn', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const turns = [
                [
                    ThreadItemKind.UserMessage,
                    ThreadItemKind.Reasoning,
                    ThreadItemKind.AssistantMessage,
                ],
                [
                    ThreadItemKind.UserMessage,
                    ThreadItemKind.Command,
                    ThreadItemKind.AssistantMessage,
                ],
                [
                    ThreadItemKind.UserMessage,
                    ThreadItemKind.AssistantMessage,
                ],
            ];
            await awaitedForEach(turns, async (kinds, turnIndex) => {
                await awaitedForEach(kinds, async (kind) => {
                    await store.putItem({
                        threadId: thread.id,
                        turnId: `turn-${turnIndex}`,
                        kind,
                        status: ThreadItemStatus.Completed,
                        title: '',
                        text: '',
                    });
                });
            });

            async function readPage(page: Parameters<typeof store.readThread>[1]) {
                const read = await store.readThread(thread.id, page);
                return {
                    orders: read.items.map(({order}) => order),
                    hasEarlierItems: read.hasEarlierItems,
                    userMessageCount: read.thread.userMessageCount,
                };
            }

            assert.deepEquals(
                {
                    latest: await readPage({
                        itemLimit: 2,
                    }),
                    backToTurnStart: await startPerfTrace(async ({spans}) => {
                        const page = await readPage({
                            itemLimit: 3,
                        });
                        assert.isLengthExactly(
                            spans.filter(({name}) => name === 'sqlite SELECT ThreadItem'),
                            3,
                        );
                        return page;
                    }),
                    earlier: await readPage({
                        itemLimit: 3,
                        beforeOrder: 3,
                    }),
                    all: await readPage({}),
                },
                {
                    latest: {
                        orders: [
                            6,
                            7,
                        ],
                        hasEarlierItems: true,
                        userMessageCount: 3,
                    },
                    backToTurnStart: {
                        orders: [
                            3,
                            4,
                            5,
                            6,
                            7,
                        ],
                        hasEarlierItems: true,
                        userMessageCount: 3,
                    },
                    earlier: {
                        orders: [
                            0,
                            1,
                            2,
                        ],
                        hasEarlierItems: false,
                        userMessageCount: 3,
                    },
                    all: {
                        orders: [
                            0,
                            1,
                            2,
                            3,
                            4,
                            5,
                            6,
                            7,
                        ],
                        hasEarlierItems: false,
                        userMessageCount: 3,
                    },
                },
            );

            const olderPage = {
                itemLimit: 2,
                beforeOrder: 6,
            };
            const expectedPage = selectFrom(await store.readThread(thread.id, olderPage), {
                items: true,
                hasEarlierItems: true,
            });
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    await store.readThreadItems({
                        ...olderPage,
                        threadId: thread.id,
                    }),
                    expectedPage,
                );
                assert.deepEquals(
                    spans
                        .filter(({name}) => name.startsWith('sqlite SELECT'))
                        .map(({name}) => name)
                        .toSorted(),
                    [
                        'sqlite SELECT Thread',
                        'sqlite SELECT ThreadItem',
                        'sqlite SELECT ThreadItem',
                    ],
                );
            });
        });
    });

    it('copies a timeline into a fork whose own provider items stay separate', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const source = await store.createThread(testThread);
            const fork = await store.createThread({
                ...testThread,
                id: 'thread-fork',
            });
            const reply = {
                turnId: 'first-turn',
                kind: ThreadItemKind.AssistantMessage,
                status: ThreadItemStatus.Completed,
                title: '',
                providerItemId: 'item-1',
            };
            await store.putItem({
                ...reply,
                threadId: source.id,
                text: 'Original reply',
            });
            await store.copyItems({
                fromThreadId: source.id,
                toThreadId: fork.id,
            });
            await store.putItem({
                ...reply,
                threadId: fork.id,
                turnId: 'fork-turn',
                text: 'Fork reply',
            });

            async function readTimeline(threadId: string) {
                return (await store.readThread(threadId)).items.map((item) => {
                    return selectFrom(item, {
                        turnId: true,
                        text: true,
                        order: true,
                    });
                });
            }

            assert.deepEquals(
                {
                    source: await readTimeline(source.id),
                    fork: await readTimeline(fork.id),
                },
                {
                    source: [
                        {
                            turnId: 'first-turn',
                            text: 'Original reply',
                            order: 0,
                        },
                    ],
                    fork: [
                        {
                            turnId: 'first-turn',
                            text: 'Original reply',
                            order: 0,
                        },
                        {
                            turnId: 'fork-turn',
                            text: 'Fork reply',
                            order: 1,
                        },
                    ],
                },
            );
        });
    });

    it('reads only the shell commands run since the last message', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            const message = {
                threadId: thread.id,
                turnId: '',
                kind: ThreadItemKind.UserMessage,
                status: ThreadItemStatus.Completed,
                title: '',
                text: 'Message',
            };
            const shellCommand = {
                ...message,
                kind: ThreadItemKind.ShellCommand,
                text: 'output',
            };
            await store.putItem({
                ...shellCommand,
                title: 'ls',
            });
            const firstMessage = await store.putItem(message);
            const runningCommand = {
                ...shellCommand,
                title: 'git status',
                status: ThreadItemStatus.InProgress,
                providerItemId: 'shell-fixture',
            };
            await store.putItem(runningCommand);
            store.appendDelta({
                threadId: thread.id,
                providerItemId: runningCommand.providerItemId,
                delta: ' continued',
            });
            await store.putItem({
                ...shellCommand,
                title: 'npm test',
                status: ThreadItemStatus.Failed,
            });
            const nextMessage = await store.putItem(message);

            await startPerfTrace(async ({spans}) => {
                const commands = await Promise.all(
                    [
                        firstMessage.order,
                        nextMessage.order,
                        nextMessage.order + 1,
                    ].map((beforeOrder) => {
                        return store.readUnsentShellCommands({
                            threadId: thread.id,
                            beforeOrder,
                        });
                    }),
                );
                assert.deepEquals(
                    {
                        commands,
                        reads: spans.filter(({name}) => name === 'sqlite SELECT ThreadItem').length,
                    },
                    {
                        commands: [
                            [
                                {
                                    title: 'ls',
                                    text: 'output',
                                    status: ThreadItemStatus.Completed,
                                },
                            ],
                            [
                                {
                                    title: 'git status',
                                    text: 'output continued',
                                    status: ThreadItemStatus.InProgress,
                                },
                                {
                                    title: 'npm test',
                                    text: 'output',
                                    status: ThreadItemStatus.Failed,
                                },
                            ],
                            [],
                        ],
                        reads: 3,
                    },
                );
            });
        });
    });

    it('removes the newest message only when it was sent after the cutoff', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: (keyof typeof buildApi.events)[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(event) {
                    events.push(event);
                },
            });
            const thread = await store.createThread(testThread);
            const message = {
                threadId: thread.id,
                turnId: '',
                kind: ThreadItemKind.UserMessage,
                status: ThreadItemStatus.Completed,
                title: '',
            };
            await store.putItem({
                ...message,
                text: 'First',
            });
            const second = await store.putItem({
                ...message,
                text: 'Second',
            });
            await store.putItem({
                ...message,
                kind: ThreadItemKind.AssistantMessage,
                text: 'Reply',
            });
            events.length = 0;

            const removed = await store.removeRecentUserMessage({
                threadId: thread.id,
                sentAfterMs: 0,
            });
            const tooOld = await store.removeRecentUserMessage({
                threadId: thread.id,
                sentAfterMs: Date.now() + 60_000,
            });

            assert.deepEquals(
                {
                    removed,
                    tooOld,
                    events,
                    remaining: (await store.readThread(thread.id)).items.map((item) => item.text),
                },
                {
                    removed: {
                        text: 'Second',
                        order: second.order,
                    },
                    tooOld: undefined,
                    events: [
                        'itemsRemoved',
                        'threadChanged',
                    ],
                    remaining: [
                        'First',
                        'Reply',
                    ],
                },
            );
        });
    });

    it('marks a reply read once when two viewers open it together', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: (keyof typeof buildApi.events)[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(event) {
                    events.push(event);
                },
            });
            const thread = await store.createThread(testThread);
            await prismaClient.thread.updateMany({
                where: {
                    id: thread.id,
                },
                data: {
                    hasUnreadReply: true,
                    updatedAt: '1970-01-01T00:00:00.000Z',
                },
            });
            events.length = 0;
            await Promise.all([
                store.markThreadRead(thread.id),
                store.markThreadRead(thread.id),
            ]);

            assert.deepEquals(
                selectFrom(await store.findThread(thread.id), {
                    hasUnreadReply: true,
                    updatedAt: true,
                }),
                {
                    hasUnreadReply: false,
                    updatedAt: 0,
                },
            );
            assert.deepEquals(events, [
                'threadChanged',
            ]);
        });
    });

    it('saves a late reply without changing the archived thread', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: (keyof typeof buildApi.events)[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(event) {
                    events.push(event);
                },
            });
            const thread = await store.createThread(testThread);
            const draft = {
                threadId: thread.id,
                turnId: 'first-turn',
                providerItemId: 'reply-fixture',
                kind: ThreadItemKind.AssistantMessage,
                status: ThreadItemStatus.InProgress,
                title: '',
                text: 'Draft',
            };
            const first = await store.putItem(draft);
            await store.archiveThread(thread.id);
            events.length = 0;

            const completed = await store.putItem({
                ...draft,
                status: ThreadItemStatus.Completed,
                text: 'Final',
            });
            assert.deepEquals(
                {
                    completed: selectFrom(completed, {
                        id: true,
                        text: true,
                    }),
                    archived: selectFrom(await store.findArchivedThread(thread.id), {
                        hasUnreadReply: true,
                        updatedAt: true,
                    }),
                    events,
                },
                {
                    completed: {
                        id: first.id,
                        text: 'Final',
                    },
                    archived: {
                        hasUnreadReply: false,
                        updatedAt: thread.updatedAt,
                    },
                    events: ['itemsChanged'],
                },
            );
        });
    });

    it('archives in one write and preserves activity time', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: (keyof typeof buildApi.events)[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(event) {
                    events.push(event);
                },
            });
            const thread = await store.createThread(testThread);
            await prismaClient.thread.updateMany({
                where: {
                    id: thread.id,
                },
                data: {
                    updatedAt: '1970-01-01T00:00:00.000Z',
                },
            });
            events.length = 0;

            const trace = await startPerfTrace(async () => {
                await store.archiveThread(thread.id);
                return takePerfTrace();
            });

            assert.deepEquals(
                {
                    activityTime: (await store.findArchivedThread(thread.id)).updatedAt,
                    events,
                    queries: trace?.spans.map(({name}) => name),
                },
                {
                    activityTime: 0,
                    events: [
                        'threadArchived',
                    ],
                    queries: [
                        'sqlite UPDATE Thread',
                    ],
                },
            );
        });
    });

    it('clears saved background work for threads whose provider processes stopped', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const idleThread = {
                ...testThread,
                cwd: '/repo',
                status: ThreadStatus.Idle,
                backgroundTaskCount: 2,
                updatedAt: '1970-01-01T00:00:00.000Z',
            };
            const liveThreadId = 'live-thread';
            await prismaClient.thread.createMany({
                data: [
                    idleThread,
                    {
                        ...idleThread,
                        id: liveThreadId,
                    },
                ],
            });
            const query = {
                orderBy: {
                    id: 'asc',
                },
                select: {
                    id: true,
                    backgroundTaskCount: true,
                    updatedAt: true,
                },
            } as const;
            const original = await prismaClient.thread.findMany(query);

            await store.settleInterruptedWork({
                liveThreadIds: undefined,
            });
            const unavailable = await prismaClient.thread.findMany(query);
            await store.settleInterruptedWork({
                liveThreadIds: [liveThreadId],
            });
            const oneLive = await prismaClient.thread.findMany(query);
            await store.settleInterruptedWork({
                liveThreadIds: [],
            });
            assert.deepEquals(
                {
                    unavailable,
                    oneLive,
                    noneLive: await prismaClient.thread.findMany(query),
                },
                {
                    unavailable: original,
                    oneLive: original.map((thread) => {
                        return {
                            ...thread,
                            backgroundTaskCount: thread.id === liveThreadId ? 2 : 0,
                        };
                    }),
                    noneLive: original.map((thread) => {
                        return {
                            ...thread,
                            backgroundTaskCount: 0,
                        };
                    }),
                },
            );
        });
    });

    it('recovers only the latest turn messages for each busy thread in order', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const turns = [
                {
                    threadId: testThread.id,
                    turnId: 'first-turn',
                    earlierTurnId: 'second-turn',
                },
                {
                    threadId: 'thread-2',
                    turnId: 'second-turn',
                    earlierTurnId: 'first-turn',
                },
            ];
            await prismaClient.thread.createMany({
                data: turns.map(({threadId}) => {
                    return {
                        ...testThread,
                        id: threadId,
                        cwd: '/repo',
                        status: ThreadStatus.Running,
                    };
                }),
            });
            await prismaClient.threadItem.createMany({
                data: turns.flatMap(({threadId, turnId, earlierTurnId}) => {
                    const item = {
                        threadId,
                        turnId,
                        kind: ThreadItemKind.UserMessage,
                        status: ThreadItemStatus.Completed,
                        title: '',
                    };
                    return [
                        {
                            ...item,
                            order: 2,
                            text: `Second message in ${threadId}`,
                        },
                        {
                            ...item,
                            order: 1,
                            text: `First message in ${threadId}`,
                        },
                        {
                            ...item,
                            order: 0,
                            turnId: earlierTurnId,
                            text: 'Earlier turn',
                        },
                        {
                            ...item,
                            order: 3,
                            kind: ThreadItemKind.AssistantMessage,
                            text: 'Assistant reply',
                        },
                    ];
                }),
            });

            await startPerfTrace(async ({spans}) => {
                const recovered = await store.settleInterruptedWork({
                    liveThreadIds: turns.map(({threadId}) => threadId),
                });
                assert.deepEquals(
                    {
                        queries: spans.filter(({name}) => name.startsWith('sqlite SELECT')).length,
                        recovered: recovered.toSorted((first, second) => {
                            return first.threadId.localeCompare(second.threadId);
                        }),
                    },
                    {
                        queries: 2,
                        recovered: turns.map(({threadId, turnId}) => {
                            return {
                                threadId,
                                turnId,
                                isLive: true,
                                turnMessages: [
                                    `First message in ${threadId}`,
                                    `Second message in ${threadId}`,
                                ],
                            };
                        }),
                    },
                );
            });
        });
    });

    it('keeps provider approvals pending until a process list is available', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            await store.updateThread(thread.id, {
                status: ThreadStatus.NeedsApproval,
            });
            const request = {
                threadId: thread.id,
                kind: ApprovalKind.Permission,
                title: 'Permission',
                detail: '',
                reason: '',
                questions: [],
            };
            await store.addRequest(request);
            const {id: providerApprovalId} = await store.addRequest({
                ...request,
                providerRequestId: 'provider-approval',
            });
            await store.putItem({
                threadId: thread.id,
                turnId: 'first-turn',
                kind: ThreadItemKind.AssistantMessage,
                status: ThreadItemStatus.InProgress,
                title: '',
                text: 'Partial reply',
            });

            const deferred = await store.settleInterruptedWork({
                liveThreadIds: undefined,
            });
            const waiting = await store.readThread(thread.id);
            const recovered = await store.settleInterruptedWork({
                liveThreadIds: [],
            });
            const settled = await store.readThread(thread.id);

            assert.deepEquals(
                {
                    deferred,
                    waitingStatus: waiting.thread.status,
                    waitingItems: waiting.items.map(({status}) => status),
                    pending: waiting.requests.map(({id}) => id),
                    recovered: recovered.map(({isLive}) => isLive),
                    settledStatus: settled.thread.status,
                    settledItems: settled.items.map(({status}) => status),
                    settledRequests: settled.requests,
                },
                {
                    deferred: [],
                    waitingStatus: ThreadStatus.NeedsApproval,
                    waitingItems: [ThreadItemStatus.InProgress],
                    pending: [providerApprovalId],
                    recovered: [false],
                    settledStatus: ThreadStatus.Idle,
                    settledItems: [
                        ThreadItemStatus.Failed,
                        ThreadItemStatus.Completed,
                    ],
                    settledRequests: [],
                },
            );
        });
    });

    it('writes priority and unread flags before reading the thread', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const thread = await store.createThread(testThread);
            await prismaClient.thread.updateMany({
                where: {
                    id: thread.id,
                },
                data: {
                    updatedAt: '1970-01-01T00:00:00.000Z',
                },
            });

            const trace = await startPerfTrace(async () => {
                await store.setThreadPriority(thread.id, true);
                await store.markThreadUnread(thread.id);
                return takePerfTrace();
            });

            assert.deepEquals(
                {
                    thread: selectFrom(await store.findThread(thread.id), {
                        isPriority: true,
                        hasUnreadReply: true,
                        updatedAt: true,
                    }),
                    queries: trace?.spans
                        .filter(({name}) => name.endsWith(' Thread'))
                        .map(({name}) => name),
                },
                {
                    thread: {
                        isPriority: true,
                        hasUnreadReply: true,
                        updatedAt: 0,
                    },
                    queries: [
                        'sqlite UPDATE Thread',
                        'sqlite SELECT Thread',
                        'sqlite UPDATE Thread',
                        'sqlite SELECT Thread',
                    ],
                },
            );
        });
    });

    it('shows an account only its own threads, and admins the unowned ones too', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const viewer: {
                user:
                    | Readonly<SelectFrom<PublicUser, {id: true; role: true; access: true}>>
                    | undefined;
            } = {
                user: undefined,
            };
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return viewer.user;
                },
                emit() {},
            });
            const member = {
                id: 'member-1' satisfies string as PublicUser['id'],
                access: {
                    folders: [testThread.repoPath],
                },
                role: UserRole.Restricted,
            };
            const admin = {
                id: 'admin-1' satisfies string as PublicUser['id'],
                role: UserRole.Admin,
            };
            await store.createThread({
                ...testThread,
                id: 'unowned',
            });
            await store.createThread({
                ...testThread,
                id: 'member-thread',
                ownerUserId: member.id,
            });
            await store.createThread({
                ...testThread,
                id: 'admin-thread',
                ownerUserId: admin.id,
            });
            await prismaClient.thread.create({
                data: {
                    ...testThread,
                    id: 'empty-owner',
                    cwd: testThread.repoPath,
                    status: ThreadStatus.Idle,
                    ownerUserId: '',
                },
            });

            async function listThreadIds(user: typeof viewer.user) {
                viewer.user = user;
                const activeIds = (await store.listActiveThreadGroups()).threads
                    .map(({id}) => id)
                    .toSorted();
                assert.deepEquals(
                    (await store.listNotificationThreads()).map(({id}) => id).toSorted(),
                    activeIds,
                );
                return activeIds;
            }

            const visibleThreadIds = {
                member: [
                    'member-thread',
                ],
                admin: [
                    'admin-thread',
                    'empty-owner',
                    'unowned',
                ],
                server: [
                    'admin-thread',
                    'empty-owner',
                    'member-thread',
                    'unowned',
                ],
            };
            assert.deepEquals(
                {
                    member: await listThreadIds(member),
                    admin: await listThreadIds(admin),
                    server: await listThreadIds(undefined),
                },
                visibleThreadIds,
            );
            assert.deepEquals(
                await listThreadIds({
                    ...member,
                    access: {
                        folders: [],
                    },
                }),
                [],
            );
            await assert.throws(store.assertThreadVisible('member-thread'));
            await assert.throws(store.readThread('member-thread'));
            assert.deepEquals(
                await listThreadIds({
                    ...member,
                    access: {
                        ...member.access,
                        activities: [],
                    },
                }),
                [],
            );
            await assert.throws(store.assertThreadVisible('member-thread'));
            viewer.user = member;
            await assert.throws(store.readThread('unowned'), {
                matchMessage: 'That thread belongs to another account.',
            });
            await assert.throws(
                store.readThreadItems({
                    threadId: 'unowned',
                }),
                {
                    matchMessage: 'That thread belongs to another account.',
                },
            );
            await assert.throws(store.assertThreadVisible('admin-thread'), {
                matchMessage: 'That thread belongs to another account.',
            });
            await store.assertThreadVisible('member-thread');
            viewer.user = undefined;
            await store.assertThreadVisible('admin-thread');

            await prismaClient.thread.updateMany({
                data: {
                    deactivatedAt: '1970-01-01T00:00:00.001Z',
                },
            });
            async function listArchivedThreadIds(user: typeof viewer.user) {
                viewer.user = user;
                const page = await store.listArchivedThreads({
                    folder: testThread.repoPath,
                    searchQuery: testThread.title,
                });
                return page.threads.map(({thread}) => thread.id).toSorted();
            }
            viewer.user = admin;
            assert.strictEquals((await store.readThread('empty-owner')).thread.id, 'empty-owner');
            assert.deepEquals(
                await store.readThreadItems({
                    threadId: 'empty-owner',
                }),
                {
                    items: [],
                    hasEarlierItems: false,
                },
            );
            assert.deepEquals(
                {
                    member: await listArchivedThreadIds(member),
                    admin: await listArchivedThreadIds(admin),
                    server: await listArchivedThreadIds(undefined),
                },
                visibleThreadIds,
            );
        });
    });

    it('gives the admin only ownerless threads, keeping their activity time', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await store.createThread({
                ...testThread,
                id: 'unowned',
            });
            await store.createThread({
                ...testThread,
                id: 'member-thread',
                ownerUserId: 'member-1',
            });
            await prismaClient.thread.updateMany({
                data: {
                    updatedAt: '1970-01-01T00:00:00.000Z',
                },
            });

            await store.adoptOwnerlessThreads('admin-1');
            /** Running again, as each start does, must not hand the threads to a later admin. */
            await store.adoptOwnerlessThreads('admin-2');

            assert.deepEquals(
                {
                    owners: (await store.listThreadOwners()).sort((first, second) => {
                        return first.id.localeCompare(second.id);
                    }),
                    activityTime: (await store.findThread('unowned')).updatedAt,
                },
                {
                    owners: [
                        {
                            id: 'member-thread',
                            repoPath: testThread.repoPath,
                            origin: ThreadOrigin.User,
                            ownerUserId: 'member-1',
                        },
                        {
                            id: 'unowned',
                            repoPath: testThread.repoPath,
                            origin: ThreadOrigin.User,
                            ownerUserId: 'admin-1',
                        },
                    ],
                    activityTime: 0,
                },
            );
        });
    });
    it('pages archived threads newest first and searches titles and keywords', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await prismaClient.thread.createMany({
                data: createArray(51, (index) => {
                    return {
                        ...testThread,
                        id: `archived-${index}`,
                        cwd: testThread.repoPath,
                        status: ThreadStatus.Idle,
                        title: index === 3 ? 'Fix login redirect' : `Thread ${index}`,
                        deactivatedAt: `1970-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
                    };
                }),
            });
            const storedKeywords = await store.setThreadKeywords({
                threadId: 'archived-7',
                keywords: [
                    ' OAuth   callback ',
                    'oauth callback',
                    'sessions',
                    '',
                ],
            });

            const firstPage = await store.listArchivedThreads({
                searchQuery: '',
            });
            const secondPage = await store.listArchivedThreads({
                searchQuery: '',
                afterThreadId: firstPage.threads.at(-1)?.thread.id,
            });
            const searched = await store.listArchivedThreads({
                searchQuery: 'LOGIN',
            });
            const keywordSearched = await store.listArchivedThreads({
                searchQuery: 'oauth call',
            });

            assert.deepEquals(
                {
                    storedKeywords,
                    firstPage: {
                        count: firstPage.threads.length,
                        firstId: firstPage.threads[0]?.thread.id,
                        hasMore: firstPage.hasMore,
                        matchedKeywords: firstPage.threads.flatMap(
                            ({matchedKeywords}) => matchedKeywords,
                        ),
                    },
                    secondPage: secondPage.threads.map(({thread}) => thread.id),
                    searched: searched.threads.map(({thread, matchedKeywords}) => {
                        return {
                            id: thread.id,
                            matchedKeywords,
                        };
                    }),
                    keywordSearched: keywordSearched.threads.map(({thread, matchedKeywords}) => {
                        return {
                            id: thread.id,
                            matchedKeywords,
                        };
                    }),
                },
                {
                    storedKeywords: [
                        'OAuth callback',
                        'sessions',
                    ],
                    firstPage: {
                        count: 50,
                        firstId: 'archived-50',
                        hasMore: true,
                        matchedKeywords: [],
                    },
                    secondPage: [
                        'archived-0',
                    ],
                    searched: [
                        {
                            id: 'archived-3',
                            matchedKeywords: [],
                        },
                    ],
                    keywordSearched: [
                        {
                            id: 'archived-7',
                            matchedKeywords: [
                                'OAuth callback',
                            ],
                        },
                    ],
                },
            );
        });
    });
    it('removes the variables an older version saved in a plugin launch without moving the thread', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const updatedAt = '1970-01-01T00:00:00.001Z';
            await prismaClient.thread.createMany({
                data: [
                    {
                        ...testThread,
                        cwd: testThread.repoPath,
                        status: ThreadStatus.Idle,
                        updatedAt,
                        deactivatedAt: '1970-01-01T00:00:00.002Z',
                        pluginLaunch: JSON.stringify({
                            pluginId: 'bots',
                            ownerId: 'bot-1',
                            isUnattended: true,
                            env: [
                                {
                                    name: 'GITHUB_TOKEN',
                                    value: 'secret',
                                },
                            ],
                            tools: {
                                allowedTools: [],
                                disallowedTools: [],
                                additionalDirectories: [],
                                mcpServers: {
                                    github: {
                                        command: 'node',
                                        args: [],
                                        env: {
                                            GITHUB_TOKEN: 'secret',
                                        },
                                    },
                                },
                            },
                        }),
                    },
                ],
            });

            await store.removePluginLaunchEnv();

            const threads = await prismaClient.thread.findMany({
                select: {
                    id: true,
                    pluginLaunch: true,
                    updatedAt: true,
                },
            });
            assert.deepEquals(
                threads.map((thread) => {
                    return {
                        ...thread,
                        pluginLaunch: thread.pluginLaunch && JSON.parse(thread.pluginLaunch),
                        updatedAt: thread.updatedAt.toISOString(),
                    };
                }),
                [
                    {
                        id: testThread.id,
                        pluginLaunch: {
                            pluginId: 'bots',
                            ownerId: 'bot-1',
                            isUnattended: true,
                            tools: {
                                allowedTools: [],
                                disallowedTools: [],
                                additionalDirectories: [],
                                mcpServers: {
                                    github: {
                                        command: 'node',
                                        args: [],
                                    },
                                },
                            },
                        },
                        updatedAt,
                    },
                ],
            );
        });
    });
});
