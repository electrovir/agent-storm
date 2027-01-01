import {UserRole, type PluginThread, type PublicUser} from '@agent-storm/common';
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
    type ChatThreadId,
    type SidebarThreadId,
} from '../build-api.js';
import {PrismaClient} from './generated/client.js';
import {serializePluginLaunch} from './plugin-launch.js';
import {createThreadStore} from './thread-store.js';

const testThread = {
    id: 'thread-1' satisfies string as ChatThreadId,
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
                onThreadOpened({repoPath}) {
                    opened.push(repoPath);
                },
                emit() {},
            });
            const sidebarThread = await store.createSidebarThread({
                id: 'sidebar-1' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                title: testThread.title,
                ownerUserId: owner.id,
            });
            await store.archiveSidebarThread(sidebarThread.id);
            await store.createSidebarThread({
                id: 'sidebar-2' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                cwd: '/worktree',
                title: 'Active thread',
                ownerUserId: owner.id,
            });
            await store.createSidebarThread({
                id: 'other-owner' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                title: 'Other owner',
                ownerUserId: 'other',
            });
            await store.createSidebarThread({
                id: 'other-repo' satisfies string as SidebarThreadId,
                repoPath: '/other',
                title: 'Other repo',
                ownerUserId: owner.id,
            });
            await store.createThread({
                ...testThread,
                id: 'sidebar-chat' satisfies string as ChatThreadId,
                sidebarThreadId: 'sidebar-2' satisfies string as SidebarThreadId,
                ownerUserId: owner.id,
            });
            await store.createThread({
                ...testThread,
                id: 'standalone-review' satisfies string as ChatThreadId,
                origin: ThreadOrigin.Review,
                ownerUserId: owner.id,
            });
            assert.deepEquals(await store.listActiveRepoThreads(testThread.repoPath), {
                sidebarThreads: [
                    {
                        id: 'sidebar-2' satisfies string as SidebarThreadId,
                    },
                ],
                standaloneThreads: [
                    {
                        id: 'standalone-review' satisfies string as ChatThreadId,
                    },
                ],
            });
            await store.unarchiveSidebarThread({
                sidebarThreadId: sidebarThread.id,
                cwd: undefined,
            });
            assert.deepEquals(opened, [
                testThread.repoPath,
                testThread.repoPath,
                testThread.repoPath,
                '/other',
                testThread.repoPath,
                testThread.repoPath,
                testThread.repoPath,
            ]);
        });
    });

    it('groups open thread audiences without combining repositories, owners, or origins', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await prismaClient.thread.createMany({
                data: [
                    {},
                    {
                        cwd: '/checkout',
                    },
                    {
                        ownerUserId: 'another-owner',
                    },
                    {
                        origin: ThreadOrigin.Watch,
                    },
                    {
                        ownerUserId: null,
                    },
                    {
                        repoPath: '/other',
                    },
                    {
                        repoPath: '/archived',
                        deactivatedAt: '1970-01-01T00:00:00.000Z',
                    },
                ].map((overrides, index) => {
                    return {
                        ...testThread,
                        cwd: testThread.repoPath,
                        origin: ThreadOrigin.User,
                        status: ThreadStatus.Idle,
                        ownerUserId: 'owner',
                        ...overrides,
                        id: `thread-${index}`,
                    };
                }),
            });

            assert.deepEquals(
                (await store.listActiveRepoAudiences())
                    .map(({repoPath, ownerUserId, threadOrigin}) => {
                        return [
                            repoPath,
                            ownerUserId,
                            threadOrigin,
                        ].join(':');
                    })
                    .toSorted(),
                [
                    `/other:owner:${ThreadOrigin.User}`,
                    `/repo::${ThreadOrigin.User}`,
                    `/repo:another-owner:${ThreadOrigin.User}`,
                    `/repo:owner:${ThreadOrigin.User}`,
                    `/repo:owner:${ThreadOrigin.Watch}`,
                ],
            );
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
                const details = await store.findTitleDetails(
                    testThread.id satisfies string as ChatThreadId,
                );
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
            await store.archiveThread(testThread.id satisfies string as ChatThreadId);
            await assert.throws(
                store.setGeneratedTitle({
                    threadId: testThread.id satisfies string as ChatThreadId,
                    title: 'Late title',
                    isFinal: true,
                }),
            );
            assert.strictEquals(
                (await store.findArchivedThread(testThread.id satisfies string as ChatThreadId))
                    .title,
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
                    {
                        ...newest,
                        id: 'updated-later',
                        updatedAt: '1970-01-01T00:00:00.002Z',
                    },
                    newest,
                    {
                        ...newest,
                        id: 'inserted-later',
                    },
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
                threadId: other.id satisfies string as ChatThreadId,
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
            const byFolder = {
                folders: [
                    newest.cwd,
                    '/repo/missing',
                    other.cwd,
                    newest.cwd,
                ],
                origin: ThreadOrigin.Review,
            };
            const byOrigin = {
                cwd: newest.cwd,
                origins: [
                    ThreadOrigin.Watch,
                    ThreadOrigin.Review,
                    ThreadOrigin.Bot,
                    ThreadOrigin.Watch,
                ],
            };
            const expectedByOrigin = [
                watchPreview,
                expected[0],
                undefined,
                watchPreview,
            ];
            function toReference(thread: PluginThread | undefined) {
                return (
                    thread &&
                    selectFrom(thread, {
                        id: true,
                        origin: true,
                    })
                );
            }
            await startPerfTrace(async ({spans}) => {
                assert.deepEquals(
                    {
                        batch: await store.findNewestThreads(byFolder),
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
                        byOrigin: await store.findNewestThreads(byOrigin),
                        emptyByOrigin: await store.findNewestThreads({
                            cwd: newest.cwd,
                            origins: [],
                        }),
                        referencesByFolder: await store.findNewestThreads(byFolder, {
                            referencesOnly: true,
                        }),
                        referencesByOrigin: await store.findNewestThreads(byOrigin, {
                            referencesOnly: true,
                        }),
                        queries: spans.length,
                    },
                    {
                        batch: expected,
                        single: [
                            expected[2],
                        ],
                        empty: [],
                        byOrigin: expectedByOrigin,
                        emptyByOrigin: [],
                        referencesByFolder: expected.map(toReference),
                        referencesByOrigin: expectedByOrigin.map(toReference),
                        queries: 5,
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
            await prismaClient.sidebarThread.createMany({
                data: folders
                    .filter(
                        (folder) => !('origin' in folder) || folder.origin !== ThreadOrigin.Review,
                    )
                    .map((folder) => {
                        return {
                            id: folder.id,
                            repoPath: testThread.repoPath,
                            cwd: folder.cwd,
                            title: testThread.title,
                            ownerUserId: 'ownerUserId' in folder ? folder.ownerUserId : ownerUserId,
                            updatedAt: folder.updatedAt,
                            ...('deactivatedAt' in folder
                                ? {
                                      deactivatedAt: folder.deactivatedAt,
                                  }
                                : {}),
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
                            'sqlite SELECT SidebarThread',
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
            await prismaClient.sidebarThread.createMany({
                data: [
                    {
                        id: testThread.id,
                        repoPath: testThread.repoPath,
                        cwd: '/repo/worktree',
                        title: testThread.title,
                        ownerUserId: 'other-member',
                        deactivatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        id: 'other-folder',
                        repoPath: testThread.repoPath,
                        cwd: '/repo/other',
                        title: testThread.title,
                    },
                ],
            });
            await prismaClient.thread.create({
                data: {
                    ...thread,
                    id: 'review',
                    cwd: '/repo/review',
                    origin: ThreadOrigin.Review,
                },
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
                id: 'empty-thread' satisfies string as ChatThreadId,
            });
            const question = {
                kind: ApprovalKind.Question,
                title: 'Question',
                detail: '',
                reason: '',
            };
            await prismaClient.approvalRequest.createMany({
                data: [
                    {
                        ...question,
                        threadId: empty.id,
                    },
                    {
                        ...question,
                        threadId: empty.id,
                        kind: ApprovalKind.Permission,
                        resolvedAt: '1970-01-01T00:00:03.000Z',
                    },
                    {
                        ...question,
                        threadId: thread.id,
                    },
                    {
                        ...question,
                        threadId: thread.id,
                        kind: ApprovalKind.Permission,
                    },
                ],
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
            await prismaClient.$executeRaw`
                UPDATE "ThreadItem"
                SET "createdAt" = REPLACE(REPLACE("createdAt", 'T', ' '), 'Z', '')
                WHERE "threadId" = ${thread.id} AND "kind" = ${ThreadItemKind.UserMessage}
            `;
            await prismaClient.thread.createMany({
                data: createArray(1024, (index) => {
                    return {
                        ...testThread,
                        id: `idle-${index}`,
                        cwd: testThread.repoPath,
                        status: ThreadStatus.Idle,
                    };
                }),
            });
            const threads = await startPerfTrace(async ({spans}) => {
                const result = await store.listActiveThreadGroups();
                assert.deepEquals(
                    spans
                        .map(({name}) => name)
                        .filter((name) => {
                            return (
                                name === 'sqlite SELECT Thread' ||
                                name === 'sqlite SELECT ThreadItem' ||
                                name === 'sqlite SELECT ApprovalRequest'
                            );
                        })
                        .toSorted(),
                    [
                        'sqlite SELECT Thread',
                        'sqlite SELECT ThreadItem',
                    ],
                );
                return result.paneThreads.filter(({id}) => id === thread.id || id === empty.id);
            });
            const statsSelection = {
                id: true,
                userMessageCount: true,
                lastUserMessageAt: true,
                isAskingQuestion: true,
            } as const;
            const expectedStats = [
                {
                    id: empty.id,
                    userMessageCount: 0,
                    lastUserMessageAt: empty.createdAt,
                    isAskingQuestion: true,
                },
                {
                    id: thread.id,
                    userMessageCount: 2,
                    lastUserMessageAt: Date.parse(latest.createdAt),
                    isAskingQuestion: false,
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
                        /** Each chat reads its timeline and its own indexed statistics. */
                        itemQueries: 4,
                    },
                );
            });

            await store.archiveThread(thread.id);
            await store.archiveThread(empty.id);
            const archived = await Promise.all([
                store.readThread(empty.id),
                store.readThread(thread.id),
            ]);
            assert.deepEquals(
                archived
                    .map(({thread}) => selectFrom(thread, statsSelection))
                    .toSorted((first, second) => first.id.localeCompare(second.id)),
                expectedStats,
            );
        });
    });

    it('reads notification threads latest first and pending questions without reading thread items', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const sidebar = await store.createSidebarThread({
                id: 'sidebar-notification' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                title: testThread.title,
            });
            const thread = await store.createThread({
                ...testThread,
                sidebarThreadId: sidebar.id,
            });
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
                        sidebarThreadId: sidebar.id,
                        origin: ThreadOrigin.User,
                        updatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        ...companionThread,
                        id: 'newer-side-chat',
                        sidebarThreadId: sidebar.id,
                        origin: ThreadOrigin.User,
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
                            id: 'pane-chat' satisfies string as ChatThreadId,
                            isAskingQuestion: false,
                        },
                        {
                            id: 'newer-side-chat' satisfies string as ChatThreadId,
                            isAskingQuestion: false,
                        },
                        {
                            id: 'older-side-chat' satisfies string as ChatThreadId,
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

    it('reads requests once for an opened thread and skips them for status and plugin reads', async () => {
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
                const pluginThread = await store.readPluginThread(thread.id);
                assert.deepEquals(
                    {
                        isAskingQuestion: openedThread.isAskingQuestion,
                        requests,
                        status,
                        pluginThread,
                        summaryQueries: spans.slice(openReads).map(({name}) => name),
                        reads: spans.filter(({name}) => name === 'sqlite SELECT ApprovalRequest')
                            .length,
                    },
                    {
                        isAskingQuestion: true,
                        requests: [
                            question,
                        ],
                        status: thread.status,
                        pluginThread: selectFrom(thread, {
                            id: true,
                            status: true,
                            origin: true,
                        }),
                        summaryQueries: [
                            'sqlite SELECT Thread',
                            'sqlite SELECT Thread',
                        ],
                        reads: 1,
                    },
                );
            });
            await store.archiveThread(thread.id);
            assert.isUndefined(await store.readPluginThread(thread.id));
        });
    });

    it('reads only the threads a plugin started for the owner', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            function toLaunch(ownerId: string) {
                return serializePluginLaunch({
                    pluginId: 'bots',
                    ownerId,
                    isUnattended: false,
                });
            }
            const baseThread = {
                ...testThread,
                cwd: testThread.repoPath,
                status: ThreadStatus.Idle,
            };
            await prismaClient.thread.createMany({
                data: [
                    {
                        ...baseThread,
                        id: 'owned',
                        updatedAt: '1970-01-01T00:00:00.005Z',
                        worktreeBranch: 'fix-login',
                        pluginLaunch: toLaunch('bot-1'),
                    },
                    {
                        ...baseThread,
                        id: 'archived',
                        deactivatedAt: '1970-01-01T00:00:00.002Z',
                        pluginLaunch: toLaunch('bot-1'),
                    },
                    {
                        ...baseThread,
                        id: 'other-owner',
                        pluginLaunch: toLaunch('bot-2'),
                    },
                    {
                        ...baseThread,
                        id: 'user-thread',
                    },
                ],
            });
            const owner = {
                pluginId: 'bots',
                ownerId: 'bot-1',
            };

            assert.deepEquals(
                {
                    owned: await store.readOwnedPluginThread({
                        ...owner,
                        threadId: 'owned',
                    }),
                    archived: await store.readOwnedPluginThread({
                        ...owner,
                        threadId: 'archived',
                    }),
                },
                {
                    owned: {
                        id: 'owned' satisfies string as ChatThreadId,
                        status: ThreadStatus.Idle,
                        origin: ThreadOrigin.User,
                        updatedAt: 5,
                        worktreeBranch: 'fix-login',
                    },
                    archived: undefined,
                },
            );
            await awaitedForEach(
                [
                    'other-owner',
                    'user-thread',
                    'missing',
                ],
                async (threadId) => {
                    await assert.throws(
                        store.readOwnedPluginThread({
                            ...owner,
                            threadId,
                        }),
                        {
                            matchMessage: `Thread ${threadId} wasn't started by 'bot-1'.`,
                        },
                    );
                },
            );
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
            const liveCommandId = 'live-command';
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
                    const isLiveCommand = kind === ThreadItemKind.Command;
                    await store.putItem({
                        threadId: thread.id,
                        turnId: `turn-${turnIndex}`,
                        kind,
                        status: isLiveCommand
                            ? ThreadItemStatus.InProgress
                            : ThreadItemStatus.Completed,
                        title: '',
                        text: '',
                        providerItemId: isLiveCommand ? liveCommandId : undefined,
                    });
                });
            });
            const streamedText = 'Streaming output';
            store.appendDelta({
                threadId: thread.id,
                providerItemId: liveCommandId,
                delta: streamedText,
            });
            const legacyItemUpdatedAt = 1_713_149_344_444;
            await prismaClient.$executeRaw`
                UPDATE "ThreadItem"
                SET "createdAt" = '2024-04-15 12:13:14.567', "updatedAt" = ${legacyItemUpdatedAt}
                WHERE "threadId" = ${thread.id} AND "order" = 3
            `;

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
                        assert.deepEquals(
                            spans
                                .filter(({name}) => /^sqlite (SELECT|WITH) ThreadItem$/.test(name))
                                .map(({name}) => name)
                                .toSorted(),
                            [
                                'sqlite SELECT ThreadItem',
                                'sqlite WITH ThreadItem',
                            ],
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
            const {items: earlierItems} = await store.readThreadItems({
                threadId: thread.id,
                beforeOrder: olderPage.beforeOrder,
            });
            await startPerfTrace(async ({spans}) => {
                const page = await store.readThreadItems({
                    ...olderPage,
                    threadId: thread.id,
                });
                assert.deepEquals(page, {
                    items: earlierItems.slice(3),
                    hasEarlierItems: true,
                });
                assert.isLengthExactly(page.items, 3);
                assert.strictEquals(page.items[1].text, streamedText);
                assert.deepEquals(
                    selectFrom(page.items[0], {
                        order: true,
                        createdAt: true,
                        updatedAt: true,
                    }),
                    {
                        order: 3,
                        createdAt: Date.parse('2024-04-15T12:13:14.567Z'),
                        updatedAt: legacyItemUpdatedAt,
                    },
                );
                assert.deepEquals(
                    spans
                        .filter(({name}) => /^sqlite (SELECT|WITH)\b/.test(name))
                        .map(({name}) => name)
                        .toSorted(),
                    [
                        'sqlite SELECT Thread',
                        'sqlite WITH ThreadItem',
                    ],
                );
            });
        });
    });

    it('copies a finished timeline into a fork whose own provider items stay separate', async () => {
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
                id: 'thread-fork' satisfies string as ChatThreadId,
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
            await store.putItem({
                ...reply,
                threadId: source.id,
                providerItemId: 'item-2',
                status: ThreadItemStatus.InProgress,
                text: 'Unfinished reply',
            });
            await store.addCopiedItems({
                threadId: fork.id,
                items: await store.readFinishedItems(source.id),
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
                        {
                            turnId: 'first-turn',
                            text: 'Unfinished reply',
                            order: 1,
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
                    threadId: 'thread-2' satisfies string as ChatThreadId,
                    turnId: 'second-turn',
                    earlierTurnId: 'first-turn',
                },
            ];
            const emptyThreadId = 'thread-3' satisfies string as ChatThreadId;
            await prismaClient.thread.createMany({
                data: [
                    ...turns.map(({threadId}) => threadId),
                    emptyThreadId,
                ].map((id) => {
                    return {
                        ...testThread,
                        id,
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
                    liveThreadIds: [
                        ...turns.map(({threadId}) => threadId),
                        emptyThreadId,
                    ],
                });
                assert.deepEquals(
                    {
                        queries: spans.filter(({name}) => /^sqlite (SELECT|WITH)\b/.test(name))
                            .length,
                        recovered: recovered.toSorted((first, second) => {
                            return first.threadId.localeCompare(second.threadId);
                        }),
                    },
                    {
                        queries: 1,
                        recovered: [
                            ...turns.map(({threadId, turnId}) => {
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
                            {
                                threadId: emptyThreadId satisfies string as ChatThreadId,
                                turnId: '',
                                isLive: true,
                                turnMessages: [],
                            },
                        ],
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

    it('keeps an auth method without counting it as thread activity', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const events: string[] = [];
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit(eventName) {
                    events.push(eventName);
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

            await store.keepAuthMethod({
                threadId: thread.id,
                authMethodId: 'api-key',
            });

            assert.deepEquals(
                {
                    thread: selectFrom(await store.findThread(thread.id), {
                        authMethodId: true,
                        updatedAt: true,
                    }),
                    events,
                },
                {
                    thread: {
                        authMethodId: 'api-key',
                        updatedAt: 0,
                    },
                    events: [
                        'threadChanged',
                    ],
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
                await store.markThreadUnread(thread.id);
                return takePerfTrace();
            });

            assert.deepEquals(
                {
                    thread: selectFrom(await store.findThread(thread.id), {
                        hasUnreadReply: true,
                        updatedAt: true,
                    }),
                    queries: trace?.spans
                        .filter(({name}) => name.endsWith(' Thread'))
                        .map(({name}) => name),
                },
                {
                    thread: {
                        hasUnreadReply: true,
                        updatedAt: 0,
                    },
                    queries: [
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
                id: 'unowned' satisfies string as ChatThreadId,
            });
            await store.createThread({
                ...testThread,
                id: 'member-thread' satisfies string as ChatThreadId,
                ownerUserId: member.id,
            });
            await store.createThread({
                ...testThread,
                id: 'admin-thread' satisfies string as ChatThreadId,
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
                const activeIds = (await store.listActiveThreadGroups()).paneThreads
                    .map(({id}): string => id)
                    .toSorted();
                assert.deepEquals(
                    (await store.listNotificationThreads()).map(({id}): string => id).toSorted(),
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
            const deniedPageReads = await startPerfTrace(async ({spans}) => {
                await assert.throws(
                    store.readThread('unowned', {
                        itemLimit: 1,
                    }),
                    {
                        matchMessage: 'That thread belongs to another account.',
                    },
                );
                await assert.throws(
                    store.readThreadItems({
                        threadId: 'unowned' satisfies string as ChatThreadId,
                        itemLimit: 1,
                    }),
                    {
                        matchMessage: 'That thread belongs to another account.',
                    },
                );
                return spans.map(({name}) => name);
            });
            assert.deepEquals(deniedPageReads, [
                'sqlite SELECT Thread',
                'sqlite SELECT Thread',
            ]);
            await assert.throws(store.assertThreadVisible('admin-thread'), {
                matchMessage: 'That thread belongs to another account.',
            });
            await store.assertThreadVisible('member-thread');
            viewer.user = undefined;
            await store.assertThreadVisible('admin-thread');

            await prismaClient.sidebarThread.createMany({
                data: [
                    {
                        id: 'unowned',
                        repoPath: testThread.repoPath,
                        cwd: testThread.repoPath,
                        title: testThread.title,
                        deactivatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        id: 'member-thread',
                        repoPath: testThread.repoPath,
                        cwd: testThread.repoPath,
                        title: testThread.title,
                        ownerUserId: member.id,
                        deactivatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        id: 'admin-thread',
                        repoPath: testThread.repoPath,
                        cwd: testThread.repoPath,
                        title: testThread.title,
                        ownerUserId: admin.id,
                        deactivatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        id: 'empty-owner',
                        repoPath: testThread.repoPath,
                        cwd: testThread.repoPath,
                        title: testThread.title,
                        ownerUserId: '',
                        deactivatedAt: '1970-01-01T00:00:00.001Z',
                    },
                ],
            });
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
                return page.threads.map(({thread}): string => thread.id).toSorted();
            }
            viewer.user = admin;
            assert.strictEquals(
                (await store.readThread('empty-owner')).thread.id,
                'empty-owner' satisfies string as ChatThreadId,
            );
            assert.deepEquals(
                await store.readThreadItems({
                    threadId: 'empty-owner' satisfies string as ChatThreadId,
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
                id: 'unowned' satisfies string as ChatThreadId,
            });
            await store.createThread({
                ...testThread,
                id: 'member-thread' satisfies string as ChatThreadId,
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
                    activityTime: (
                        await store.findThread('unowned' satisfies string as ChatThreadId)
                    ).updatedAt,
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
            await prismaClient.sidebarThread.createMany({
                data: createArray(51, (index) => {
                    return {
                        id: `archived-${index}`,
                        repoPath: testThread.repoPath,
                        cwd: testThread.repoPath,
                        title: index === 3 ? 'Fix login redirect' : `Thread ${index}`,
                        deactivatedAt: `1970-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
                    };
                }),
            });
            const storedKeywords = await store.setThreadKeywords({
                threadId: 'archived-7' satisfies string as ChatThreadId,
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
                        firstId: 'archived-50' satisfies string as SidebarThreadId,
                        hasMore: true,
                        matchedKeywords: [],
                    },
                    secondPage: [
                        'archived-0' satisfies string as SidebarThreadId,
                    ],
                    searched: [
                        {
                            id: 'archived-3' satisfies string as SidebarThreadId,
                            matchedKeywords: [],
                        },
                    ],
                    keywordSearched: [
                        {
                            id: 'archived-7' satisfies string as SidebarThreadId,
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

    it("renames the owner of only that plugin's threads without moving them in the sidebar", async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const updatedAt = '1970-01-01T00:00:00.001Z';
            const launches = [
                {
                    id: 'renamed',
                    pluginId: 'bots',
                    ownerId: 'old-bot',
                },
                {
                    id: 'other-owner',
                    pluginId: 'bots',
                    ownerId: 'other-bot',
                },
                {
                    id: 'other-plugin',
                    pluginId: 'other',
                    ownerId: 'old-bot',
                },
            ];
            await prismaClient.thread.createMany({
                data: [
                    ...launches.map(({id, pluginId, ownerId}) => {
                        return {
                            ...testThread,
                            id,
                            cwd: testThread.repoPath,
                            status: ThreadStatus.Idle,
                            updatedAt,
                            pluginLaunch: JSON.stringify({
                                pluginId,
                                ownerId,
                                isUnattended: false,
                            }),
                        };
                    }),
                    {
                        ...testThread,
                        id: 'no-plugin',
                        cwd: testThread.repoPath,
                        status: ThreadStatus.Idle,
                        updatedAt,
                    },
                ],
            });

            await store.renamePluginThreadOwner({
                pluginId: 'bots',
                from: 'old-bot',
                to: 'new-bot',
            });

            const threads = await prismaClient.thread.findMany({
                select: {
                    id: true,
                    pluginLaunch: true,
                    updatedAt: true,
                },
                orderBy: {
                    id: 'asc',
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
                        id: 'no-plugin',
                        pluginLaunch: null,
                        updatedAt,
                    },
                    {
                        id: 'other-owner',
                        pluginLaunch: {
                            pluginId: 'bots',
                            ownerId: 'other-bot',
                            isUnattended: false,
                        },
                        updatedAt,
                    },
                    {
                        id: 'other-plugin',
                        pluginLaunch: {
                            pluginId: 'other',
                            ownerId: 'old-bot',
                            isUnattended: false,
                        },
                        updatedAt,
                    },
                    {
                        id: 'renamed',
                        pluginLaunch: {
                            pluginId: 'bots',
                            ownerId: 'new-bot',
                            isUnattended: false,
                        },
                        updatedAt,
                    },
                ],
            );
        });
    });

    it('treats all chats in a sidebar thread as peers across close, archive, and unarchive', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const sidebar = await store.createSidebarThread({
                id: 'sidebar-peer-test' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                title: 'Feedback',
            });
            const firstChat = await store.createThread({
                ...testThread,
                id: 'chat-first' satisfies string as ChatThreadId,
                sidebarThreadId: sidebar.id,
                title: 'AI Chat',
                hasCustomTitle: true,
            });
            const secondChat = await store.createThread({
                ...testThread,
                id: 'chat-second' satisfies string as ChatThreadId,
                sidebarThreadId: sidebar.id,
                title: 'second chat',
            });
            await store.markThreadUnread(firstChat.id);
            await prismaClient.thread.update({
                where: {
                    id: firstChat.id,
                },
                data: {
                    updatedAt: '1970-01-01T00:00:00.000Z',
                },
                select: {
                    id: true,
                },
            });
            const beforeClose = await store.listActiveThreadGroups();
            assert.deepEquals(
                beforeClose.threads.map((thread) => {
                    return selectFrom(thread, {
                        id: true,
                        updatedAt: true,
                    });
                }),
                [
                    {
                        id: sidebar.id,
                        updatedAt: secondChat.updatedAt,
                    },
                ],
            );

            await store.archiveThread(firstChat.id);
            const afterClose = await store.listActiveThreadGroups();
            assert.deepEquals(
                {
                    sidebarIds: afterClose.threads.map(({id}) => id),
                    chatIds: afterClose.chats.map(({id}) => id),
                    hasUnread: afterClose.chats.some((chat) => chat.hasUnreadReply),
                },
                {
                    sidebarIds: [sidebar.id],
                    chatIds: [secondChat.id],
                    hasUnread: false,
                },
            );

            const archivedChatIds = await store.archiveSidebarThread(sidebar.id);
            assert.deepEquals(archivedChatIds, [secondChat.id]);
            /** Re-archiving an already archived chat keeps its sidebar-archive timestamp intact. */
            await store.archiveThread(secondChat.id);
            const afterArchive = await store.listActiveThreadGroups();
            assert.deepEquals(
                {
                    sidebarIds: afterArchive.threads.map(({id}) => id),
                    chatIds: afterArchive.chats.map(({id}) => id),
                },
                {
                    sidebarIds: [],
                    chatIds: [],
                },
            );

            const restored = await store.unarchiveSidebarThread({
                sidebarThreadId: sidebar.id,
                cwd: undefined,
            });
            assert.deepEquals(
                {
                    sidebarId: restored.sidebarThread.id,
                    restoredChatIds: restored.chats.map(({id}) => id),
                },
                {
                    sidebarId: sidebar.id,
                    restoredChatIds: [secondChat.id],
                },
            );
        });
    });

    it("lists a repo's threads with archived ones included", async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const checkoutSidebar = await store.createSidebarThread({
                id: 'sidebar-checkout' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                cwd: testThread.repoPath,
                title: 'Checkout',
            });
            const worktreeSidebar = await store.createSidebarThread({
                id: 'sidebar-worktree' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                cwd: '/repo-worktree',
                title: 'Worktree',
            });
            await store.createSidebarThread({
                id: 'sidebar-other-repo' satisfies string as SidebarThreadId,
                repoPath: '/other-repo',
                title: 'Other repo',
            });
            const checkoutChat = await store.createThread({
                ...testThread,
                id: 'chat-checkout' satisfies string as ChatThreadId,
                sidebarThreadId: checkoutSidebar.id,
                cwd: testThread.repoPath,
            });
            const worktreeChat = await store.createThread({
                ...testThread,
                id: 'chat-worktree' satisfies string as ChatThreadId,
                sidebarThreadId: worktreeSidebar.id,
                cwd: '/repo-worktree',
            });
            await store.archiveSidebarThread(worktreeSidebar.id);

            const {sidebarThreads, threads} = await store.listRepoThreads(testThread.repoPath);
            assert.deepEquals(
                [
                    ...sidebarThreads,
                    ...threads,
                ]
                    .map(({id, cwd, deactivatedAt}) => {
                        return {
                            id,
                            cwd,
                            isArchived: !!deactivatedAt,
                        };
                    })
                    .toSorted((first, second) => first.id.localeCompare(second.id)),
                [
                    {
                        id: checkoutChat.id,
                        cwd: testThread.repoPath,
                        isArchived: false,
                    },
                    {
                        id: worktreeChat.id,
                        cwd: '/repo-worktree',
                        isArchived: true,
                    },
                    {
                        id: checkoutSidebar.id,
                        cwd: testThread.repoPath,
                        isArchived: false,
                    },
                    {
                        id: worktreeSidebar.id,
                        cwd: '/repo-worktree',
                        isArchived: true,
                    },
                ],
            );
        });
    });

    it('reads a sidebar thread through its latest chat, skipping closed tabs', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            const sidebar = await store.createSidebarThread({
                id: 'sidebar-preview' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                title: testThread.title,
            });
            await prismaClient.thread.createMany({
                data: [
                    {
                        ...testThread,
                        id: 'open-tab',
                        cwd: testThread.repoPath,
                        status: ThreadStatus.Idle,
                        sidebarThreadId: sidebar.id,
                        updatedAt: '1970-01-01T00:00:00.001Z',
                    },
                    {
                        ...testThread,
                        id: 'closed-tab',
                        cwd: testThread.repoPath,
                        status: ThreadStatus.Idle,
                        sidebarThreadId: sidebar.id,
                        updatedAt: '1970-01-01T00:00:00.002Z',
                        deactivatedAt: '1970-01-01T00:00:00.003Z',
                    },
                ],
            });

            const activeRead = await store.readThread(sidebar.id);
            await store.archiveSidebarThread(sidebar.id);
            const archivedRead = await store.readThread(sidebar.id);
            const archived = await store.listArchivedThreads({
                searchQuery: '',
            });

            assert.deepEquals(
                [
                    activeRead.thread.id,
                    archivedRead.thread.id,
                    archived.threads[0]?.previewChatId,
                ],
                [
                    'open-tab' satisfies string as ChatThreadId,
                    'open-tab' satisfies string as ChatThreadId,
                    'open-tab' satisfies string as ChatThreadId,
                ],
            );
        });
    });

    it('keeps a title the user set over a generated one', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await store.createSidebarThread({
                id: 'renamed' satisfies string as SidebarThreadId,
                repoPath: testThread.repoPath,
                title: 'My name',
                hasCustomTitle: true,
            });

            assert.deepEquals(
                [
                    await store.setSidebarThreadGeneratedTitle({
                        sidebarThreadId: 'renamed' satisfies string as SidebarThreadId,
                        title: 'Generated',
                    }),
                    (await store.findSidebarThread('renamed' satisfies string as SidebarThreadId))
                        .title,
                ],
                [
                    'My name',
                    'My name',
                ],
            );
        });
    });

    it('rejects keywords for a chat outside the sidebar', async () => {
        await withThreadDatabase(async (prismaClient) => {
            const store = createThreadStore({
                prismaClient,
                findRequestUser() {
                    return undefined;
                },
                emit() {},
            });
            await store.createThread(testThread);

            await assert.throws(
                () => {
                    return store.setThreadKeywords({
                        threadId: testThread.id satisfies string as ChatThreadId,
                        keywords: [
                            'oauth',
                        ],
                    });
                },
                {
                    matchMessage: 'not listed in the sidebar',
                },
            );
        });
    });
});
