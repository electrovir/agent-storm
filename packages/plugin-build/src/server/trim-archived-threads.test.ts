import {assert} from '@augment-vir/assert';
import {awaitedForEach} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createUtcFullDate, toJsDate} from 'date-vir';
import {
    AiProvider,
    RuntimeMode,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadStatus,
} from '../build-api.js';
import {withBuildDatabase} from './build-database.mock.js';
import {createClaudeSessionStore} from './claude-session-store.js';
import {createImageEntry, createStrippedImageEntry} from './claude-session-store.mock.js';
import {type PrismaClient} from './generated/client.js';
import {trimArchivedThreads} from './trim-archived-threads.js';

const archivedBefore = toJsDate(createUtcFullDate('2026-12-09T00:00:00.000Z'));
const oldDate = toJsDate(createUtcFullDate('2026-12-01T00:00:00.000Z'));
const recentDate = toJsDate(createUtcFullDate('2026-12-10T00:00:00.000Z'));

async function createThread(
    prismaClient: PrismaClient,
    {
        id,
        provider,
        deactivatedAt,
        commandText,
    }: Readonly<{
        id: string;
        provider: AiProvider;
        deactivatedAt: Date | null;
        commandText?: string | undefined;
    }>,
) {
    await prismaClient.thread.create({
        data: {
            id,
            repoPath: '/repo',
            cwd: '/repo',
            provider,
            model: 'test-model',
            runtimeMode: RuntimeMode.FullAccess,
            title: id,
            status: ThreadStatus.Idle,
            providerSessionId: `${id}-session`,
            deactivatedAt,
            items: {
                create: [
                    ThreadItemKind.UserMessage,
                    ThreadItemKind.Command,
                    ThreadItemKind.AssistantMessage,
                ].map((kind, order) => {
                    return {
                        turnId: 'turn',
                        kind,
                        status: ThreadItemStatus.Completed,
                        title: '',
                        text: (kind === ThreadItemKind.Command && commandText) || kind,
                        order,
                    };
                }),
            },
        },
    });
}

async function readThreads(prismaClient: PrismaClient) {
    return await prismaClient.thread.findMany({
        orderBy: {
            id: 'asc',
        },
        select: {
            id: true,
            providerSessionId: true,
            items: {
                orderBy: {
                    order: 'asc',
                },
                select: {
                    kind: true,
                },
            },
        },
    });
}

async function readPageCount(prismaClient: PrismaClient) {
    const rows = await prismaClient.$queryRaw<
        ReadonlyArray<{page_count: number | bigint}>
    >`SELECT page_count FROM pragma_page_count()`;
    return Number(rows[0]?.page_count);
}

describe(trimArchivedThreads.name, () => {
    it('keeps only the conversation and session of threads archived before the cutoff', async () => {
        await withBuildDatabase(async (prismaClient) => {
            await createThread(prismaClient, {
                id: 'active',
                provider: AiProvider.Claude,
                deactivatedAt: null,
            });
            await createThread(prismaClient, {
                id: 'old-claude',
                provider: AiProvider.Claude,
                deactivatedAt: oldDate,
            });
            await createThread(prismaClient, {
                id: 'old-codex',
                provider: AiProvider.Codex,
                deactivatedAt: oldDate,
            });
            await createThread(prismaClient, {
                id: 'recent',
                provider: AiProvider.Codex,
                deactivatedAt: recentDate,
            });
            await trimArchivedThreads({
                prismaClient,
                archivedBefore,
                isThreadInUse() {
                    return false;
                },
            });

            const untouchedItems = [
                {
                    kind: ThreadItemKind.UserMessage,
                },
                {
                    kind: ThreadItemKind.Command,
                },
                {
                    kind: ThreadItemKind.AssistantMessage,
                },
            ];
            const trimmedItems = [
                {
                    kind: ThreadItemKind.UserMessage,
                },
                {
                    kind: ThreadItemKind.AssistantMessage,
                },
            ];
            assert.deepEquals(await readThreads(prismaClient), [
                {
                    id: 'active',
                    providerSessionId: 'active-session',
                    items: untouchedItems,
                },
                {
                    id: 'old-claude',
                    providerSessionId: 'old-claude-session',
                    items: trimmedItems,
                },
                {
                    id: 'old-codex',
                    providerSessionId: 'old-codex-session',
                    items: trimmedItems,
                },
                {
                    id: 'recent',
                    providerSessionId: 'recent-session',
                    items: untouchedItems,
                },
            ]);
        });
    });
    it('removes the images from Claude sessions archived before the cutoff', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            await awaitedForEach(
                [
                    {
                        id: 'old',
                        deactivatedAt: oldDate,
                    },
                    {
                        id: 'active',
                        deactivatedAt: null,
                    },
                ],
                async ({id, deactivatedAt}) => {
                    await createThread(prismaClient, {
                        id,
                        provider: AiProvider.Claude,
                        deactivatedAt,
                    });
                    await store.append(
                        {
                            projectKey: 'project',
                            sessionId: `${id}-session`,
                        },
                        [
                            createImageEntry(id),
                        ],
                    );
                },
            );
            await trimArchivedThreads({
                prismaClient,
                archivedBefore,
                isThreadInUse() {
                    return false;
                },
            });

            assert.deepEquals(
                [
                    await store.load({
                        projectKey: 'project',
                        sessionId: 'old-session',
                    }),
                    await store.load({
                        projectKey: 'project',
                        sessionId: 'active-session',
                    }),
                ],
                [
                    [
                        createStrippedImageEntry('old'),
                    ],
                    [
                        createImageEntry('active'),
                    ],
                ],
            );
        });
    });
    it('keeps the items of an archived thread that is in use', async () => {
        await withBuildDatabase(async (prismaClient) => {
            await createThread(prismaClient, {
                id: 'old-busy',
                provider: AiProvider.Claude,
                deactivatedAt: oldDate,
            });
            await createThread(prismaClient, {
                id: 'old-idle',
                provider: AiProvider.Claude,
                deactivatedAt: oldDate,
            });
            await trimArchivedThreads({
                prismaClient,
                archivedBefore,
                isThreadInUse(threadId) {
                    return threadId === 'old-busy';
                },
            });

            assert.deepEquals(
                (await readThreads(prismaClient)).map((thread) => thread.items.length),
                [
                    3,
                    2,
                ],
            );
        });
    });
    it('keeps the images of a session that a thread still uses', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            await createThread(prismaClient, {
                id: 'old',
                provider: AiProvider.Claude,
                deactivatedAt: oldDate,
            });
            await createThread(prismaClient, {
                id: 'fork',
                provider: AiProvider.Claude,
                deactivatedAt: null,
            });
            await createThread(prismaClient, {
                id: 'old-busy',
                provider: AiProvider.Claude,
                deactivatedAt: oldDate,
            });
            await prismaClient.thread.update({
                where: {
                    id: 'fork',
                },
                data: {
                    providerSessionId: 'old-session',
                },
                select: {
                    id: true,
                },
            });
            await awaitedForEach(
                [
                    'old',
                    'old-busy',
                ],
                async (id) => {
                    await store.append(
                        {
                            projectKey: 'project',
                            sessionId: `${id}-session`,
                        },
                        [
                            createImageEntry(id),
                        ],
                    );
                },
            );
            await trimArchivedThreads({
                prismaClient,
                archivedBefore,
                isThreadInUse(threadId) {
                    return threadId === 'old-busy';
                },
            });

            assert.deepEquals(
                [
                    await store.load({
                        projectKey: 'project',
                        sessionId: 'old-session',
                    }),
                    await store.load({
                        projectKey: 'project',
                        sessionId: 'old-busy-session',
                    }),
                ],
                [
                    [
                        createImageEntry('old'),
                    ],
                    [
                        createImageEntry('old-busy'),
                    ],
                ],
            );
        });
    });
    it('shrinks the database file once most of it is free', async () => {
        await withBuildDatabase(async (prismaClient) => {
            await createThread(prismaClient, {
                id: 'old-large',
                provider: AiProvider.Claude,
                deactivatedAt: oldDate,
                commandText: 'output '.repeat(500_000),
            });
            const pageCountBefore = await readPageCount(prismaClient);
            await trimArchivedThreads({
                prismaClient,
                archivedBefore,
                isThreadInUse() {
                    return false;
                },
            });

            assert.isBelow(await readPageCount(prismaClient), pageCountBefore / 2);
        });
    });
});
