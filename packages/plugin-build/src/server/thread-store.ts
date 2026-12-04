// cspell:words unarchived unarchiving
import {
    isOwnedByUser,
    sidebarThreadOrigins,
    UserRole,
    type PluginThread,
    type PluginThreadsTarget,
    type PublicUser,
} from '@agent-storm/common';
import {type PluginServerContext} from '@agent-storm/core/server';
import {assertWrap} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    chunkArray,
    getObjectTypedKeys,
    getOrSetFromMap,
    groupArrayBy,
    omitObjectKeys,
    PromiseQueue,
    removeDuplicates,
    selectFrom,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {convertDuration, getNowInIsoString} from 'date-vir';
import {assertValidShape, defineShape, pickShape} from 'object-shape-tester';
import {
    AiProvider,
    ApprovalDecision,
    ApprovalKind,
    busyThreadStatuses,
    ReasoningEffort,
    RuntimeMode,
    ThreadItemKind,
    threadItemShape,
    ThreadItemStatus,
    ThreadOrigin,
    threadShape,
    ThreadStatus,
    userQuestionShape,
    type ApprovalRequest,
    type buildApi,
    type Thread,
    type ThreadItem,
} from '../build-api.js';
import {splitSearchTerms} from '../util/search-highlight.js';
import {
    Prisma,
    type PrismaClient,
    type ThreadOrigin as StoredThreadOrigin,
} from './generated/client.js';
import {parsePluginLaunch, serializePluginLaunch, type PluginLaunch} from './plugin-launch.js';
import {type ProviderRequestId} from './providers/provider-session.js';
import {type NotifierThread} from './thread-notifications.js';

/**
 * Starts the `providerRequestId` of a question from Agent Storm's `ask_user` tool. Its answer
 * reaches the thread as a new message rather than through a waiting provider, so it stays open
 * across restarts and sessions.
 */
export const askUserRequestIdPrefix = 'agent-storm-ask-user:';

const activeSidebarThreadFilter = {
    deactivatedAt: null,
    origin: {
        in: sidebarThreadOrigins,
    },
} satisfies Prisma.ThreadWhereInput;

const pluginThreadSelect = {
    id: true,
    cwd: true,
    status: true,
    origin: true,
} satisfies Prisma.ThreadSelect;

const pluginThreadRowsShape = defineShape([
    pickShape(threadShape, pluginThreadSelect),
]);

const busyThreadStatusValues = getObjectTypedKeys(busyThreadStatuses).filter(
    (status) => busyThreadStatuses[status],
);

const busyTurnRowsShape = defineShape([
    pickShape(threadItemShape, {
        threadId: true,
        turnId: true,
    }),
]);

const turnMessageRowsShape = defineShape([
    pickShape(threadItemShape, {
        threadId: true,
        text: true,
    }),
]);

const shellCommandRowsShape = defineShape([
    pickShape(threadItemShape, {
        id: true,
        title: true,
        text: true,
        status: true,
    }),
]);

const notificationThreadSelect = {
    id: true,
    cwd: true,
    title: true,
    status: true,
    isPriority: true,
    backgroundTaskCount: true,
    origin: true,
    prUrl: true,
    parentThreadId: true,
    ownerUserId: true,
    requests: {
        where: {
            resolvedAt: null,
        },
        select: {
            kind: true,
        },
    },
} satisfies Prisma.ThreadSelect & Record<Exclude<keyof NotifierThread, 'isAskingQuestion'>, true>;

const threadFieldsSelect = {
    ...notificationThreadSelect,
    createdAt: true,
    updatedAt: true,
    repoPath: true,
    worktreeBranch: true,
    provider: true,
    model: true,
    effort: true,
    speedTier: true,
    runtimeMode: true,
    hasUnreadReply: true,
    authMethodId: true,
    deactivatedAt: true,
} satisfies Prisma.ThreadSelect;

const userMessageFilter = {
    kind: ThreadItemKind.UserMessage,
} satisfies Prisma.ThreadItemWhereInput;

const threadSelect = {
    ...threadFieldsSelect,
    items: {
        where: userMessageFilter,
        orderBy: {
            createdAt: 'desc',
        },
        take: 1,
        select: {
            createdAt: true,
        },
    },
    _count: {
        select: {
            items: {
                where: userMessageFilter,
            },
        },
    },
} satisfies Prisma.ThreadSelect;

const readThreadSelect = omitObjectKeys(threadFieldsSelect, [
    'requests',
]);

const itemSelect = {
    id: true,
    createdAt: true,
    updatedAt: true,
    threadId: true,
    turnId: true,
    kind: true,
    status: true,
    title: true,
    text: true,
    imagePaths: true,
    order: true,
} satisfies Prisma.ThreadItemSelect;

const requestSelect = {
    id: true,
    createdAt: true,
    threadId: true,
    kind: true,
    title: true,
    detail: true,
    reason: true,
    questions: true,
} satisfies Prisma.ApprovalRequestSelect;

const storedQuestionsShape = defineShape([
    userQuestionShape,
]);

const storedImagePathsShape = defineShape([
    '',
]);

function toThreadNotificationState({
    status,
    origin,
    requests,
}: Readonly<
    Pick<
        Prisma.ThreadGetPayload<{select: typeof notificationThreadSelect}>,
        'status' | 'origin' | 'requests'
    >
>) {
    return {
        status: assertWrap.isEnumValue(status, ThreadStatus),
        origin: assertWrap.isEnumValue(origin, ThreadOrigin),
        isAskingQuestion:
            !!requests.length &&
            requests.every(
                ({kind}) => assertWrap.isEnumValue(kind, ApprovalKind) === ApprovalKind.Question,
            ),
    };
}

type ThreadMessageStats = {
    userMessageCount: number;
    lastUserMessageAt: Date | undefined;
};

/**
 * Prisma types each enum column as its own string union, which the API's enum with the same values
 * doesn't accept without a cast. The `satisfies` keeps the two value sets checked against each
 * other.
 */
function toThreadWithMessageStats({
    createdAt,
    updatedAt,
    deactivatedAt,
    provider,
    status,
    effort,
    runtimeMode,
    origin,
    requests,
    userMessageCount,
    lastUserMessageAt,
    ...row
}: Readonly<
    Prisma.ThreadGetPayload<{select: typeof threadFieldsSelect}> & ThreadMessageStats
>): Thread {
    return {
        ...row,
        ...(effort
            ? {
                  effort: assertWrap.isEnumValue(effort, ReasoningEffort),
              }
            : {}),
        provider: assertWrap.isEnumValue(provider, AiProvider),
        runtimeMode: assertWrap.isEnumValue(runtimeMode, RuntimeMode),
        ...toThreadNotificationState({
            status,
            origin,
            requests,
        }),
        userMessageCount,
        lastUserMessageAt: (lastUserMessageAt ?? createdAt).getTime(),
        createdAt: createdAt.getTime(),
        updatedAt: updatedAt.getTime(),
        archivedAt: deactivatedAt?.getTime(),
    };
}

export function toThread({
    items,
    _count,
    ...row
}: Readonly<Prisma.ThreadGetPayload<{select: typeof threadSelect}>>) {
    return toThreadWithMessageStats({
        ...row,
        userMessageCount: _count.items,
        lastUserMessageAt: items[0]?.createdAt,
    });
}

function groupActiveThreads<ThreadRow extends Readonly<{origin: StoredThreadOrigin}>>(
    threads: ReadonlyArray<ThreadRow>,
) {
    const groups = groupArrayBy(threads, ({origin}) => {
        return sidebarThreadOrigins.some((sidebarOrigin) => sidebarOrigin === origin)
            ? 'threads'
            : origin === ThreadOrigin.SideChat
              ? 'sideChats'
              : 'paneThreads';
    });
    return {
        threads: groups.threads || [],
        sideChats: groups.sideChats || [],
        paneThreads: groups.paneThreads || [],
    };
}

export function toThreadItem({
    createdAt,
    updatedAt,
    kind,
    status,
    imagePaths,
    ...row
}: Readonly<Prisma.ThreadItemGetPayload<{select: typeof itemSelect}>>): ThreadItem {
    const parsedImagePaths: unknown = JSON.parse(imagePaths);
    assertValidShape(parsedImagePaths, storedImagePathsShape);
    return {
        ...row,
        imagePaths: parsedImagePaths,
        kind: assertWrap.isEnumValue(kind, ThreadItemKind),
        status: assertWrap.isEnumValue(status, ThreadItemStatus),
        createdAt: createdAt.getTime(),
        updatedAt: updatedAt.getTime(),
    };
}

export function toApprovalRequest({
    createdAt,
    kind,
    questions,
    ...row
}: Readonly<Prisma.ApprovalRequestGetPayload<{select: typeof requestSelect}>>): ApprovalRequest {
    const parsedQuestions: unknown = JSON.parse(questions);
    assertValidShape(parsedQuestions, storedQuestionsShape);
    return {
        ...row,
        kind: assertWrap.isEnumValue(kind, ApprovalKind),
        questions: parsedQuestions,
        createdAt: createdAt.getTime(),
    };
}

/** An item to create, or to replace when one with the same `providerItemId` exists. */
export type ItemUpdate = Readonly<
    Pick<ThreadItem, 'threadId' | 'turnId' | 'kind' | 'status' | 'title' | 'text'> &
        PartialWithUndefined<{
            /** The provider's own id for the item, which later updates to it reuse. */
            providerItemId: string;
            /** Replaces the item's images. None when unset. */
            imagePaths: ReadonlyArray<string>;
        }>
>;

/**
 * Reads and writes threads, their items, and their requests, and tells every open window about each
 * change.
 */
export function createThreadStore({
    prismaClient,
    emit,
    findRequestUser,
}: Readonly<{
    prismaClient: PrismaClient;
    emit: PluginServerContext<typeof buildApi>['emit'];
    /**
     * The account whose request is being handled, which only sees its own threads. Undefined for
     * the server's own work, which sees every thread.
     */
    findRequestUser: () => Readonly<Pick<PublicUser, 'id' | 'role'>> | undefined;
}>) {
    function isVisibleToRequestUser({ownerUserId}: Readonly<Pick<Thread, 'ownerUserId'>>) {
        const user = findRequestUser();
        return (
            !user ||
            isOwnedByUser({
                ownerUserId: ownerUserId || undefined,
                user,
            })
        );
    }

    async function listVisibleThreads(where: Readonly<Prisma.ThreadWhereInput>) {
        const rows = (
            await prismaClient.thread.findMany({
                where,
                orderBy: {
                    updatedAt: 'desc',
                },
                select: threadFieldsSelect,
            })
        ).filter(isVisibleToRequestUser);
        const messageStats = await Promise.all(
            chunkArray(
                rows.map(({id}) => id),
                {
                    /** Leave room for Prisma's other bound parameters under SQLite's limit. */
                    chunkSize: 500,
                },
            ).map((threadIds) => {
                return prismaClient.threadItem.groupBy({
                    by: [
                        'threadId',
                    ],
                    where: {
                        ...userMessageFilter,
                        threadId: {
                            in: threadIds,
                        },
                    },
                    _count: {
                        _all: true,
                    },
                    _max: {
                        createdAt: true,
                    },
                });
            }),
        );
        const messageStatsByThread = new Map(
            messageStats.flat().map((stats) => {
                return [
                    stats.threadId,
                    stats,
                ];
            }),
        );
        return rows.map((row) => {
            const stats = messageStatsByThread.get(row.id);
            return toThreadWithMessageStats({
                ...row,
                userMessageCount: stats?._count._all ?? 0,
                lastUserMessageAt: stats?._max.createdAt ?? undefined,
            });
        });
    }

    /**
     * The text streamed so far into each in-progress item, by `threadId` and provider item id. The
     * database only gets an item's text once the provider sends the whole item.
     */
    const streamingItems = new Map<string, Map<string, {itemId: string; text: string}>>();
    const itemWriteQueues = new Map<Thread['id'], PromiseQueue>();

    function readStreamedTexts(threadId: string) {
        return new Map<string, string>(
            Array.from(streamingItems.get(threadId)?.values() || [], ({itemId, text}) => {
                return [
                    itemId,
                    text,
                ];
            }),
        );
    }

    async function findThread(threadId: string) {
        return toThread(
            await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: threadSelect,
            }),
        );
    }

    /**
     * Whether the thread exists and isn't archived. A one-column query, unlike `findThread`, for
     * checks that run on every request.
     */
    async function isThreadActive(threadId: string) {
        return !!(await prismaClient.thread.findFirst({
            where: {
                id: threadId,
                deactivatedAt: null,
            },
            select: {
                id: true,
            },
        }));
    }

    async function updateThread(
        threadId: string,
        data: Readonly<
            Pick<
                Prisma.ThreadUpdateInput,
                | 'repoPath'
                | 'cwd'
                | 'worktreeBranch'
                | 'provider'
                | 'model'
                | 'speedTier'
                | 'effort'
                | 'runtimeMode'
                | 'title'
                | 'hasCustomTitle'
                | 'status'
                | 'backgroundTaskCount'
                | 'providerSessionId'
                | 'authMethodId'
                | 'updatedAt'
            >
        >,
    ) {
        const thread = toThread(
            await prismaClient.thread.update({
                where: {
                    id: threadId,
                },
                data,
                select: threadSelect,
            }),
        );
        emit('threadChanged', thread);
        return thread;
    }

    async function updateThreadFlag({
        threadId,
        assignment,
    }: Readonly<{
        threadId: Thread['id'];
        assignment: Prisma.Sql;
    }>) {
        const [
            changed,
            row,
        ] = await prismaClient.$transaction([
            /** Prisma's `@updatedAt` would count a flag change as thread activity. */
            prismaClient.$executeRaw`
                UPDATE "Thread"
                SET ${assignment}
                WHERE "id" = ${threadId}
            `,
            prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                },
                select: threadSelect,
            }),
        ]);
        if (!changed || !row) {
            throw new Error('The thread to update does not exist.');
        }
        const thread = toThread(row);
        emit('threadChanged', thread);
        return thread;
    }

    async function listPendingRequests(threadId: string) {
        return (
            await prismaClient.approvalRequest.findMany({
                where: {
                    threadId,
                    resolvedAt: null,
                },
                orderBy: {
                    createdAt: 'asc',
                },
                select: requestSelect,
            })
        ).map(toApprovalRequest);
    }

    async function findNextOrder(threadId: string) {
        const {_max} = await prismaClient.threadItem.aggregate({
            where: {
                threadId,
            },
            _max: {
                order: true,
            },
        });
        return (_max.order ?? -1) + 1;
    }

    return {
        findThread,
        isThreadActive,
        updateThread,
        /** The newest thread of `origin` in each of `folders` that isn't archived, in their order. */
        async findNewestThreads({folders, origin}: PluginThreadsTarget) {
            const distinctFolders = removeDuplicates(folders);
            if (!distinctFolders.length) {
                return [];
            }
            /** SQLite selects the bare `id` from a row matching the group's `MAX(createdAt)`. */
            const rows =
                distinctFolders.length === 1
                    ? await prismaClient.thread.findMany({
                          where: {
                              deactivatedAt: null,
                              cwd: {
                                  in: distinctFolders,
                              },
                              origin,
                          },
                          orderBy: {
                              createdAt: 'desc',
                          },
                          take: 1,
                          select: pluginThreadSelect,
                      })
                    : await prismaClient.$queryRaw`
                          WITH "newest" AS (
                              SELECT "id", MAX("createdAt")
                              FROM "Thread"
                              WHERE "deactivatedAt" IS NULL
                                  AND "origin" = ${origin}
                                  AND "cwd" IN (
                                      SELECT "value" FROM json_each(${JSON.stringify(distinctFolders)})
                                  )
                              GROUP BY "cwd"
                          )
                          SELECT "id", "cwd", "status", "origin"
                          FROM "newest"
                          JOIN "Thread" USING ("id")
                      `;
            assertValidShape(rows, pluginThreadRowsShape);
            /**
             * Any open request shows its thread as needing approval, since an `ask_user` question
             * leaves the stored status unchanged.
             */
            const threadIdsWithOpenRequests = (
                await prismaClient.approvalRequest.findMany({
                    where: {
                        resolvedAt: null,
                        threadId: {
                            in: rows.map(({id}) => id),
                        },
                    },
                    select: {
                        threadId: true,
                    },
                })
            ).map(({threadId}) => threadId);
            const newestByFolder = new Map<string, PluginThread>(
                rows.map(({cwd, id, status, origin}) => {
                    return [
                        cwd,
                        {
                            id,
                            status: threadIdsWithOpenRequests.includes(id)
                                ? ThreadStatus.NeedsApproval
                                : status,
                            origin,
                        },
                    ];
                }),
            );
            return folders.map((cwd) => newestByFolder.get(cwd));
        },
        /** Each visible sidebar checkout once, ordered by its latest thread update. */
        async listRecentSidebarThreadFolders(limit: number) {
            const rows = await prismaClient.thread.findMany({
                where: activeSidebarThreadFilter,
                orderBy: {
                    updatedAt: 'desc',
                },
                select: {
                    cwd: true,
                    ownerUserId: true,
                },
            });
            return removeDuplicates(rows.filter(isVisibleToRequestUser), ({cwd}) => cwd)
                .slice(0, limit)
                .map(({cwd}) => cwd);
        },
        async hasSidebarThreadInFolder(cwd: string) {
            return !!(await prismaClient.thread.findFirst({
                where: {
                    ...activeSidebarThreadFilter,
                    cwd,
                },
                select: {
                    id: true,
                },
            }));
        },
        /** Every folder a sidebar thread runs in, archived threads included. */
        async listSidebarThreadFolders() {
            const rows = await prismaClient.thread.findMany({
                where: {
                    origin: {
                        in: sidebarThreadOrigins,
                    },
                },
                distinct: [
                    'cwd',
                ],
                select: {
                    cwd: true,
                },
            });
            return rows.map(({cwd}) => cwd);
        },
        async listActiveThreadGroups() {
            return groupActiveThreads(
                await listVisibleThreads({
                    deactivatedAt: null,
                }),
            );
        },
        async listNotificationThreads() {
            const rows = await prismaClient.thread.findMany({
                where: {
                    deactivatedAt: null,
                },
                orderBy: {
                    updatedAt: 'desc',
                },
                select: notificationThreadSelect,
            });
            const groups = groupActiveThreads(rows.filter(isVisibleToRequestUser));
            return [
                ...groups.threads,
                ...groups.sideChats,
                ...groups.paneThreads,
            ].map((row) => {
                return {
                    ...omitObjectKeys(row, [
                        'ownerUserId',
                        'requests',
                        'status',
                        'origin',
                    ]),
                    ...toThreadNotificationState(row),
                } satisfies NotifierThread;
            });
        },
        async listThreadsForDeletedFolderCheck() {
            const groups = groupActiveThreads(
                await prismaClient.thread.findMany({
                    where: {
                        deactivatedAt: null,
                        OR: [
                            {
                                worktreeBranch: {
                                    not: '',
                                },
                            },
                            {
                                origin: {
                                    notIn: sidebarThreadOrigins,
                                },
                            },
                        ],
                    },
                    orderBy: {
                        updatedAt: 'desc',
                    },
                    select: {
                        id: true,
                        cwd: true,
                        origin: true,
                    },
                }),
            );
            return [
                ...groups.threads,
                ...groups.sideChats,
                ...groups.paneThreads,
            ];
        },
        async createThread(
            data: Readonly<
                Pick<
                    Thread,
                    | 'id'
                    | 'repoPath'
                    | 'provider'
                    | 'model'
                    | 'effort'
                    | 'speedTier'
                    | 'runtimeMode'
                    | 'title'
                > &
                    PartialWithUndefined<
                        Pick<
                            Thread,
                            | 'cwd'
                            | 'worktreeBranch'
                            | 'origin'
                            | 'prUrl'
                            | 'parentThreadId'
                            | 'isPriority'
                            | 'authMethodId'
                            | 'ownerUserId'
                        > & {
                            hasCustomTitle: boolean;
                            pluginLaunch: PluginLaunch;
                        }
                    >
            >,
        ) {
            const thread = toThread(
                await prismaClient.thread.create({
                    data: {
                        ...data,
                        effort: data.effort ?? null,
                        speedTier: data.speedTier || null,
                        cwd: data.cwd || data.repoPath,
                        worktreeBranch: data.worktreeBranch || null,
                        origin: data.origin || ThreadOrigin.User,
                        prUrl: data.prUrl || null,
                        parentThreadId: data.parentThreadId || null,
                        authMethodId: data.authMethodId || null,
                        ownerUserId: data.ownerUserId || null,
                        pluginLaunch: data.pluginLaunch
                            ? serializePluginLaunch(data.pluginLaunch)
                            : null,
                        hasCustomTitle: !!data.hasCustomTitle,
                        isPriority: !!data.isPriority,
                        status: ThreadStatus.Idle,
                    },
                    select: threadSelect,
                }),
            );
            emit('threadChanged', thread);
            return thread;
        },
        /**
         * Returns the saved title, which can be a name the user or an agent set while the model
         * ran. With `isFinal`, later generated titles also keep the saved title.
         */
        async setGeneratedTitle({
            threadId,
            title,
            isFinal,
        }: Readonly<{threadId: string; title: string; isFinal: boolean}>) {
            const {count} = await prismaClient.thread.updateMany({
                where: {
                    id: threadId,
                    hasCustomTitle: false,
                    ...(isFinal
                        ? {}
                        : {
                              title: {
                                  not: title,
                              },
                          }),
                },
                data: {
                    title,
                    hasCustomTitle: isFinal,
                },
            });
            const thread = await findThread(threadId);
            if (count) {
                emit('threadChanged', thread);
            }
            return thread.title;
        },
        /** Whether a plugin started the thread to run with nobody there to answer its requests. */
        async isThreadUnattended(threadId: string) {
            const thread = await prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                },
                select: {
                    pluginLaunch: true,
                },
            });
            return !!thread?.pluginLaunch && parsePluginLaunch(thread.pluginLaunch).isUnattended;
        },
        /** Does nothing for a thread no plugin started. */
        async setThreadUnattended({
            threadId,
            isUnattended,
        }: Readonly<{
            threadId: string;
            isUnattended: boolean;
        }>) {
            const {pluginLaunch} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                },
                select: {
                    pluginLaunch: true,
                },
            });
            if (pluginLaunch) {
                await prismaClient.thread.update({
                    where: {
                        id: threadId,
                    },
                    data: {
                        pluginLaunch: serializePluginLaunch({
                            ...parsePluginLaunch(pluginLaunch),
                            isUnattended,
                        }),
                    },
                    select: {
                        id: true,
                    },
                });
            }
        },
        /** What starting the thread's provider needs, and whether it has a custom title. */
        async findSessionDetails(threadId: string) {
            const {provider, ...details} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    provider: true,
                    cwd: true,
                    model: true,
                    effort: true,
                    speedTier: true,
                    runtimeMode: true,
                    providerSessionId: true,
                    hasCustomTitle: true,
                    pluginLaunch: true,
                    repoPath: true,
                    authMethodId: true,
                    processAuthKey: true,
                    origin: true,
                },
            });
            return {
                ...details,
                origin: assertWrap.isEnumValue(details.origin, ThreadOrigin),
                effort: details.effort
                    ? assertWrap.isEnumValue(details.effort, ReasoningEffort)
                    : undefined,
                speedTier: details.speedTier || undefined,
                runtimeMode: assertWrap.isEnumValue(details.runtimeMode, RuntimeMode),
                provider: assertWrap.isEnumValue(provider, AiProvider),
                pluginLaunch: details.pluginLaunch
                    ? parsePluginLaunch(details.pluginLaunch)
                    : undefined,
            };
        },
        async listRepoActivity() {
            const rows = await prismaClient.thread.groupBy({
                by: [
                    'repoPath',
                    'ownerUserId',
                ],
                where: {
                    origin: {
                        in: sidebarThreadOrigins,
                    },
                },
                _max: {
                    updatedAt: true,
                },
            });
            const rowsByRepo = Map.groupBy(
                rows.filter(isVisibleToRequestUser),
                ({repoPath}) => repoPath,
            );
            return Array.from(
                rowsByRepo,
                ([
                    repoPath,
                    repoRows,
                ]) => {
                    return {
                        repoPath,
                        updatedAt: repoRows.reduce(
                            (latest, {_max}) => Math.max(latest, _max.updatedAt?.getTime() || 0),
                            Number.NEGATIVE_INFINITY,
                        ),
                    };
                },
            );
        },
        /**
         * Gives `ownerUserId` every thread that has no owner, archived threads included, such as
         * the threads from before accounts existed.
         */
        async adoptOwnerlessThreads(ownerUserId: string) {
            /** Prisma's `@updatedAt` would move every adopted thread to the top of the sidebar. */
            await prismaClient.$executeRaw`
                UPDATE "Thread"
                SET "ownerUserId" = ${ownerUserId}
                WHERE "ownerUserId" IS NULL
            `;
        },
        /** Every thread's owner, archived threads included, by thread id. */
        async listThreadOwners() {
            const rows = await prismaClient.thread.findMany({
                select: {
                    id: true,
                    ownerUserId: true,
                },
            });
            return new Map(
                rows.map(({id, ownerUserId}) => {
                    return [
                        id,
                        ownerUserId || undefined,
                    ];
                }),
            );
        },
        async listArchivedThreads({
            searchQuery,
            repoPath,
            afterThreadId,
        }: Readonly<(typeof buildApi.calls.listArchivedThreads.requestShape)['runtimeType']>) {
            const pageSize = 50;
            const user = findRequestUser();
            const searchTerms = splitSearchTerms(searchQuery);
            const rows = await prismaClient.thread.findMany({
                where: {
                    deactivatedAt: {
                        not: null,
                    },
                    origin: {
                        in: sidebarThreadOrigins,
                    },
                    ...(repoPath
                        ? {
                              repoPath,
                          }
                        : {}),
                    AND: [
                        /** `isVisibleToRequestUser` in SQL, so every page is full. */
                        ...(user
                            ? [
                                  {
                                      OR: [
                                          {
                                              ownerUserId: user.id,
                                          },
                                          ...(user.role === UserRole.Admin
                                              ? [
                                                    {
                                                        ownerUserId: null,
                                                    },
                                                ]
                                              : []),
                                      ],
                                  },
                              ]
                            : []),
                        /** SQLite's `LIKE`, which `contains` becomes, ignores ASCII case. */
                        ...searchTerms.map((term) => {
                            return {
                                OR: [
                                    {
                                        title: {
                                            contains: term,
                                        },
                                    },
                                    {
                                        keywords: {
                                            contains: term,
                                        },
                                    },
                                ],
                            };
                        }),
                    ],
                },
                orderBy: [
                    {
                        deactivatedAt: 'desc',
                    },
                    {
                        id: 'desc',
                    },
                ],
                ...(afterThreadId
                    ? {
                          cursor: {
                              id: afterThreadId,
                          },
                          skip: 1,
                      }
                    : {}),
                take: pageSize + 1,
                select: {
                    ...threadSelect,
                    keywords: true,
                },
            });
            return {
                threads: rows.slice(0, pageSize).map(({keywords, ...row}) => {
                    return {
                        thread: toThread(row),
                        matchedKeywords: keywords.split('\n').filter((keyword) => {
                            return searchTerms.some((term) => {
                                return keyword.toLowerCase().includes(term);
                            });
                        }),
                    };
                }),
                hasMore: rows.length > pageSize,
            };
        },
        /**
         * Replaces the words the archived threads search matches the thread by, which nothing else
         * shows.
         */
        async setThreadKeywords({
            threadId,
            keywords,
        }: Readonly<{
            threadId: string;
            keywords: ReadonlyArray<string>;
        }>) {
            const storedKeywords = removeDuplicates(
                keywords.map((keyword) => keyword.replaceAll(/\s+/g, ' ').trim()).filter(Boolean),
                (keyword) => keyword.toLowerCase(),
            );
            /** Prisma's `@updatedAt` would move the repo in the sidebar's activity sort. */
            const changed = await prismaClient.$executeRaw`
                UPDATE "Thread"
                SET "keywords" = ${storedKeywords.join('\n')}
                WHERE "id" = ${threadId}
            `;
            if (!changed) {
                throw new Error('The thread to attach keywords to does not exist.');
            }
            return storedKeywords;
        },
        async findArchivedThread(threadId: string) {
            return toThread(
                await prismaClient.thread.findUniqueOrThrow({
                    where: {
                        id: threadId,
                        deactivatedAt: {
                            not: null,
                        },
                    },
                    select: threadSelect,
                }),
            );
        },
        async unarchiveThread({
            threadId,
            cwd,
        }: Readonly<{
            threadId: string;
            cwd: string | undefined;
        }>) {
            const thread = toThread(
                await prismaClient.thread.update({
                    where: {
                        id: threadId,
                    },
                    data: {
                        deactivatedAt: null,
                        ...(cwd
                            ? {
                                  cwd,
                              }
                            : {}),
                    },
                    select: threadSelect,
                }),
            );
            emit('threadChanged', thread);
            return thread;
        },
        async archiveThread(threadId: string) {
            /** Prisma's `@updatedAt` would move the repo in the sidebar's activity sort. */
            const changed = await prismaClient.$executeRaw`
                UPDATE "Thread"
                SET "deactivatedAt" = ${getNowInIsoString()}
                WHERE "id" = ${threadId}
            `;
            if (!changed) {
                throw new Error('The thread to archive does not exist.');
            }
            emit('threadArchived', {
                threadId,
            });
        },
        async readThread(threadId: string) {
            const [
                threadRow,
                itemRows,
                requests,
            ] = await Promise.all([
                /** Archived threads included, since the user can open one without unarchiving it. */
                prismaClient.thread.findUniqueOrThrow({
                    where: {
                        id: threadId,
                    },
                    select: readThreadSelect,
                }),
                prismaClient.threadItem.findMany({
                    where: {
                        threadId,
                    },
                    orderBy: {
                        order: 'asc',
                    },
                    select: itemSelect,
                }),
                listPendingRequests(threadId),
            ]);
            if (!isVisibleToRequestUser(threadRow)) {
                throw new Error('That thread belongs to another account.');
            }
            const streamedTexts = readStreamedTexts(threadId);
            const messageStats = itemRows.reduce<ThreadMessageStats>(
                (stats, {kind, createdAt}) => {
                    if (kind !== userMessageFilter.kind) {
                        return stats;
                    }
                    return {
                        userMessageCount: stats.userMessageCount + 1,
                        lastUserMessageAt:
                            stats.lastUserMessageAt && stats.lastUserMessageAt > createdAt
                                ? stats.lastUserMessageAt
                                : createdAt,
                    };
                },
                {
                    userMessageCount: 0,
                    lastUserMessageAt: undefined,
                },
            );
            return {
                thread: toThreadWithMessageStats({
                    ...threadRow,
                    requests,
                    ...messageStats,
                }),
                items: itemRows.map((row) => {
                    return {
                        ...toThreadItem(row),
                        text: streamedTexts.get(row.id) ?? row.text,
                    };
                }),
                requests,
            };
        },
        async readConversationMessages({
            threadId,
            kinds,
            beforeOrder,
        }: Readonly<{
            threadId: string;
            kinds: ReadonlyArray<ThreadItemKind>;
            beforeOrder?: ThreadItem['order'] | undefined;
        }>) {
            const rows = await prismaClient.threadItem.findMany({
                where: {
                    threadId,
                    kind: {
                        in: [...kinds],
                    },
                    ...(beforeOrder == undefined
                        ? {}
                        : {
                              order: {
                                  lt: beforeOrder,
                              },
                          }),
                },
                orderBy: {
                    order: 'asc',
                },
                select: {
                    id: true,
                    kind: true,
                    text: true,
                },
            });
            const streamedTexts = readStreamedTexts(threadId);
            return rows.map(({id, kind, text}) => {
                return {
                    kind: assertWrap.isEnumValue(kind, ThreadItemKind),
                    text: streamedTexts.get(id) ?? text,
                };
            });
        },
        /**
         * The shell commands the user ran between the thread's last message before `beforeOrder`
         * and that position, which the agent hasn't seen yet.
         */
        async readUnsentShellCommands({
            threadId,
            beforeOrder,
        }: Readonly<{
            threadId: string;
            beforeOrder: ThreadItem['order'];
        }>) {
            const rows = await prismaClient.$queryRaw`
                SELECT "item"."id", "item"."title", "item"."text", "item"."status"
                FROM "ThreadItem" AS "item"
                WHERE "item"."threadId" = ${threadId}
                  AND "item"."kind" = ${ThreadItemKind.ShellCommand}
                  AND "item"."order" < ${beforeOrder}
                  AND "item"."order" > COALESCE((
                      SELECT "earlier"."order"
                      FROM "ThreadItem" AS "earlier"
                      WHERE "earlier"."threadId" = ${threadId}
                        AND "earlier"."kind" = ${ThreadItemKind.UserMessage}
                        AND "earlier"."order" < ${beforeOrder}
                      ORDER BY "earlier"."order" DESC
                      LIMIT 1
                  ), -1)
                ORDER BY "item"."order" ASC
            `;
            assertValidShape(rows, shellCommandRowsShape);
            const streamedTexts = readStreamedTexts(threadId);
            return rows.map(({id, title, text, status}) => {
                return {
                    title,
                    text: streamedTexts.get(id) ?? text,
                    status,
                };
            });
        },
        /**
         * Removes the thread's newest user message when the user sent it after `sentAfterMs`.
         * Resolves to what it removed, or `undefined` when it removed nothing.
         */
        async removeRecentUserMessage({
            threadId,
            sentAfterMs,
        }: Readonly<{
            threadId: string;
            /** Epoch milliseconds. */
            sentAfterMs: number;
        }>) {
            const message = await prismaClient.threadItem.findFirst({
                where: {
                    threadId,
                    ...userMessageFilter,
                },
                orderBy: {
                    order: 'desc',
                },
                select: {
                    id: true,
                    text: true,
                    order: true,
                    createdAt: true,
                },
            });
            if (!message || message.createdAt.getTime() <= sentAfterMs) {
                return undefined;
            }
            /** Another window's interrupt can remove the same message first. */
            const {count} = await prismaClient.threadItem.deleteMany({
                where: {
                    id: message.id,
                },
            });
            if (!count) {
                return undefined;
            }
            emit('itemsRemoved', {
                threadId,
                itemIds: [
                    message.id,
                ],
            });
            emit('threadChanged', await findThread(threadId));
            return selectFrom(message, {
                text: true,
                order: true,
            });
        },
        async hasItem(itemId: ThreadItem['id']) {
            return !!(await prismaClient.threadItem.count({
                where: {
                    id: itemId,
                },
            }));
        },
        async putItem({providerItemId, imagePaths, ...item}: ItemUpdate) {
            const queue = getOrSetFromMap(itemWriteQueues, item.threadId, () => new PromiseQueue());
            const write = queue.add(async () => {
                const existing = providerItemId
                    ? await prismaClient.threadItem.findUnique({
                          where: {
                              threadId_providerItemId: {
                                  threadId: item.threadId,
                                  providerItemId,
                              },
                          },
                          select: {
                              id: true,
                          },
                      })
                    : undefined;
                const row = existing
                    ? await prismaClient.threadItem.update({
                          where: {
                              id: existing.id,
                          },
                          data: {
                              kind: item.kind,
                              status: item.status,
                              title: item.title,
                              text: item.text,
                              imagePaths: JSON.stringify(imagePaths ?? []),
                          },
                          select: itemSelect,
                      })
                    : await prismaClient.threadItem.create({
                          data: {
                              ...item,
                              imagePaths: JSON.stringify(imagePaths ?? []),
                              providerItemId: providerItemId ?? null,
                              order: await findNextOrder(item.threadId),
                          },
                          select: itemSelect,
                      });
                if (providerItemId) {
                    if (item.status === ThreadItemStatus.InProgress) {
                        getOrSetFromMap(streamingItems, item.threadId, () => new Map()).set(
                            providerItemId,
                            {
                                itemId: row.id,
                                text: row.text,
                            },
                        );
                    } else {
                        const threadItems = streamingItems.get(item.threadId);
                        if (threadItems?.delete(providerItemId) && !threadItems.size) {
                            streamingItems.delete(item.threadId);
                        }
                    }
                }
                const threadItem = toThreadItem(row);
                emit('itemsChanged', {
                    threadId: item.threadId,
                    items: [
                        threadItem,
                    ],
                });
                if (
                    item.kind === ThreadItemKind.AssistantMessage &&
                    item.status === ThreadItemStatus.Completed
                ) {
                    const {count} = await prismaClient.thread.updateMany({
                        where: {
                            id: item.threadId,
                            hasUnreadReply: false,
                        },
                        data: {
                            hasUnreadReply: true,
                        },
                    });
                    if (count) {
                        emit('threadChanged', await findThread(item.threadId));
                    }
                }
                return threadItem;
            });
            try {
                return await write;
            } finally {
                if (!queue.size && itemWriteQueues.get(item.threadId) === queue) {
                    itemWriteQueues.delete(item.threadId);
                }
            }
        },
        async setThreadPriority(threadId: string, isPriority: boolean) {
            return await updateThreadFlag({
                threadId,
                assignment: Prisma.sql`"isPriority" = ${isPriority}`,
            });
        },
        async markThreadRead(threadId: string) {
            const {hasUnreadReply} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                },
                select: {
                    hasUnreadReply: true,
                },
            });
            if (!hasUnreadReply) {
                return;
            }
            const [
                changed,
                thread,
            ] = await prismaClient.$transaction([
                /**
                 * Prisma updates bump `@updatedAt`, which would move the thread in the activity
                 * sort.
                 */
                prismaClient.$executeRaw`
                    UPDATE "Thread"
                    SET "hasUnreadReply" = FALSE
                    WHERE "id" = ${threadId} AND "hasUnreadReply" = TRUE
                `,
                prismaClient.thread.findUnique({
                    where: {
                        id: threadId,
                        deactivatedAt: null,
                    },
                    select: threadSelect,
                }),
            ]);
            /** The client takes a changed thread as unarchived, which an opened archived one isn't. */
            if (changed && thread) {
                emit('threadChanged', toThread(thread));
            }
        },
        async setProcessAuthKey({
            threadId,
            processAuthKey,
        }: Readonly<{
            threadId: Thread['id'];
            processAuthKey: string;
        }>) {
            /** Not `updateThread`: `@updatedAt` would count a process start as thread activity. */
            await prismaClient.$executeRaw`
                UPDATE "Thread"
                SET "processAuthKey" = ${processAuthKey}
                WHERE "id" = ${threadId}
            `;
        },
        async markThreadUnread(threadId: string) {
            return await updateThreadFlag({
                threadId,
                assignment: Prisma.sql`"hasUnreadReply" = TRUE`,
            });
        },
        /** Ignores a delta for an item that isn't in progress. */
        appendDelta({
            threadId,
            providerItemId,
            delta,
        }: Readonly<{
            threadId: string;
            providerItemId: string;
            delta: string;
        }>) {
            const threadItems = streamingItems.get(threadId);
            const streaming = threadItems?.get(providerItemId);
            if (!threadItems || !streaming || !delta) {
                return;
            }
            threadItems.set(providerItemId, {
                ...streaming,
                text: streaming.text + delta,
            });
            emit('itemDelta', {
                threadId,
                itemId: streaming.itemId,
                delta,
            });
        },
        async addRequest(
            request: Readonly<
                Pick<
                    ApprovalRequest,
                    'threadId' | 'kind' | 'title' | 'detail' | 'reason' | 'questions'
                > &
                    ProviderRequestId
            >,
        ) {
            const created = toApprovalRequest(
                await prismaClient.approvalRequest.create({
                    data: {
                        ...request,
                        questions: JSON.stringify(request.questions),
                        providerRequestId: request.providerRequestId || '',
                    },
                    select: requestSelect,
                }),
            );
            emit('requestsChanged', {
                threadId: request.threadId,
                requests: await listPendingRequests(request.threadId),
            });
            /** An `ask_user` question changes no status, so nothing else re-sends the thread. */
            emit('threadChanged', await findThread(request.threadId));
            return created;
        },
        /** Pending requests that a provider repeats once it reconnects. */
        async listProviderRequests() {
            return (
                await prismaClient.approvalRequest.findMany({
                    where: {
                        resolvedAt: null,
                        providerRequestId: {
                            not: '',
                        },
                    },
                    select: {
                        ...requestSelect,
                        providerRequestId: true,
                    },
                })
            ).map(({providerRequestId, ...row}) => {
                return {
                    ...toApprovalRequest(row),
                    providerRequestId,
                };
            });
        },
        /** Resolves to the thread's requests that are still pending. */
        async resolveRequest({
            requestId,
            decision,
        }: Readonly<{
            requestId: string;
            decision: ApprovalDecision;
        }>) {
            const {threadId} = await prismaClient.approvalRequest.update({
                where: {
                    id: requestId,
                },
                data: {
                    resolvedAt: getNowInIsoString(),
                    decision,
                },
                select: {
                    threadId: true,
                },
            });
            const requests = await listPendingRequests(threadId);
            emit('requestsChanged', {
                threadId,
                requests,
            });
            /**
             * The thread keeps its status while requests remain, and an `ask_user` question never
             * changed it, so nothing else re-sends the thread.
             */
            emit('threadChanged', await findThread(threadId));
            return requests;
        },
        /**
         * Fails a thread's unfinished items, keeping the text they streamed, once its provider
         * stops.
         */
        async failUnfinishedItems(threadId: string) {
            const streamedTexts = readStreamedTexts(threadId);
            streamingItems.delete(threadId);
            const unfinished = await prismaClient.threadItem.findMany({
                where: {
                    threadId,
                    status: ThreadItemStatus.InProgress,
                },
                select: {
                    id: true,
                },
            });
            if (!unfinished.length) {
                return;
            }
            const rows = await prismaClient.$transaction(
                unfinished.map(({id}) => {
                    const text = streamedTexts.get(id);
                    return prismaClient.threadItem.update({
                        where: {
                            id,
                        },
                        data: {
                            status: ThreadItemStatus.Failed,
                            ...(text == undefined
                                ? {}
                                : {
                                      text,
                                  }),
                        },
                        select: itemSelect,
                    });
                }),
            );
            emit('itemsChanged', {
                threadId,
                items: rows.map(toThreadItem),
            });
        },
        /**
         * Settles what a previous run left mid-flight. Pending requests are declined unless their
         * provider is still running and repeats them by id once a session takes it over: those stay
         * pending, for the new session to pick up. The busy threads whose provider stopped with the
         * server go idle with their unfinished items failed and a notice saying why. Resolves to
         * every busy thread, each with the messages the user sent after the one that started its
         * turn. An unavailable process list defers recovery and declines only requests with no
         * provider request ID.
         */
        async settleInterruptedWork({
            liveThreadIds,
        }: Readonly<{
            /** IDs of surviving provider processes. `undefined` if the process list failed. */
            liveThreadIds: ReadonlyArray<string> | undefined;
        }>) {
            const knownLiveThreadIds = [...(liveThreadIds ?? [])];
            const declineInterruptedRequests = prismaClient.approvalRequest.updateMany({
                where: {
                    resolvedAt: null,
                    NOT: {
                        providerRequestId: {
                            startsWith: askUserRequestIdPrefix,
                        },
                    },
                    OR: [
                        {
                            providerRequestId: '',
                        },
                        ...(liveThreadIds
                            ? [
                                  {
                                      threadId: {
                                          notIn: knownLiveThreadIds,
                                      },
                                  },
                              ]
                            : []),
                    ],
                },
                data: {
                    resolvedAt: getNowInIsoString(),
                    decision: ApprovalDecision.Decline,
                },
            });
            if (liveThreadIds == undefined) {
                await declineInterruptedRequests;
                return [];
            }

            /** Prisma loads the timelines before applying a nested `take` to multiple threads. */
            const busyTurns = await prismaClient.$queryRaw`
                SELECT "thread"."id" AS "threadId", COALESCE((
                    SELECT "item"."turnId"
                    FROM "ThreadItem" AS "item"
                    WHERE "item"."threadId" = "thread"."id"
                    ORDER BY "item"."order" DESC
                    LIMIT 1
                ), '') AS "turnId"
                FROM "Thread" AS "thread"
                WHERE "thread"."status" IN (${Prisma.join(busyThreadStatusValues)})
            `;
            assertValidShape(busyTurns, busyTurnRowsShape);
            /** `CROSS JOIN` drives SQLite's index lookups from each turn's thread ID. */
            const turnMessageRows = busyTurns.length
                ? await prismaClient.$queryRaw`
                      SELECT "item"."threadId", "item"."text"
                      FROM json_each(${JSON.stringify(busyTurns)}) AS "turn"
                      CROSS JOIN "ThreadItem" AS "item"
                      WHERE "item"."threadId" = json_extract("turn"."value", '$.threadId')
                        AND "item"."turnId" = json_extract("turn"."value", '$.turnId')
                        AND "item"."kind" = ${ThreadItemKind.UserMessage}
                      ORDER BY "item"."order" ASC
                  `
                : [];
            assertValidShape(turnMessageRows, turnMessageRowsShape);
            const messagesByThread = Map.groupBy(turnMessageRows, ({threadId}) => threadId);
            await prismaClient.$transaction(
                [
                    declineInterruptedRequests,
                    prismaClient.threadItem.updateMany({
                        where: {
                            status: ThreadItemStatus.InProgress,
                            threadId: {
                                notIn: knownLiveThreadIds,
                            },
                        },
                        data: {
                            status: ThreadItemStatus.Failed,
                        },
                    }),
                    prismaClient.thread.updateMany({
                        where: {
                            status: {
                                in: busyThreadStatusValues,
                            },
                            id: {
                                notIn: knownLiveThreadIds,
                            },
                        },
                        data: {
                            status: ThreadStatus.Idle,
                        },
                    }),
                    /** Prisma's `@updatedAt` would count this cleanup as new activity. */
                    prismaClient.$executeRaw`
                        UPDATE "Thread"
                        SET "backgroundTaskCount" = 0
                        WHERE "backgroundTaskCount" > 0
                        ${
                            knownLiveThreadIds.length
                                ? Prisma.sql`AND "id" NOT IN (${Prisma.join(knownLiveThreadIds)})`
                                : Prisma.empty
                        }
                    `,
                    prismaClient.thread.updateMany({
                        where: {
                            status: ThreadStatus.NeedsApproval,
                            id: {
                                in: knownLiveThreadIds,
                            },
                            requests: {
                                none: {
                                    resolvedAt: null,
                                },
                            },
                        },
                        data: {
                            status: ThreadStatus.Running,
                        },
                    }),
                ],
                {
                    /**
                     * Prisma rolls a transaction back after 5 seconds by default, and this runs at
                     * startup, when the database can be busy for longer than that (a write lock
                     * held by the previous server, a scan of the whole item table). Failing here
                     * leaves the plugin with no running server part.
                     */
                    timeout: convertDuration(
                        {
                            minutes: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                },
            );
            return await awaitedBlockingMap(busyTurns, async ({threadId, turnId}) => {
                const isLive = knownLiveThreadIds.includes(threadId);
                if (!isLive) {
                    await this.putItem(
                        this.notice({
                            threadId,
                            turnId,
                            text: interruptedTurnNotice,
                        }),
                    );
                }
                return {
                    threadId,
                    turnId,
                    isLive,
                    /**
                     * The provider may not have saved any of these before the restart: messages
                     * sent while the turn ran wait in its in-memory queue, and Claude saves its
                     * transcript in the background, so even the message that started the turn can
                     * be lost.
                     */
                    turnMessages: messagesByThread.get(threadId)?.map(({text}) => text) || [],
                };
            });
        },
        /** The item's kind, title, and text as last saved, by the provider's id for it. */
        async findProviderItem({
            threadId,
            providerItemId,
        }: Readonly<{
            threadId: string;
            providerItemId: string;
        }>) {
            const row = await prismaClient.threadItem.findUnique({
                where: {
                    threadId_providerItemId: {
                        threadId,
                        providerItemId,
                    },
                },
                select: {
                    kind: true,
                    title: true,
                    text: true,
                },
            });
            return row
                ? {
                      ...row,
                      kind: assertWrap.isEnumValue(row.kind, ThreadItemKind),
                  }
                : undefined;
        },
        /** An error notice shows in red. */
        notice({
            threadId,
            turnId,
            text,
            isError,
        }: Readonly<{
            threadId: string;
            turnId: string;
            text: string;
            isError?: boolean | undefined;
        }>) {
            return {
                threadId,
                turnId,
                kind: ThreadItemKind.Notice,
                status: isError ? ThreadItemStatus.Failed : ThreadItemStatus.Completed,
                title: '',
                text,
            } satisfies ItemUpdate;
        },
    };
}

export type ThreadStore = ReturnType<typeof createThreadStore>;

/** Shown in a thread whose turn a restart stopped, before it is told to continue. */
export const interruptedTurnNotice =
    'Agent Storm restarted during this turn, so it is continuing the turn.';
