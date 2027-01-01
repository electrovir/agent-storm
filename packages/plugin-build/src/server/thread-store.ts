// cspell:words unarchived unarchiving
import {
    allowedThreadOrigins,
    getMemberAccess,
    isInAudience,
    isOwnedByUser,
    toOwnerAudience,
    type OwnedPluginThreadParams,
    type PluginCallRequest,
    type PluginThread,
    type PluginThreadReference,
    type PluginThreadsTarget,
    type PublicUser,
} from '@agent-storm/common';
import {type PluginServerContext} from '@agent-storm/core/server';
import {assertWrap, check} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    awaitedForEach,
    chunkArray,
    filterMap,
    getObjectTypedKeys,
    getOrSetFromMap,
    omitObjectKeys,
    PromiseQueue,
    removeDuplicates,
    selectFrom,
    type MaybePromise,
    type Overwrite,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {convertDuration, getNowInIsoString} from 'date-vir';
import {
    assertValidShape,
    assertWrapValidShape,
    defineShape,
    enumShape,
    nullableShape,
    parseJsonWithShape,
    pickShape,
    unionShape,
} from 'object-shape-tester';
import {
    AiProvider,
    ApprovalDecision,
    ApprovalKind,
    busyThreadStatuses,
    chatThreadIdShape,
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
    type AuthMethod,
    type buildApi,
    type ChatThreadId,
    type SidebarThread,
    type SidebarThreadId,
    type Thread,
    type ThreadItem,
} from '../build-api.js';
import {splitSearchTerms} from '../util/search-highlight.js';
import {Prisma, type PrismaClient} from './generated/client.js';
import {
    assertPluginLaunchOwner,
    parsePluginLaunch,
    serializePluginLaunch,
    type PluginLaunch,
} from './plugin-launch.js';
import {type ProviderRequestId} from './providers/provider-session.js';
import {type NotifierSidebarThread, type NotifierThread} from './thread-notifications.js';

/**
 * Starts the `providerRequestId` of a question from Agent Storm's `ask_user` tool. Its answer
 * reaches the thread as a new message rather than through a waiting provider, so it stays open
 * across restarts and sessions.
 */
export const askUserRequestIdPrefix = 'agent-storm-ask-user:';

export const firstThreadItemOrder = 0;

/** Leave room for Prisma's other bound parameters under SQLite's limit. */
const sqliteIdBatchSize = 500;

/** Active chats first, then the ones archived along with their thread, ahead of tabs closed earlier. */
const latestChatOrder = [
    {
        deactivatedAt: {
            sort: 'desc',
            nulls: 'first',
        },
    },
    {
        updatedAt: 'desc',
    },
] satisfies Prisma.ThreadOrderByWithRelationInput[];

const pluginThreadReferenceFields = {
    id: true,
    cwd: true,
    origin: true,
} as const;

const pluginThreadReferenceRowsShape = defineShape([
    pickShape(threadShape, pluginThreadReferenceFields),
]);

const pluginThreadRowsShape = defineShape([
    pickShape(threadShape, {
        ...pluginThreadReferenceFields,
        status: true,
    }),
]);

const threadIdRowsShape = defineShape([
    pickShape(threadShape, {
        id: true,
    }),
]);

const sidebarThreadFolderRowsShape = defineShape([
    pickShape(threadShape, {
        cwd: true,
    }),
]);

const threadSummaryRowsShape = defineShape([
    {
        threadId: chatThreadIdShape,
        userMessageCount: 0n,
        lastUserMessageAt: '',
        kind: nullableShape(enumShape(ApprovalKind)),
    },
]);

function toPluginThread({
    id,
    status,
    origin,
}: Readonly<{
    id: string;
    status: string;
    origin: string;
}>) {
    return {
        id: id satisfies string as ChatThreadId,
        status: assertWrap.isEnumValue(status, ThreadStatus),
        origin: assertWrap.isEnumValue(origin, ThreadOrigin),
    };
}

function selectThreadIds(threads: ReadonlyArray<Readonly<{id: string}>>) {
    if (check.isLengthExactly(threads, 1)) {
        return Prisma.sql`SELECT ${threads[0].id} AS "id"`;
    }
    return threads.length
        ? Prisma.sql`SELECT "value" AS "id" FROM json_each(${JSON.stringify(threads.map(({id}) => id))})`
        : undefined;
}

const busyThreadStatusValues = getObjectTypedKeys(busyThreadStatuses).filter(
    (status) => busyThreadStatuses[status],
);

const busyTurnRowsShape = defineShape([
    {
        threadId: chatThreadIdShape,
        turnId: threadItemShape.default.turnId,
        turnMessages: '',
    },
]);

const turnMessagesShape = defineShape(['']);

const shellCommandRowsShape = defineShape([
    pickShape(threadItemShape, {
        id: true,
        title: true,
        text: true,
        status: true,
    }),
]);

const threadAudienceSelect = {
    ownerUserId: true,
    repoPath: true,
    origin: true,
} satisfies Prisma.ThreadSelect;

const threadAuthSelect = {
    provider: true,
    origin: true,
    repoPath: true,
    authMethodId: true,
    customProviderId: true,
} satisfies Prisma.ThreadSelect;

const threadModelSelect = {
    provider: true,
    customProviderId: true,
    model: true,
    effort: true,
    speedTier: true,
    isUltracodeEnabled: true,
} satisfies Prisma.ThreadSelect;

const threadSessionSelect = {
    ...threadAuthSelect,
    ...threadModelSelect,
    cwd: true,
    runtimeMode: true,
    providerSessionId: true,
    pluginLaunch: true,
} satisfies Prisma.ThreadSelect;

const sidebarThreadSelect = {
    id: true,
    createdAt: true,
    updatedAt: true,
    deactivatedAt: true,
    repoPath: true,
    cwd: true,
    worktreeBranch: true,
    title: true,
    isPriority: true,
    ownerUserId: true,
} satisfies Prisma.SidebarThreadSelect;

const sidebarThreadAudienceSelect = {
    ownerUserId: true,
    repoPath: true,
} satisfies Prisma.SidebarThreadSelect;

/** A sidebar thread is visible to whoever may see a `user` origin chat of its owner and repo. */
export function toSidebarAudienceRow({
    ownerUserId,
    repoPath,
}: Readonly<{ownerUserId?: string | null | undefined; repoPath: string}>) {
    return {
        ownerUserId: ownerUserId || null,
        repoPath,
        origin: ThreadOrigin.User,
    };
}

function toSidebarThread({
    createdAt,
    updatedAt,
    deactivatedAt,
    ...row
}: Readonly<Prisma.SidebarThreadGetPayload<{select: typeof sidebarThreadSelect}>>): SidebarThread {
    return {
        ...row,
        id: row.id satisfies string as SidebarThreadId,
        createdAt: createdAt.getTime(),
        updatedAt: updatedAt.getTime(),
        archivedAt: deactivatedAt?.getTime(),
    };
}

const notificationThreadSelect = {
    id: true,
    cwd: true,
    title: true,
    status: true,
    isPriority: true,
    backgroundTaskCount: true,
    origin: true,
    prUrl: true,
    sidebarThreadId: true,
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
    isUltracodeEnabled: true,
    customProviderId: true,
    runtimeMode: true,
    hasUnreadReply: true,
    authMethodId: true,
    deactivatedAt: true,
} satisfies Prisma.ThreadSelect;

const userMessageFilter = {
    kind: ThreadItemKind.UserMessage,
} satisfies Prisma.ThreadItemWhereInput;

function selectThreadWithMessageStats(threadId: Thread['id']) {
    return {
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
                    /** Prisma's count subquery only sees filters inside the relation. */
                    where: {
                        ...userMessageFilter,
                        threadId,
                    },
                },
            },
        },
    } satisfies Prisma.ThreadSelect;
}

const readThreadSelect = omitObjectKeys(threadFieldsSelect, [
    'requests',
]);

type ThreadSummaryRow = Prisma.ThreadGetPayload<{select: typeof readThreadSelect}>;
type ThreadSummaryRequests = Readonly<
    Prisma.ThreadGetPayload<{select: typeof notificationThreadSelect}>['requests']
>;

type ThreadPageRequest = PluginCallRequest<typeof buildApi, 'readThreadItems'>;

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

const itemColumns = Prisma.join(
    getObjectTypedKeys(itemSelect).map((column) => {
        const identifier = Prisma.raw(`"${column}"`);
        return column === 'createdAt' || column === 'updatedAt'
            ? Prisma.sql`CAST(${identifier} AS TEXT) AS ${identifier}`
            : identifier;
    }),
);

const pagedItemRowsShape = defineShape([
    {
        ...threadItemShape.$_schema.properties,
        createdAt: '',
        updatedAt: '',
        imagePaths: '',
        hasEarlierItems: unionShape(0n, null),
    },
]);

/** Prisma treats timezone-less SQLite timestamps as UTC. */
function parseSqliteDateText(value: string) {
    return Date.parse(
        value.replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/, '$1T$2Z'),
    );
}

function readThreadItemTimestamp(value: Date | number | string) {
    if (check.isNumber(value)) {
        return value;
    } else if (!check.isString(value)) {
        return value.getTime();
    }
    const milliseconds = Number(value);
    return value && !Number.isNaN(milliseconds)
        ? Math.trunc(milliseconds)
        : parseSqliteDateText(value);
}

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

const pendingRequestSelection = {
    where: notificationThreadSelect.requests.where,
    orderBy: {
        createdAt: 'asc',
    },
    select: requestSelect,
} satisfies Prisma.Thread$requestsArgs;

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
    SelectFrom<ThreadSummaryRow, {status: true; origin: true}> & {
        requests: ThreadSummaryRequests;
    }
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

/**
 * Prisma types each enum column as its own string union, which the API's enum with the same values
 * doesn't accept without a cast. The `satisfies` keeps the two value sets checked against each
 * other.
 */
function toThreadWithMessageStats(
    {
        createdAt,
        updatedAt,
        deactivatedAt,
        provider,
        status,
        effort,
        runtimeMode,
        origin,
        ...row
    }: Readonly<ThreadSummaryRow>,
    {
        requests,
        userMessageCount,
        lastUserMessageAt,
    }: Readonly<{
        requests: ThreadSummaryRequests;
        userMessageCount: number;
        lastUserMessageAt: number | undefined;
    }>,
): Thread {
    return {
        ...row,
        id: row.id satisfies string as ChatThreadId,
        sidebarThreadId: row.sidebarThreadId satisfies string | null as SidebarThreadId | null,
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
        lastUserMessageAt: lastUserMessageAt ?? createdAt.getTime(),
        createdAt: createdAt.getTime(),
        updatedAt: updatedAt.getTime(),
        archivedAt: deactivatedAt?.getTime(),
    };
}

export function toThread({
    items,
    _count,
    requests,
    ...row
}: Readonly<Prisma.ThreadGetPayload<{select: ReturnType<typeof selectThreadWithMessageStats>}>>) {
    return toThreadWithMessageStats(row, {
        requests,
        userMessageCount: _count.items,
        lastUserMessageAt: items[0]?.createdAt.getTime(),
    });
}

function toThreadAuthDetails<
    Details extends Readonly<Prisma.ThreadGetPayload<{select: typeof threadAuthSelect}>>,
>({provider, origin, ...details}: Details) {
    return {
        ...details,
        origin: assertWrap.isEnumValue(origin, ThreadOrigin),
        provider: assertWrap.isEnumValue(provider, AiProvider),
    };
}

function toThreadSessionDetails({
    provider,
    ...details
}: Readonly<Prisma.ThreadGetPayload<{select: typeof threadSessionSelect}>>) {
    return {
        ...details,
        origin: assertWrap.isEnumValue(details.origin, ThreadOrigin),
        effort: details.effort
            ? assertWrap.isEnumValue(details.effort, ReasoningEffort)
            : undefined,
        speedTier: details.speedTier || undefined,
        runtimeMode: assertWrap.isEnumValue(details.runtimeMode, RuntimeMode),
        provider: assertWrap.isEnumValue(provider, AiProvider),
        pluginLaunch: details.pluginLaunch ? parsePluginLaunch(details.pluginLaunch) : undefined,
    };
}

function groupActiveThreads<
    ThreadRow extends Readonly<{sidebarThreadId?: SidebarThreadId | null | undefined}>,
>(threads: Readonly<Iterable<ThreadRow>>) {
    const groups = Object.groupBy(threads, ({sidebarThreadId}) => {
        return sidebarThreadId ? 'chats' : 'paneThreads';
    });
    return {
        chats: groups.chats || [],
        paneThreads: groups.paneThreads || [],
    };
}

export function toThreadItem({
    id,
    threadId,
    turnId,
    title,
    text,
    order,
    imagePaths,
    kind,
    status,
    createdAt,
    updatedAt,
}: Readonly<
    Overwrite<
        Prisma.ThreadItemGetPayload<{select: typeof itemSelect}>,
        {createdAt: Date | number | string; updatedAt: Date | number | string}
    >
>): ThreadItem {
    const creationTime = readThreadItemTimestamp(createdAt);
    return {
        id,
        threadId: threadId satisfies string as ChatThreadId,
        turnId,
        title,
        text,
        order,
        imagePaths:
            imagePaths === '[]'
                ? []
                : assertWrapValidShape(JSON.parse(imagePaths), storedImagePathsShape),
        kind: assertWrap.isEnumValue(kind, ThreadItemKind),
        status: assertWrap.isEnumValue(status, ThreadItemStatus),
        createdAt: creationTime,
        updatedAt: updatedAt === createdAt ? creationTime : readThreadItemTimestamp(updatedAt),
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
        threadId: row.threadId satisfies string as ChatThreadId,
        kind: assertWrap.isEnumValue(kind, ApprovalKind),
        questions: parsedQuestions,
        createdAt: createdAt.getTime(),
    };
}

/** An item to create, or to replace when one with the same `providerItemId` exists. */
export type ItemUpdate = Readonly<
    SelectFrom<
        ThreadItem,
        {threadId: true; turnId: true; kind: true; status: true; title: true; text: true}
    > &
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
    onThreadOpened,
}: Readonly<{
    prismaClient: PrismaClient;
    onThreadOpened?:
        | ((
              thread: Readonly<
                  SelectFrom<Thread, {repoPath: true; ownerUserId: true; origin: true}>
              >,
          ) => MaybePromise<void>)
        | undefined;
    emit: PluginServerContext<typeof buildApi>['emit'];
    /**
     * The account whose request is being handled, which only sees its own threads. Undefined for
     * the server's own work, which sees every thread.
     */
    findRequestUser: () =>
        | Readonly<SelectFrom<PublicUser, {id: true; role: true; access: true}>>
        | undefined;
}>) {
    const otherAccountMessage = 'That thread belongs to another account.';

    function assertVisibleToRequestUser({
        ownerUserId,
        repoPath,
        origin,
    }: Readonly<Prisma.ThreadGetPayload<{select: typeof threadAudienceSelect}>>) {
        const user = findRequestUser();
        if (
            user &&
            !isInAudience({
                user,
                audience: toOwnerAudience({
                    ownerUserId,
                    repoPath,
                    origin,
                }),
            })
        ) {
            throw new Error(otherAccountMessage);
        }
    }

    /**
     * Mirrors `isInAudience` (owner, allowed origins, and member folders, the last two passed as
     * `restriction`). An empty owner counts as ownerless, which only admins own, so an empty owner
     * is never matched as a user's own and is added for admins.
     */
    function toOwnershipFilter<const Restriction extends object>(
        user: Readonly<NonNullable<ReturnType<typeof findRequestUser>>>,
        restriction: Restriction,
    ) {
        const owned = {
            ...restriction,
            ownerUserId: {
                equals: user.id,
                not: '',
            },
        };
        return isOwnedByUser({
            ownerUserId: undefined,
            user,
        })
            ? {
                  OR: [
                      owned,
                      {
                          ownerUserId: null,
                      },
                      {
                          ownerUserId: '',
                      },
                  ],
              }
            : {
                  /**
                   * Nested so the member's origin and folder restrictions are not overwritten when a
                   * caller spreads this filter beside its own `origin` or `repoPath` keys.
                   */
                  OR: [owned],
              };
    }

    function getThreadVisibilityFilter() {
        const user = findRequestUser();
        if (!user) {
            return {};
        }
        /**
         * Mirrors `isInAudience` (owner, allowed origins, and member folders). An empty owner
         * counts as ownerless, which only admins own, so an empty owner is never matched as a
         * user's own and is added for admins below.
         */
        const access = getMemberAccess(user);
        return toOwnershipFilter(
            user,
            access
                ? {
                      origin: {
                          in: allowedThreadOrigins(access),
                      },
                      repoPath: {
                          in: access.folders,
                      },
                  }
                : {},
        );
    }

    function getSidebarThreadVisibilityFilter(): Prisma.SidebarThreadWhereInput {
        const user = findRequestUser();
        if (!user) {
            return {};
        }
        const access = getMemberAccess(user);
        if (access && !allowedThreadOrigins(access).includes(ThreadOrigin.User)) {
            return {
                id: {
                    in: [],
                },
            };
        }
        return toOwnershipFilter(
            user,
            access
                ? {
                      repoPath: {
                          in: access.folders,
                      },
                  }
                : {},
        );
    }

    async function createThreadSummaryMapper(
        selectedThreadIds: Readonly<Prisma.Sql> | undefined,
        {
            includePendingRequests = false,
        }: Readonly<{includePendingRequests?: boolean | undefined}> = {},
    ) {
        const summaries = selectedThreadIds
            ? await prismaClient.$queryRaw`
                  SELECT "selected"."id" AS "threadId",
                    (
                        SELECT COUNT(*)
                        FROM "ThreadItem"
                        WHERE "kind" = ${userMessageFilter.kind} AND "threadId" = "selected"."id"
                    ) AS "userMessageCount",
                    CAST("latest"."createdAt" AS TEXT) AS "lastUserMessageAt",
                    NULL AS "kind"
                  FROM (${selectedThreadIds}) AS "selected"
                  JOIN "ThreadItem" AS "latest" ON "latest"."rowid" = (
                      SELECT "rowid"
                      FROM "ThreadItem"
                      WHERE "kind" = ${userMessageFilter.kind} AND "threadId" = "selected"."id"
                      ORDER BY "createdAt" DESC
                      LIMIT 1
                  )
                  ${
                      includePendingRequests
                          ? Prisma.sql`UNION ALL
                          SELECT "approval"."threadId", 0, '', "approval"."kind"
                          FROM (${selectedThreadIds}) AS "selected"
                          JOIN "ApprovalRequest" AS "approval"
                            ON "approval"."threadId" = "selected"."id"
                          WHERE "approval"."resolvedAt" IS NULL`
                          : Prisma.empty
                  }
              `
            : [];
        assertValidShape(summaries, threadSummaryRowsShape);
        const messageStatsByThread = new Map<Thread['id'], (typeof summaries)[number]>();
        const requestsByThread = includePendingRequests
            ? new Map<Thread['id'], {kind: ApprovalKind}[]>()
            : undefined;
        summaries.forEach((summary) => {
            if (summary.kind == undefined) {
                messageStatsByThread.set(summary.threadId, summary);
            } else if (requestsByThread) {
                getOrSetFromMap(requestsByThread, summary.threadId, () => []).push({
                    kind: summary.kind,
                });
            }
        });
        return function toListedThread(
            row: Readonly<ThreadSummaryRow>,
            requests: ThreadSummaryRequests = requestsByThread?.get(
                row.id satisfies string as ChatThreadId,
            ) || [],
        ) {
            const stats = messageStatsByThread.get(row.id satisfies string as ChatThreadId);
            return toThreadWithMessageStats(row, {
                requests,
                userMessageCount: Number(stats?.userMessageCount ?? 0n),
                lastUserMessageAt: stats && readThreadItemTimestamp(stats.lastUserMessageAt),
            });
        };
    }

    /**
     * Provider deltas name provider item IDs, while timeline reads use the saved item IDs. The
     * database only gets an item's text once the provider sends the whole item.
     */
    const streamingItems = new Map<
        Thread['id'],
        Readonly<{
            itemIdsByProviderId: Map<string, ThreadItem['id']>;
            textsByItemId: Map<ThreadItem['id'], ThreadItem['text']>;
        }>
    >();
    const itemWriteQueues = new Map<Thread['id'], PromiseQueue>();

    async function findThread(threadId: ChatThreadId) {
        return toThread(
            await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: selectThreadWithMessageStats(threadId),
            }),
        );
    }

    /**
     * Whether the thread exists and isn't archived. A one-column query, unlike `findThread`, for
     * checks that run on every request.
     */
    async function isThreadActive(threadId: ChatThreadId) {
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

    /**
     * Throws when the thread belongs to an account other than the running request's. Passes for a
     * thread that doesn't exist, so the call it guards fails on its own terms.
     */
    async function assertThreadVisible(threadId: string) {
        if (!findRequestUser()) {
            return;
        }
        const [
            thread,
            sidebarThread,
        ] = await Promise.all([
            prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                },
                select: threadAudienceSelect,
            }),
            prismaClient.sidebarThread.findUnique({
                where: {
                    id: threadId,
                },
                select: sidebarThreadAudienceSelect,
            }),
        ]);
        if (thread) {
            assertVisibleToRequestUser(thread);
        }
        if (sidebarThread) {
            assertVisibleToRequestUser(toSidebarAudienceRow(sidebarThread));
        }
    }

    async function updateThread(
        threadId: ChatThreadId,
        data: Readonly<
            SelectFrom<
                Prisma.ThreadUpdateInput,
                {
                    repoPath: true;
                    cwd: true;
                    worktreeBranch: true;
                    provider: true;
                    model: true;
                    speedTier: true;
                    isUltracodeEnabled: true;
                    customProviderId: true;
                    effort: true;
                    runtimeMode: true;
                    title: true;
                    hasCustomTitle: true;
                    status: true;
                    backgroundTaskCount: true;
                    providerSessionId: true;
                    authMethodId: true;
                    updatedAt: true;
                }
            >
        >,
    ) {
        const thread = toThread(
            await prismaClient.thread.update({
                where: {
                    id: threadId,
                },
                data,
                select: selectThreadWithMessageStats(threadId),
            }),
        );
        if (data.repoPath && thread.archivedAt == undefined) {
            await onThreadOpened?.(thread);
        }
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
                select: selectThreadWithMessageStats(threadId),
            }),
        ]);
        if (!changed || !row) {
            throw new Error('The thread to update does not exist.');
        }
        const thread = toThread(row);
        emit('threadChanged', thread);
        return thread;
    }

    async function listPendingRequests(threadId: ChatThreadId) {
        return (
            await prismaClient.approvalRequest.findMany({
                ...pendingRequestSelection,
                where: {
                    ...pendingRequestSelection.where,
                    threadId,
                },
            })
        ).map(toApprovalRequest);
    }

    /**
     * Reads a thread's items after the caller checks visibility. With `itemLimit`, reads at least
     * `itemLimit` items before `beforeOrder`, back to the user message that starts their turn.
     */
    async function readThreadPage({threadId, itemLimit, beforeOrder}: Readonly<ThreadPageRequest>) {
        const beforeFilter =
            beforeOrder == undefined
                ? {}
                : {
                      lt: Math.trunc(beforeOrder),
                  };
        async function readLimitedItems(limit: number) {
            const offset = Math.trunc(limit - 1);
            if (offset < 0) {
                throw new Error('The thread page item limit cannot be negative.');
            }
            const beforeClause =
                beforeFilter.lt == undefined
                    ? Prisma.empty
                    : Prisma.sql`AND "order" < ${beforeFilter.lt}`;
            const rows = await prismaClient.$queryRaw`
                WITH "pageBoundary" AS (
                    SELECT "pageStart"."order", EXISTS (
                        SELECT 1 FROM "ThreadItem"
                        WHERE "threadId" = "pageStart"."threadId"
                          AND "order" < "pageStart"."order"
                    ) AS "hasEarlierItems"
                    FROM "ThreadItem" AS "pageStart"
                    WHERE "pageStart"."threadId" = ${threadId}
                      AND "pageStart"."kind" = ${userMessageFilter.kind}
                      AND "pageStart"."order" <= (
                          SELECT "order"
                          FROM "ThreadItem"
                          WHERE "threadId" = ${threadId}
                          ${beforeClause}
                          ORDER BY "order" DESC
                          LIMIT 1 OFFSET ${offset}
                      )
                    ORDER BY "pageStart"."order" DESC
                    LIMIT 1
                )
                SELECT ${itemColumns},
                    (SELECT "hasEarlierItems" FROM "pageBoundary") AS "hasEarlierItems"
                FROM "ThreadItem"
                WHERE "threadId" = ${threadId}
                  ${beforeClause}
                  AND "order" >= COALESCE((SELECT "order" FROM "pageBoundary"), -9223372036854775808)
                ORDER BY "order" ASC
            `;
            assertValidShape(rows, pagedItemRowsShape);
            return rows;
        }
        const pagedRows = itemLimit ? await readLimitedItems(itemLimit) : undefined;
        const itemRows =
            pagedRows ||
            (await prismaClient.threadItem.findMany({
                where: {
                    threadId,
                    order: beforeFilter,
                },
                orderBy: {
                    order: 'asc',
                },
                select: itemSelect,
            }));
        const streamedTexts = streamingItems.get(threadId)?.textsByItemId;
        return {
            items: itemRows.map((item) => {
                const text = streamedTexts?.get(item.id);
                return toThreadItem(
                    text == undefined
                        ? item
                        : {
                              ...item,
                              text,
                          },
                );
            }),
            hasEarlierItems: !!pagedRows?.[0]?.hasEarlierItems,
        };
    }

    async function findNextOrder(threadId: ChatThreadId) {
        const latest = await prismaClient.threadItem.findFirst({
            where: {
                threadId,
            },
            orderBy: {
                order: 'desc',
            },
            select: {
                order: true,
            },
        });
        return latest ? latest.order + 1 : firstThreadItemOrder;
    }

    /**
     * The newest non-archived thread for each requested folder or origin, in request order. An open
     * request takes precedence over the stored status, which `ask_user` leaves alone.
     */
    async function findNewestThreads(
        target: PluginThreadsTarget,
    ): Promise<(PluginThread | undefined)[]>;
    async function findNewestThreads(
        target: PluginThreadsTarget,
        options: Readonly<{referencesOnly: true}>,
    ): Promise<(PluginThreadReference | undefined)[]>;
    async function findNewestThreads(
        {folders, origin, cwd, origins}: PluginThreadsTarget,
        {referencesOnly}: Readonly<{referencesOnly?: true | undefined}> = {},
    ) {
        const {values, targetColumn, filter} = folders
            ? {
                  values: folders,
                  targetColumn: Prisma.sql`"candidate"."cwd"`,
                  filter: Prisma.sql`"candidate"."origin" = ${origin}`,
              }
            : {
                  values: origins,
                  targetColumn: Prisma.sql`"candidate"."origin"`,
                  filter: Prisma.sql`"candidate"."cwd" = ${cwd}`,
              };
        if (!values.length) {
            return [];
        }
        /** Creation-time ties follow the scan order of `Thread_deactivatedAt_updatedAt_idx`. */
        const rows = await prismaClient.$queryRaw`
            SELECT "Thread"."id", "Thread"."cwd",
                ${
                    referencesOnly
                        ? Prisma.empty
                        : Prisma.sql`CASE WHEN EXISTS (
                        SELECT 1
                        FROM "ApprovalRequest"
                        WHERE "threadId" = "Thread"."id" AND "resolvedAt" IS NULL
                    ) THEN ${ThreadStatus.NeedsApproval} ELSE "Thread"."status" END AS "status",`
                }
                "Thread"."origin"
            FROM json_each(${JSON.stringify(removeDuplicates(values))}) AS "targets"
            JOIN "Thread" ON "Thread"."rowid" = (
                SELECT "candidate"."rowid"
                FROM "Thread" AS "candidate"
                WHERE "candidate"."deactivatedAt" IS NULL
                    AND ${filter}
                    AND ${targetColumn} = "targets"."value"
                ORDER BY "candidate"."createdAt" DESC, "candidate"."updatedAt", "candidate"."rowid"
                LIMIT 1
            )
        `;
        assertValidShape(
            rows,
            referencesOnly ? pluginThreadReferenceRowsShape : pluginThreadRowsShape,
        );
        /** Filled in place to skip an intermediate entries array per call. */
        const newestByTarget = new Map<string, PluginThreadReference>();
        rows.forEach(({cwd, ...thread}) => {
            newestByTarget.set(folders ? cwd : thread.origin, thread);
        });
        return values.map((value) => newestByTarget.get(value));
    }

    return {
        findThread,
        async readPluginThread(this: void, threadId: Thread['id']) {
            const thread = await prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    id: true,
                    status: true,
                    origin: true,
                },
            });
            return thread ? toPluginThread(thread) : undefined;
        },
        async readOwnedPluginThread(
            this: void,
            {threadId, pluginId, ownerId}: OwnedPluginThreadParams,
        ) {
            const thread = await prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                },
                select: {
                    id: true,
                    updatedAt: true,
                    deactivatedAt: true,
                    status: true,
                    origin: true,
                    worktreeBranch: true,
                    pluginLaunch: true,
                },
            });
            assertPluginLaunchOwner({
                threadId,
                pluginLaunch: thread?.pluginLaunch
                    ? parsePluginLaunch(thread.pluginLaunch)
                    : undefined,
                pluginId,
                ownerId,
            });
            if (!thread || thread.deactivatedAt) {
                return undefined;
            }
            return {
                ...toPluginThread(thread),
                updatedAt: thread.updatedAt.getTime(),
                worktreeBranch: thread.worktreeBranch || undefined,
            };
        },
        async readThreadStatus(threadId: ChatThreadId) {
            const row = await prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                },
                select: {
                    status: true,
                    deactivatedAt: true,
                },
            });
            if (!row) {
                throw new Error(`Thread ${threadId} does not exist.`);
            } else if (row.deactivatedAt) {
                throw new Error('This chat has been archived.');
            } else {
                return assertWrap.isEnumValue(row.status, ThreadStatus);
            }
        },
        async hasRunningWork(threadId: ChatThreadId) {
            const {status, backgroundTaskCount} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    status: true,
                    backgroundTaskCount: true,
                },
            });
            return (
                busyThreadStatuses[assertWrap.isEnumValue(status, ThreadStatus)] ||
                !!backgroundTaskCount
            );
        },
        async readThreadUpdatedAt(threadId: ChatThreadId) {
            const {updatedAt} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                },
                select: {
                    updatedAt: true,
                },
            });
            return updatedAt;
        },
        isThreadActive,
        assertThreadVisible,
        updateThread,
        findNewestThreads,
        /** Each visible sidebar checkout once, ordered by its latest thread update. */
        async listRecentSidebarThreadFolders(limit: number) {
            const rows = await prismaClient.sidebarThread.groupBy({
                by: [
                    'cwd',
                ],
                where: {
                    deactivatedAt: null,
                    ...getSidebarThreadVisibilityFilter(),
                },
                orderBy: {
                    _max: {
                        updatedAt: 'desc',
                    },
                },
                take: limit,
            });
            return rows.map(({cwd}) => cwd);
        },
        async hasSidebarThreadInFolder(cwd: string) {
            return !!(await prismaClient.sidebarThread.findFirst({
                where: {
                    deactivatedAt: null,
                    cwd,
                },
                select: {
                    id: true,
                },
            }));
        },
        /** Which of `folders` have a sidebar thread. Archived threads from any account count. */
        async findFoldersWithSidebarThreads(this: void, folders: ReadonlyArray<string>) {
            if (!folders.length) {
                return new Set<string>();
            }
            const rows = await prismaClient.$queryRaw`
                SELECT DISTINCT "cwd"
                FROM "SidebarThread"
                WHERE "cwd" IN (
                    SELECT "value" FROM json_each(${JSON.stringify(folders)})
                )
            `;
            assertValidShape(rows, sidebarThreadFolderRowsShape);
            return new Set(rows.map(({cwd}) => cwd));
        },
        async listActiveRepoAudiences() {
            const [
                threadRows,
                sidebarRows,
            ] = await Promise.all([
                prismaClient.thread.groupBy({
                    by: getObjectTypedKeys(threadAudienceSelect),
                    where: {
                        deactivatedAt: null,
                        ...getThreadVisibilityFilter(),
                    },
                }),
                prismaClient.sidebarThread.groupBy({
                    by: getObjectTypedKeys(sidebarThreadAudienceSelect),
                    where: {
                        deactivatedAt: null,
                        ...getSidebarThreadVisibilityFilter(),
                    },
                }),
            ]);
            return [
                ...threadRows.map(toOwnerAudience),
                ...sidebarRows.map((row) => toOwnerAudience(toSidebarAudienceRow(row))),
            ];
        },
        /** Every account's sidebar threads and chats in the repo, archived ones included. */
        async listRepoThreads(repoPath: string) {
            const [
                sidebarThreads,
                threads,
            ] = await Promise.all([
                prismaClient.sidebarThread.findMany({
                    where: {
                        repoPath,
                    },
                    select: {
                        id: true,
                        cwd: true,
                        updatedAt: true,
                        deactivatedAt: true,
                    },
                }),
                prismaClient.thread.findMany({
                    where: {
                        repoPath,
                    },
                    select: {
                        id: true,
                        cwd: true,
                        updatedAt: true,
                        deactivatedAt: true,
                    },
                }),
            ]);
            return {
                sidebarThreads: sidebarThreads.map((sidebarThread) => {
                    return {
                        ...sidebarThread,
                        id: sidebarThread.id satisfies string as SidebarThreadId,
                    };
                }),
                threads: threads.map((thread) => {
                    return {
                        ...thread,
                        id: thread.id satisfies string as ChatThreadId,
                    };
                }),
            };
        },
        /** A repo's active sidebar threads, and its active chats outside any of them. */
        async listActiveRepoThreads(repoPath: string) {
            const [
                sidebarThreads,
                standaloneThreads,
            ] = await Promise.all([
                prismaClient.sidebarThread.findMany({
                    where: {
                        deactivatedAt: null,
                        repoPath,
                        ...getSidebarThreadVisibilityFilter(),
                    },
                    select: {
                        id: true,
                    },
                }),
                prismaClient.thread.findMany({
                    where: {
                        deactivatedAt: null,
                        repoPath,
                        sidebarThreadId: null,
                        ...getThreadVisibilityFilter(),
                    },
                    select: {
                        id: true,
                    },
                }),
            ]);
            return {
                sidebarThreads: sidebarThreads.map(({id}) => {
                    return {
                        id: id satisfies string as SidebarThreadId,
                    };
                }),
                standaloneThreads: standaloneThreads.map(({id}) => {
                    return {
                        id: id satisfies string as ChatThreadId,
                    };
                }),
            };
        },
        async listActiveThreadGroups(this: void) {
            const [
                sidebarRows,
                chatRows,
            ] = await Promise.all([
                prismaClient.sidebarThread.findMany({
                    where: {
                        deactivatedAt: null,
                        ...getSidebarThreadVisibilityFilter(),
                    },
                    select: sidebarThreadSelect,
                }),
                prismaClient.thread.findMany({
                    where: {
                        deactivatedAt: null,
                        ...getThreadVisibilityFilter(),
                    },
                    orderBy: {
                        updatedAt: 'desc',
                    },
                    select: readThreadSelect,
                }),
            ]);
            /** Messages bump the timestamp on their chat row. */
            const latestChatUpdates = new Map<
                (typeof sidebarRows)[number]['id'],
                (typeof chatRows)[number]['updatedAt']
            >();
            chatRows.forEach(({sidebarThreadId, updatedAt}) => {
                if (sidebarThreadId != undefined && !latestChatUpdates.has(sidebarThreadId)) {
                    latestChatUpdates.set(sidebarThreadId, updatedAt);
                }
            });
            const threads = sidebarRows
                .map((row) => {
                    return toSidebarThread({
                        ...row,
                        updatedAt: latestChatUpdates.get(row.id) || row.updatedAt,
                    });
                })
                .toSorted((first, second) => second.updatedAt - first.updatedAt);
            const selectedThreadIds = selectThreadIds(chatRows);
            if (!selectedThreadIds) {
                return {
                    threads,
                    chats: [],
                    paneThreads: [],
                };
            }
            const toListedThread = await createThreadSummaryMapper(selectedThreadIds, {
                includePendingRequests: true,
            });
            /** Lazy, so grouping doesn't wait on a second full array of every listed thread. */
            function* summaries() {
                for (const row of chatRows) {
                    yield toListedThread(row);
                }
            }
            return {
                threads,
                ...groupActiveThreads(summaries()),
            };
        },
        async listNotificationThreads() {
            const rows = await prismaClient.thread.findMany({
                where: {
                    deactivatedAt: null,
                    ...getThreadVisibilityFilter(),
                },
                orderBy: {
                    updatedAt: 'desc',
                },
                select: notificationThreadSelect,
            });
            return rows.map((row) => {
                return {
                    ...omitObjectKeys(row, [
                        'requests',
                        'status',
                        'origin',
                    ]),
                    ...toThreadNotificationState(row),
                    id: row.id satisfies string as ChatThreadId,
                    sidebarThreadId: row.sidebarThreadId satisfies
                        | string
                        | null as SidebarThreadId | null,
                } satisfies NotifierThread;
            });
        },
        async listNotificationSidebarThreads() {
            const rows = await prismaClient.sidebarThread.findMany({
                where: {
                    deactivatedAt: null,
                    ...getSidebarThreadVisibilityFilter(),
                },
                select: {
                    id: true,
                    title: true,
                    isPriority: true,
                    ownerUserId: true,
                } satisfies Record<keyof NotifierSidebarThread, true>,
            });
            return rows.map((row) => {
                return {
                    ...row,
                    id: row.id satisfies string as SidebarThreadId,
                };
            });
        },
        async listThreadsForDeletedFolderCheck() {
            const [
                sidebarRows,
                standaloneRows,
            ] = await Promise.all([
                prismaClient.sidebarThread.findMany({
                    where: {
                        deactivatedAt: null,
                        worktreeBranch: {
                            not: '',
                        },
                    },
                    orderBy: {
                        updatedAt: 'desc',
                    },
                    select: {
                        id: true,
                        cwd: true,
                    },
                }),
                prismaClient.thread.findMany({
                    where: {
                        deactivatedAt: null,
                        sidebarThreadId: null,
                    },
                    orderBy: {
                        updatedAt: 'desc',
                    },
                    select: {
                        id: true,
                        cwd: true,
                    },
                }),
            ]);
            return {
                sidebarThreads: sidebarRows.map((row) => {
                    return {
                        ...row,
                        id: row.id satisfies string as SidebarThreadId,
                    };
                }),
                standaloneThreads: standaloneRows.map((row) => {
                    return {
                        ...row,
                        id: row.id satisfies string as ChatThreadId,
                    };
                }),
            };
        },
        async createSidebarThread(
            data: Readonly<
                SelectFrom<
                    SidebarThread,
                    {
                        id: true;
                        repoPath: true;
                        title: true;
                    }
                > &
                    PartialWithUndefined<
                        SelectFrom<
                            SidebarThread,
                            {
                                cwd: true;
                                worktreeBranch: true;
                                isPriority: true;
                                ownerUserId: true;
                            }
                        > & {
                            hasCustomTitle: boolean;
                        }
                    >
            >,
        ) {
            const sidebarThread = toSidebarThread(
                await prismaClient.sidebarThread.create({
                    data: {
                        id: data.id,
                        repoPath: data.repoPath,
                        cwd: data.cwd || data.repoPath,
                        worktreeBranch: data.worktreeBranch || null,
                        title: data.title,
                        hasCustomTitle: !!data.hasCustomTitle,
                        isPriority: !!data.isPriority,
                        ownerUserId: data.ownerUserId || null,
                    },
                    select: sidebarThreadSelect,
                }),
            );
            await onThreadOpened?.(toSidebarAudienceRow(sidebarThread));
            emit('sidebarThreadChanged', sidebarThread);
            return sidebarThread;
        },
        async findSidebarThread(sidebarThreadId: SidebarThreadId) {
            const row = await prismaClient.sidebarThread.findUniqueOrThrow({
                where: {
                    id: sidebarThreadId,
                },
                select: sidebarThreadSelect,
            });
            assertVisibleToRequestUser(toSidebarAudienceRow(row));
            return toSidebarThread(row);
        },
        async findSidebarThreadIfExists(sidebarThreadId: SidebarThreadId) {
            const row = await prismaClient.sidebarThread.findUnique({
                where: {
                    id: sidebarThreadId,
                    deactivatedAt: null,
                },
                select: sidebarThreadSelect,
            });
            if (!row) {
                return undefined;
            }
            assertVisibleToRequestUser(toSidebarAudienceRow(row));
            return toSidebarThread(row);
        },
        async updateSidebarThread(
            sidebarThreadId: SidebarThreadId,
            data: Readonly<
                SelectFrom<
                    Prisma.SidebarThreadUpdateInput,
                    {
                        repoPath: true;
                        cwd: true;
                        worktreeBranch: true;
                        title: true;
                        hasCustomTitle: true;
                        updatedAt: true;
                    }
                >
            >,
        ) {
            const sidebarThread = toSidebarThread(
                await prismaClient.sidebarThread.update({
                    where: {
                        id: sidebarThreadId,
                    },
                    data,
                    select: sidebarThreadSelect,
                }),
            );
            if (data.repoPath && sidebarThread.archivedAt == undefined) {
                await onThreadOpened?.(toSidebarAudienceRow(sidebarThread));
            }
            emit('sidebarThreadChanged', sidebarThread);
            return sidebarThread;
        },
        async setSidebarThreadPriority(sidebarThreadId: SidebarThreadId, isPriority: boolean) {
            const [
                changed,
                row,
            ] = await prismaClient.$transaction([
                prismaClient.$executeRaw`
                    UPDATE "SidebarThread"
                    SET "isPriority" = ${isPriority}
                    WHERE "id" = ${sidebarThreadId}
                `,
                prismaClient.sidebarThread.findUnique({
                    where: {
                        id: sidebarThreadId,
                    },
                    select: sidebarThreadSelect,
                }),
            ]);
            if (!changed || !row) {
                throw new Error('The thread to update does not exist.');
            }
            const sidebarThread = toSidebarThread(row);
            emit('sidebarThreadChanged', sidebarThread);
            return sidebarThread;
        },
        async setSidebarThreadGeneratedTitle({
            sidebarThreadId,
            title,
        }: Readonly<{sidebarThreadId: SidebarThreadId; title: string}>) {
            const {count} = await prismaClient.sidebarThread.updateMany({
                where: {
                    id: sidebarThreadId,
                    deactivatedAt: null,
                    hasCustomTitle: false,
                },
                data: {
                    title,
                    hasCustomTitle: true,
                },
            });
            if (!count) {
                const saved = await prismaClient.sidebarThread.findUniqueOrThrow({
                    where: {
                        id: sidebarThreadId,
                        deactivatedAt: null,
                    },
                    select: {
                        title: true,
                    },
                });
                return saved.title;
            }
            const sidebarThread = toSidebarThread(
                await prismaClient.sidebarThread.findUniqueOrThrow({
                    where: {
                        id: sidebarThreadId,
                    },
                    select: sidebarThreadSelect,
                }),
            );
            emit('sidebarThreadChanged', sidebarThread);
            return sidebarThread.title;
        },
        async findSidebarThreadTitleDetails(sidebarThreadId: SidebarThreadId) {
            const details = await prismaClient.sidebarThread.findUnique({
                where: {
                    id: sidebarThreadId,
                    deactivatedAt: null,
                },
                select: {
                    id: true,
                    title: true,
                    hasCustomTitle: true,
                    cwd: true,
                    worktreeBranch: true,
                },
            });
            return (
                details && {
                    ...details,
                    id: details.id satisfies string as SidebarThreadId,
                }
            );
        },
        async createThread(
            data: Readonly<
                SelectFrom<
                    Thread,
                    {
                        id: true;
                        repoPath: true;
                        provider: true;
                        model: true;
                        effort: true;
                        speedTier: true;
                        runtimeMode: true;
                        title: true;
                    }
                > &
                    PartialWithUndefined<
                        SelectFrom<
                            Thread,
                            {
                                cwd: true;
                                worktreeBranch: true;
                                origin: true;
                                prUrl: true;
                                sidebarThreadId: true;
                                isPriority: true;
                                authMethodId: true;
                                ownerUserId: true;
                                isUltracodeEnabled: true;
                                customProviderId: true;
                            }
                        > & {
                            hasCustomTitle: boolean;
                            pluginLaunch: PluginLaunch;
                            /** The provider's id for a conversation the thread resumes. */
                            providerSessionId: string;
                        }
                    >
            >,
        ) {
            const thread = toThread(
                await prismaClient.thread.create({
                    data: {
                        ...data,
                        effort: data.effort || null,
                        speedTier: data.speedTier || null,
                        isUltracodeEnabled: !!data.isUltracodeEnabled,
                        customProviderId: data.customProviderId || null,
                        cwd: data.cwd || data.repoPath,
                        worktreeBranch: data.worktreeBranch || null,
                        origin: data.origin || ThreadOrigin.User,
                        prUrl: data.prUrl || null,
                        sidebarThreadId: data.sidebarThreadId || null,
                        authMethodId: data.authMethodId || null,
                        ownerUserId: data.ownerUserId || null,
                        providerSessionId: data.providerSessionId || null,
                        pluginLaunch: data.pluginLaunch
                            ? serializePluginLaunch(data.pluginLaunch)
                            : null,
                        hasCustomTitle: !!data.hasCustomTitle,
                        isPriority: !!data.isPriority,
                        status: ThreadStatus.Idle,
                    },
                    select: selectThreadWithMessageStats(data.id),
                }),
            );
            await onThreadOpened?.(thread);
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
        }: Readonly<{threadId: ChatThreadId; title: string; isFinal: boolean}>) {
            const {count} = await prismaClient.thread.updateMany({
                where: {
                    id: threadId,
                    deactivatedAt: null,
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
            if (!count) {
                const saved = await prismaClient.thread.findUniqueOrThrow({
                    where: {
                        id: threadId,
                        deactivatedAt: null,
                    },
                    select: {
                        title: true,
                    },
                });
                return saved.title;
            }
            const thread = await findThread(threadId);
            emit('threadChanged', thread);
            return thread.title;
        },
        /**
         * Rewrites each thread's `pluginLaunch` that an older version saved with the plugin's
         * variables in it, archived threads included.
         */
        async removePluginLaunchEnv() {
            const threads = await prismaClient.thread.findMany({
                where: {
                    pluginLaunch: {
                        contains: '"env"',
                    },
                },
                select: {
                    id: true,
                    pluginLaunch: true,
                },
            });
            await awaitedForEach(threads, async ({id, pluginLaunch}) => {
                if (!pluginLaunch) {
                    return;
                }
                /**
                 * Prisma's `@updatedAt` would move every rewritten thread to the top of the
                 * sidebar.
                 */
                await prismaClient.$executeRaw`
                    UPDATE "Thread"
                    SET "pluginLaunch" = ${serializePluginLaunch(parsePluginLaunch(pluginLaunch))}
                    WHERE "id" = ${id}
                `;
            });
        },
        /** Same as `BuildServerExports['renamePluginThreadOwner']`. */
        async renamePluginThreadOwner(
            this: void,
            {
                pluginId,
                from,
                to,
            }: Readonly<{
                pluginId: string;
                from: string;
                to: string;
            }>,
        ) {
            /** Prisma's `@updatedAt` would move every rewritten thread to the top of the sidebar. */
            await prismaClient.$executeRaw`
                UPDATE "Thread"
                SET "pluginLaunch" = json_set("pluginLaunch", '$.ownerId', ${to})
                WHERE json_extract("pluginLaunch", '$.pluginId') = ${pluginId}
                AND json_extract("pluginLaunch", '$.ownerId') = ${from}
            `;
        },
        /** Whether a plugin started the thread to run with nobody there to answer its requests. */
        async isThreadUnattended(threadId: ChatThreadId) {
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
            threadId: ChatThreadId;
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
            if (!pluginLaunch) {
                return;
            }
            const nextLaunch = serializePluginLaunch({
                ...parsePluginLaunch(pluginLaunch),
                isUnattended,
            });
            if (nextLaunch === pluginLaunch) {
                return;
            }
            await prismaClient.thread.update({
                where: {
                    id: threadId,
                },
                data: {
                    pluginLaunch: nextLaunch,
                },
                select: {
                    id: true,
                },
            });
        },
        async readProviderSessionId(threadId: ChatThreadId) {
            const {providerSessionId} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    providerSessionId: true,
                },
            });
            return providerSessionId || undefined;
        },
        async findAuthDetails(threadId: ChatThreadId) {
            const details = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    ...threadAuthSelect,
                    processAuthKey: true,
                },
            });
            return toThreadAuthDetails(details);
        },
        async findUsageDetails(threadId: ChatThreadId) {
            const details = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    ...threadAuthSelect,
                    processAuthKey: true,
                    cwd: true,
                    prUrl: true,
                    title: true,
                    sidebarThread: {
                        select: {
                            title: true,
                        },
                    },
                },
            });
            return toThreadAuthDetails(details);
        },
        async findPluginContinuationDetails(threadId: ChatThreadId) {
            const row = await prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    provider: true,
                    customProviderId: true,
                    authMethodId: true,
                    runtimeMode: true,
                },
            });
            return row
                ? {
                      ...row,
                      provider: assertWrap.isEnumValue(row.provider, AiProvider),
                      runtimeMode: assertWrap.isEnumValue(row.runtimeMode, RuntimeMode),
                  }
                : undefined;
        },
        async findProviderFolder(threadId: ChatThreadId) {
            const {cwd, provider} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    cwd: true,
                    provider: true,
                },
            });
            return {
                folder: cwd,
                provider: assertWrap.isEnumValue(provider, AiProvider),
            };
        },
        async findModelDetails(threadId: ChatThreadId) {
            const {provider, effort, status, ...details} =
                await prismaClient.thread.findUniqueOrThrow({
                    where: {
                        id: threadId,
                        deactivatedAt: null,
                    },
                    select: {
                        ...threadModelSelect,
                        status: true,
                    },
                });
            return {
                ...details,
                provider: assertWrap.isEnumValue(provider, AiProvider),
                effort: effort ? assertWrap.isEnumValue(effort, ReasoningEffort) : undefined,
                status: assertWrap.isEnumValue(status, ThreadStatus),
            };
        },
        async findShellDetails(threadId: ChatThreadId) {
            const {cwd, status} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    cwd: true,
                    status: true,
                },
            });
            return {
                cwd,
                status: assertWrap.isEnumValue(status, ThreadStatus),
            };
        },
        /** What starting the thread's provider needs. */
        async findSessionDetails(threadId: ChatThreadId) {
            return toThreadSessionDetails(
                await prismaClient.thread.findUniqueOrThrow({
                    where: {
                        id: threadId,
                        deactivatedAt: null,
                    },
                    select: threadSessionSelect,
                }),
            );
        },
        async findForkDetails(threadId: ChatThreadId) {
            const {sidebarThreadId, ...details} = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    ...threadSessionSelect,
                    sidebarThreadId: true,
                },
            });
            return {
                ...toThreadSessionDetails(details),
                sidebarThreadId: sidebarThreadId satisfies string | null as SidebarThreadId | null,
            };
        },
        async findTitleDetails(threadId: ChatThreadId) {
            const details = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    ...threadAuthSelect,
                    title: true,
                    hasCustomTitle: true,
                    cwd: true,
                    model: true,
                    sidebarThreadId: true,
                },
            });
            return {
                ...toThreadAuthDetails(details),
                sidebarThreadId: details.sidebarThreadId satisfies
                    | string
                    | null as SidebarThreadId | null,
            };
        },
        /** The sidebar thread's active AI chat ids, optionally restricted to `cwd`. */
        async listActiveChatIds({
            sidebarThreadId,
            cwd,
        }: Readonly<{
            sidebarThreadId: SidebarThreadId;
            cwd?: string | undefined;
        }>) {
            const chats = await prismaClient.thread.findMany({
                where: {
                    sidebarThreadId,
                    ...(cwd
                        ? {
                              cwd,
                          }
                        : {}),
                    deactivatedAt: null,
                },
                select: {
                    id: true,
                },
            });
            return chats.map(({id}) => id satisfies string as ChatThreadId);
        },
        /** `threadId` takes a sidebar thread id or a chat id. */
        async findWorktreeDetails(threadId: ChatThreadId | SidebarThreadId) {
            const sidebarThread = await prismaClient.sidebarThread.findUnique({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    cwd: true,
                    worktreeBranch: true,
                },
            });
            if (sidebarThread) {
                return sidebarThread;
            }
            return await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                    deactivatedAt: null,
                },
                select: {
                    cwd: true,
                    worktreeBranch: true,
                },
            });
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
            await prismaClient.$executeRaw`
                UPDATE "SidebarThread"
                SET "ownerUserId" = ${ownerUserId}
                WHERE "ownerUserId" IS NULL
            `;
        },
        /** Every thread's origin, archived threads included. */
        async listThreadOrigins() {
            const rows = await prismaClient.thread.findMany({
                select: {
                    id: true,
                    origin: true,
                },
            });
            return rows.map(({id, origin}) => {
                return {
                    id,
                    origin: assertWrap.isEnumValue(origin, ThreadOrigin),
                };
            });
        },
        /** Every thread's owner, archived threads included. */
        async listThreadOwners() {
            return await prismaClient.thread.findMany({
                select: {
                    id: true,
                    ...threadAudienceSelect,
                },
            });
        },
        async listSidebarThreadOwners() {
            return await prismaClient.sidebarThread.findMany({
                select: {
                    id: true,
                    ...sidebarThreadAudienceSelect,
                },
            });
        },
        async listArchivedThreads({
            searchQuery,
            folder,
            afterThreadId,
        }: Readonly<(typeof buildApi.calls.listArchivedThreads.requestShape)['runtimeType']>) {
            const pageSize = 50;
            const searchTerms = splitSearchTerms(searchQuery);
            const rows = await prismaClient.sidebarThread.findMany({
                where: {
                    deactivatedAt: {
                        not: null,
                    },
                    ...getSidebarThreadVisibilityFilter(),
                    ...(folder
                        ? {
                              repoPath: folder,
                          }
                        : {}),
                    /** SQLite's `LIKE`, which `contains` becomes, ignores ASCII case. */
                    AND: searchTerms.map((term) => {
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
                    ...sidebarThreadSelect,
                    keywords: searchTerms.length > 0,
                    chats: {
                        orderBy: latestChatOrder,
                        take: 1,
                        select: {
                            id: true,
                        },
                    },
                },
            });
            const page = rows.slice(0, pageSize);
            return {
                threads: page.map(({keywords, chats, ...row}) => {
                    return {
                        thread: toSidebarThread(row),
                        previewChatId: chats[0]?.id satisfies string | undefined as
                            | ChatThreadId
                            | undefined,
                        matchedKeywords: keywords
                            ? keywords.split('\n').filter((keyword) => {
                                  const lowerKeyword = keyword.toLowerCase();
                                  return searchTerms.some((term) => lowerKeyword.includes(term));
                              })
                            : [],
                    };
                }),
                hasMore: rows.length > pageSize,
            };
        },
        /**
         * Replaces the words the archived threads search matches the thread by, which nothing else
         * shows. `threadId` takes a sidebar thread id or a chat id, and a chat's words go to its
         * sidebar thread.
         */
        async setThreadKeywords({
            threadId,
            keywords,
        }: Readonly<{
            threadId: ChatThreadId;
            keywords: ReadonlyArray<string>;
        }>) {
            const storedKeywords = removeDuplicates(
                keywords.map((keyword) => keyword.replaceAll(/\s+/g, ' ').trim()).filter(Boolean),
                (keyword) => keyword.toLowerCase(),
            );
            const chat = await prismaClient.thread.findUnique({
                where: {
                    id: threadId,
                },
                select: {
                    sidebarThreadId: true,
                },
            });
            const sidebarThreadId = chat?.sidebarThreadId || threadId;
            /** Prisma's `@updatedAt` would move the repo in the sidebar's activity sort. */
            const sidebarChanged = await prismaClient.$executeRaw`
                UPDATE "SidebarThread"
                SET "keywords" = ${storedKeywords.join('\n')}
                WHERE "id" = ${sidebarThreadId}
            `;
            if (!sidebarChanged) {
                throw new Error(
                    'This thread is not listed in the sidebar, so keywords on it would never be searched.',
                );
            }
            return storedKeywords;
        },
        async findArchivedThread(threadId: ChatThreadId) {
            return toThread(
                await prismaClient.thread.findUniqueOrThrow({
                    where: {
                        id: threadId,
                        deactivatedAt: {
                            not: null,
                        },
                    },
                    select: selectThreadWithMessageStats(threadId),
                }),
            );
        },
        async findArchivedSidebarThread(sidebarThreadId: SidebarThreadId) {
            const row = await prismaClient.sidebarThread.findUniqueOrThrow({
                where: {
                    id: sidebarThreadId,
                    deactivatedAt: {
                        not: null,
                    },
                },
                select: sidebarThreadSelect,
            });
            return toSidebarThread(row);
        },
        async unarchiveSidebarThread({
            sidebarThreadId,
            cwd,
        }: Readonly<{
            sidebarThreadId: SidebarThreadId;
            cwd: string | undefined;
        }>) {
            /**
             * Matched in SQL against `SidebarThread.deactivatedAt` before clearing it so raw ISO
             * strings and Prisma Date timestamps always compare identically.
             */
            const chatsToRestore = await prismaClient.$queryRaw`
                SELECT "id"
                FROM "Thread"
                WHERE "sidebarThreadId" = ${sidebarThreadId}
                    AND "deactivatedAt" IS NOT NULL
                    AND "deactivatedAt" = (
                        SELECT "deactivatedAt"
                        FROM "SidebarThread"
                        WHERE "id" = ${sidebarThreadId}
                    )
            `;
            assertValidShape(chatsToRestore, threadIdRowsShape);
            const restoredFields = {
                deactivatedAt: null,
                ...(cwd
                    ? {
                          cwd,
                      }
                    : {}),
            };
            /** One transaction, since a half restored thread can't be unarchived again. */
            const [
                sidebarRow,
            ] = await prismaClient.$transaction([
                prismaClient.sidebarThread.update({
                    where: {
                        id: sidebarThreadId,
                    },
                    data: restoredFields,
                    select: sidebarThreadSelect,
                }),
                prismaClient.thread.updateMany({
                    where: {
                        id: {
                            in: chatsToRestore.map(({id}) => id),
                        },
                    },
                    data: restoredFields,
                }),
            ]);
            const sidebarThread = toSidebarThread(sidebarRow);
            const restoredChats = await awaitedBlockingMap(chatsToRestore, async ({id}) => {
                const chat = toThread(
                    await prismaClient.thread.findUniqueOrThrow({
                        where: {
                            id,
                        },
                        select: selectThreadWithMessageStats(id),
                    }),
                );
                emit('threadChanged', chat);
                return chat;
            });
            await onThreadOpened?.(toSidebarAudienceRow(sidebarThread));
            emit('sidebarThreadChanged', sidebarThread);
            return {
                sidebarThread,
                chats: restoredChats,
            };
        },
        async archiveSidebarThread(sidebarThreadId: SidebarThreadId) {
            const archivedAtIso = getNowInIsoString();
            const activeChats = await prismaClient.thread.findMany({
                where: {
                    sidebarThreadId,
                    deactivatedAt: null,
                },
                select: {
                    id: true,
                },
            });
            const activeChatIds = activeChats.map(({id}) => id satisfies string as ChatThreadId);
            /** Prisma's `@updatedAt` would move the repo in the sidebar's activity sort. */
            const [
                changed,
            ] = await prismaClient.$transaction([
                prismaClient.$executeRaw`
                    UPDATE "SidebarThread"
                    SET "deactivatedAt" = ${archivedAtIso}
                    WHERE "id" = ${sidebarThreadId} AND "deactivatedAt" IS NULL
                `,
                prismaClient.$executeRaw`
                    UPDATE "Thread"
                    SET "deactivatedAt" = ${archivedAtIso}
                    WHERE "sidebarThreadId" = ${sidebarThreadId} AND "deactivatedAt" IS NULL
                `,
            ]);
            if (!changed) {
                /**
                 * Already archived, such as by the deleted-folder sweep racing a click. Its chats
                 * keep the first archive's timestamp, which `unarchiveSidebarThread` matches.
                 */
                const exists = await prismaClient.sidebarThread.findUnique({
                    where: {
                        id: sidebarThreadId,
                    },
                    select: {
                        id: true,
                    },
                });
                if (!exists) {
                    throw new Error('The thread to archive does not exist.');
                }
                return [];
            }
            emit('sidebarThreadArchived', {
                sidebarThreadId,
            });
            activeChatIds.forEach((chatId) => {
                emit('threadArchived', {
                    threadId: chatId satisfies string as ChatThreadId,
                });
            });
            return activeChatIds;
        },
        async archiveThread(threadId: ChatThreadId) {
            /** Prisma's `@updatedAt` would move the repo in the sidebar's activity sort. */
            const changed = await prismaClient.$executeRaw`
                UPDATE "Thread"
                SET "deactivatedAt" = ${getNowInIsoString()}
                WHERE "id" = ${threadId} AND "deactivatedAt" IS NULL
            `;
            if (!changed) {
                const exists = await prismaClient.thread.findUnique({
                    where: {
                        id: threadId,
                    },
                    select: {
                        id: true,
                    },
                });
                if (!exists) {
                    throw new Error('The thread to archive does not exist.');
                }
                return;
            }
            emit('threadArchived', {
                threadId,
            });
        },
        /** `threadId` takes a chat id, or a sidebar thread id to read its latest chat. */
        async readThread(
            threadId: string,
            page: Readonly<Omit<ThreadPageRequest, 'threadId'>> = {},
        ) {
            /** Archived threads can be opened without unarchiving them. */
            const threadRow =
                (await prismaClient.thread.findUnique({
                    where: {
                        id: threadId,
                    },
                    select: readThreadSelect,
                })) ||
                (await prismaClient.thread.findFirst({
                    where: {
                        sidebarThreadId: threadId,
                    },
                    orderBy: latestChatOrder,
                    select: readThreadSelect,
                }));
            if (!threadRow) {
                throw new Error(`Thread ${threadId} does not exist.`);
            }
            assertVisibleToRequestUser(threadRow);
            const [
                {items, hasEarlierItems},
                requests,
                toThreadSummary,
            ] = await Promise.all([
                readThreadPage({
                    ...page,
                    threadId: threadRow.id satisfies string as ChatThreadId,
                }),
                listPendingRequests(threadRow.id satisfies string as ChatThreadId),
                createThreadSummaryMapper(
                    selectThreadIds([
                        threadRow,
                    ]),
                ),
            ]);
            return {
                thread: toThreadSummary(threadRow, requests),
                items,
                requests,
                hasEarlierItems,
            };
        },
        async readThreadItems(request: Readonly<ThreadPageRequest>) {
            const threadRow = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: request.threadId,
                },
                select: threadAudienceSelect,
            });
            assertVisibleToRequestUser(threadRow);
            return await readThreadPage(request);
        },
        async readConversationMessages({
            threadId,
            kinds,
            beforeOrder,
        }: Readonly<{
            threadId: ChatThreadId;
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
            const streamedTexts = streamingItems.get(threadId)?.textsByItemId;
            return rows.map(({id, kind, text}) => {
                const streamedText = streamedTexts?.get(id);
                return {
                    kind: assertWrap.isEnumValue(kind, ThreadItemKind),
                    text: check.isDefined(streamedText) ? streamedText : text,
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
            threadId: ChatThreadId;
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
            const streamedTexts = streamingItems.get(threadId)?.textsByItemId;
            return rows.map(({id, title, text, status}) => {
                const streamedText = streamedTexts?.get(id);
                return {
                    title,
                    text: check.isDefined(streamedText) ? streamedText : text,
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
            threadId: ChatThreadId;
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
        /**
         * The items to give a copy of the thread. Leaves out `providerItemId`: a new provider
         * session can reuse an id the original's session gave an item, and `putItem` would then
         * overwrite the copied item.
         */
        async readFinishedItems(threadId: Thread['id']) {
            return await prismaClient.threadItem.findMany({
                where: {
                    threadId,
                    /** Nothing would ever finish the copy of an unfinished item. */
                    status: {
                        not: ThreadItemStatus.InProgress,
                    },
                },
                select: {
                    createdAt: true,
                    updatedAt: true,
                    turnId: true,
                    kind: true,
                    status: true,
                    title: true,
                    text: true,
                    imagePaths: true,
                    order: true,
                },
            });
        },
        /** Keeps each item's time, turn, and place in the timeline. */
        async addCopiedItems({
            threadId,
            items,
        }: Readonly<{
            threadId: Thread['id'];
            items: ReadonlyArray<Readonly<Omit<Prisma.ThreadItemCreateManyInput, 'threadId'>>>;
        }>) {
            await prismaClient.threadItem.createMany({
                data: items.map((item) => {
                    return {
                        ...item,
                        threadId,
                    };
                }),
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
                const savedImagePaths = JSON.stringify(imagePaths || []);
                const [existing] = providerItemId
                    ? await prismaClient.threadItem.updateManyAndReturn({
                          where: {
                              threadId: item.threadId,
                              providerItemId,
                          },
                          data: {
                              kind: item.kind,
                              status: item.status,
                              title: item.title,
                              text: item.text,
                              imagePaths: savedImagePaths,
                          },
                          select: itemSelect,
                      })
                    : [];
                const row =
                    existing ||
                    (await prismaClient.threadItem.create({
                        data: {
                            ...item,
                            imagePaths: savedImagePaths,
                            providerItemId: providerItemId || null,
                            order: await findNextOrder(item.threadId),
                        },
                        select: itemSelect,
                    }));
                if (providerItemId) {
                    if (item.status === ThreadItemStatus.InProgress) {
                        const threadItems = getOrSetFromMap(streamingItems, item.threadId, () => {
                            return {
                                itemIdsByProviderId: new Map(),
                                textsByItemId: new Map(),
                            };
                        });
                        const previousId = threadItems.itemIdsByProviderId.get(providerItemId);
                        if (previousId != undefined && previousId !== row.id) {
                            threadItems.textsByItemId.delete(previousId);
                        }
                        threadItems.itemIdsByProviderId.set(providerItemId, row.id);
                        threadItems.textsByItemId.set(row.id, row.text);
                    } else {
                        const threadItems = streamingItems.get(item.threadId);
                        const itemId = threadItems?.itemIdsByProviderId.get(providerItemId);
                        if (threadItems && itemId != undefined) {
                            threadItems.itemIdsByProviderId.delete(providerItemId);
                            threadItems.textsByItemId.delete(itemId);
                            if (!threadItems.itemIdsByProviderId.size) {
                                streamingItems.delete(item.threadId);
                            }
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
                            deactivatedAt: null,
                            hasUnreadReply: false,
                        },
                        data: {
                            hasUnreadReply: true,
                        },
                    });
                    if (count) {
                        const thread = await prismaClient.thread.findUnique({
                            where: {
                                id: item.threadId,
                                deactivatedAt: null,
                            },
                            select: selectThreadWithMessageStats(item.threadId),
                        });
                        if (thread) {
                            emit('threadChanged', toThread(thread));
                        }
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
        async markThreadRead(threadId: ChatThreadId) {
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
                    select: selectThreadWithMessageStats(threadId),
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
        /** Same as picking the auth method through `updateThread`, but isn't thread activity. */
        async keepAuthMethod({
            threadId,
            authMethodId,
        }: Readonly<{
            threadId: Thread['id'];
            authMethodId: AuthMethod['id'];
        }>) {
            return await updateThreadFlag({
                threadId,
                assignment: Prisma.sql`"authMethodId" = ${authMethodId}`,
            });
        },
        async markThreadUnread(threadId: ChatThreadId) {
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
            threadId: ChatThreadId;
            providerItemId: string;
            delta: string;
        }>) {
            const threadItems = streamingItems.get(threadId);
            const itemId = threadItems?.itemIdsByProviderId.get(providerItemId);
            if (!threadItems || itemId == undefined || !delta) {
                return;
            }
            const text = assertWrap.isDefined(threadItems.textsByItemId.get(itemId));
            threadItems.textsByItemId.set(itemId, text + delta);
            emit('itemDelta', {
                threadId,
                itemId,
                delta,
            });
        },
        async addRequest(
            request: Readonly<
                SelectFrom<
                    ApprovalRequest,
                    {
                        threadId: true;
                        kind: true;
                        title: true;
                        detail: true;
                        reason: true;
                        questions: true;
                    }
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
            const approval = await prismaClient.approvalRequest.update({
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
            const threadId = approval.threadId satisfies string as ChatThreadId;
            /**
             * The thread keeps its status while requests remain, and an `ask_user` question never
             * changed it, so nothing else re-sends the thread. Not `findThread`: archiving a thread
             * declines its requests after the thread is already archived.
             */
            const thread = await prismaClient.thread.findUniqueOrThrow({
                where: {
                    id: threadId,
                },
                select: {
                    ...selectThreadWithMessageStats(threadId),
                    requests: pendingRequestSelection,
                },
            });
            const requests = thread.requests.map(toApprovalRequest);
            emit('requestsChanged', {
                threadId,
                requests,
            });
            emit('threadChanged', toThread(thread));
            return requests;
        },
        /**
         * Fails a thread's unfinished items, keeping the text they streamed, once its provider
         * stops.
         */
        async failUnfinishedItems(threadId: ChatThreadId) {
            const streamedTexts = streamingItems.get(threadId)?.textsByItemId;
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
            function failItems(
                id: NonNullable<Prisma.ThreadItemWhereInput['id']>,
                text?: string | undefined,
            ) {
                return prismaClient.threadItem.updateManyAndReturn({
                    where: {
                        id,
                        status: ThreadItemStatus.InProgress,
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
            }
            const updates: ReturnType<typeof failItems>[] = [];
            const unbufferedIds: ThreadItem['id'][] = [];
            unfinished.forEach(({id}) => {
                const text = streamedTexts?.get(id);
                if (text == undefined) {
                    unbufferedIds.push(id);
                } else {
                    updates.push(failItems(id, text));
                }
            });
            chunkArray(unbufferedIds, {
                chunkSize: sqliteIdBatchSize,
            }).forEach((ids) => {
                updates.push(
                    failItems({
                        in: ids,
                    }),
                );
            });
            const rows = (await prismaClient.$transaction(updates)).flat();
            if (rows.length) {
                /**
                 * The transaction returns rows grouped by update, so they're put back in
                 * `unfinished` order: `upsertItems` skips its sort when changed items arrive in
                 * order.
                 */
                const rowsById =
                    streamedTexts && unbufferedIds.length
                        ? new Map<ThreadItem['id'], (typeof rows)[number]>()
                        : undefined;
                if (rowsById) {
                    rows.forEach((row) => {
                        rowsById.set(row.id, row);
                    });
                }
                emit('itemsChanged', {
                    threadId,
                    items: rowsById
                        ? filterMap(
                              unfinished,
                              ({id}) => {
                                  const row = rowsById.get(id);
                                  return row && toThreadItem(row);
                              },
                              check.isDefined,
                          )
                        : rows.map(toThreadItem),
                });
            }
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
            const liveThreadIdSet = liveThreadIds && new Set(liveThreadIds);
            const knownLiveThreadIds = liveThreadIdSet ? [...liveThreadIdSet] : [];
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
                        ...(liveThreadIdSet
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
            if (!liveThreadIdSet) {
                await declineInterruptedRequests;
                return [];
            }

            /** Prisma loads the timelines before applying a nested `take` to multiple threads. */
            const busyTurns = await prismaClient.$queryRaw`
                WITH "busyTurn" AS MATERIALIZED (
                    SELECT "thread"."id" AS "threadId", COALESCE((
                        SELECT "item"."turnId"
                        FROM "ThreadItem" AS "item"
                        WHERE "item"."threadId" = "thread"."id"
                        ORDER BY "item"."order" DESC
                        LIMIT 1
                    ), '') AS "turnId"
                    FROM "Thread" AS "thread"
                    WHERE "thread"."status" IN (${Prisma.join(busyThreadStatusValues)})
                )
                SELECT "busyTurn"."threadId", "busyTurn"."turnId", (
                    SELECT json_group_array("text")
                    FROM (
                        SELECT "item"."text"
                        FROM "ThreadItem" AS "item"
                        WHERE "item"."threadId" = "busyTurn"."threadId"
                            AND "item"."turnId" = "busyTurn"."turnId"
                            AND "item"."kind" = ${ThreadItemKind.UserMessage}
                        ORDER BY "item"."order" ASC
                    )
                ) AS "turnMessages"
                FROM "busyTurn"
            `;
            assertValidShape(busyTurns, busyTurnRowsShape);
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
                     * startup, when the database can be busy for longer than that (a write lock held by
                     * the previous server, a scan of the whole item table). Failing here leaves the
                     * plugin with no running server part.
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
            const recoveredTurns = [];
            for (const {threadId, turnId, turnMessages} of busyTurns) {
                const isLive = liveThreadIdSet.has(threadId);
                if (!isLive) {
                    await this.putItem(
                        this.notice({
                            threadId,
                            turnId,
                            text: interruptedTurnNotice,
                        }),
                    );
                }
                recoveredTurns.push({
                    threadId,
                    turnId,
                    isLive,
                    /**
                     * The provider may not have saved any of these before the restart: messages
                     * sent while the turn ran wait in its in-memory queue, and Claude saves its
                     * transcript in the background, so even the message that started the turn can
                     * be lost.
                     */
                    turnMessages: parseJsonWithShape(turnMessages, turnMessagesShape),
                });
            }
            return recoveredTurns;
        },
        /** The item's kind, title, and text as last saved, by the provider's id for it. */
        async findProviderItem({
            threadId,
            providerItemId,
        }: Readonly<{
            threadId: ChatThreadId;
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
            threadId: ChatThreadId;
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
