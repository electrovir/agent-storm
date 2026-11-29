import {type PublicUser, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {selectFrom, typedObjectFromEntries} from '@augment-vir/common';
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
    it('finds the newest active plugin thread per checkout in request order', async () => {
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
            await prismaClient.thread.createMany({
                data: [
                    review,
                    newest,
                    other,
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
            assert.deepEquals(
                await store.findNewestThreads({
                    folders: [
                        newest.cwd,
                        '/repo/missing',
                        other.cwd,
                        newest.cwd,
                    ],
                    origin: ThreadOrigin.Review,
                }),
                [
                    newest,
                    undefined,
                    other,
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
                }),
            );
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
                user: Readonly<Pick<PublicUser, 'id' | 'role'>> | undefined;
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

            async function listThreadIds(user: typeof viewer.user) {
                viewer.user = user;
                return (await store.listThreads()).map(({id}) => id).toSorted();
            }

            assert.deepEquals(
                {
                    member: await listThreadIds(member),
                    admin: await listThreadIds(admin),
                    server: await listThreadIds(undefined),
                },
                {
                    member: [
                        'member-thread',
                    ],
                    admin: [
                        'admin-thread',
                        'unowned',
                    ],
                    server: [
                        'admin-thread',
                        'member-thread',
                        'unowned',
                    ],
                },
            );
            viewer.user = member;
            await assert.throws(store.readThread('unowned'), {
                matchMessage: 'That thread belongs to another account.',
            });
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
                    owners: typedObjectFromEntries(Array.from(await store.listThreadOwners())),
                    activityTime: (await store.findThread('unowned')).updatedAt,
                },
                {
                    owners: {
                        unowned: 'admin-1',
                        'member-thread': 'member-1',
                    },
                    activityTime: 0,
                },
            );
        });
    });
});
