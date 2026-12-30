// cspell:word freelist
import {check} from '@augment-vir/assert';
import {getObjectTypedEntries, removeDuplicates} from '@augment-vir/common';
import {ThreadItemKind} from '../build-api.js';
import {stripClaudeTranscriptImages} from './claude-session-store.js';
import {type PrismaClient} from './generated/client.js';

/** Whether trimming a thread deletes its items of each kind. The conversation itself stays. */
const isTrimmedItemKind: Readonly<Record<ThreadItemKind, boolean>> = {
    [ThreadItemKind.UserMessage]: false,
    [ThreadItemKind.AssistantMessage]: false,
    [ThreadItemKind.Reasoning]: true,
    [ThreadItemKind.Command]: true,
    [ThreadItemKind.FileChange]: true,
    [ThreadItemKind.ToolCall]: true,
    [ThreadItemKind.Plan]: false,
    [ThreadItemKind.Notice]: false,
    [ThreadItemKind.QuestionAnswer]: false,
    [ThreadItemKind.ShellCommand]: false,
};

const trimmedItemKinds = getObjectTypedEntries(isTrimmedItemKind)
    .filter(
        ([
            ,
            isTrimmed,
        ]) => isTrimmed,
    )
    .map(([kind]) => kind);

/**
 * Shrinks threads archived before `archivedBefore` down to their conversation by deleting their
 * tool items, and removes the images from their Claude sessions. The provider's saved session
 * stays, so the thread still resumes with its full history, minus those images.
 */
export async function trimArchivedThreads({
    prismaClient,
    archivedBefore,
    isThreadInUse,
}: Readonly<{
    prismaClient: PrismaClient;
    archivedBefore: Date;
    isThreadInUse(threadId: string): boolean;
}>) {
    const threadIds = (
        await prismaClient.thread.findMany({
            where: {
                deactivatedAt: {
                    lt: archivedBefore,
                },
                items: {
                    some: {
                        kind: {
                            in: trimmedItemKinds,
                        },
                    },
                },
            },
            select: {
                id: true,
            },
        })
    )
        .map((thread) => thread.id)
        .filter((threadId) => !isThreadInUse(threadId));
    await prismaClient.threadItem.deleteMany({
        where: {
            threadId: {
                in: threadIds,
            },
            kind: {
                in: trimmedItemKinds,
            },
        },
    });
    await stripClaudeTranscriptImages({
        prismaClient,
        sessionIds: await findArchivedImageSessionIds({
            prismaClient,
            archivedBefore,
            isThreadInUse,
        }),
    });
    await reclaimFreePages(prismaClient);
}

/**
 * The Claude sessions holding images whose every thread was archived before `archivedBefore`. A
 * session can belong to more than one thread, such as a fork, and one still in use keeps its
 * images.
 */
async function findArchivedImageSessionIds({
    prismaClient,
    archivedBefore,
    isThreadInUse,
}: Readonly<{
    prismaClient: PrismaClient;
    archivedBefore: Date;
    isThreadInUse(threadId: string): boolean;
}>) {
    /** Read through the images, since scanning every transcript entry reads gigabytes. */
    const images = await prismaClient.claudeTranscriptImage.findMany({
        select: {
            entries: {
                select: {
                    sessionId: true,
                },
            },
        },
    });
    const sessionIds = removeDuplicates(
        images.flatMap((image) => image.entries.map((entry) => entry.sessionId)),
    );
    const threads = sessionIds.length
        ? await prismaClient.thread.findMany({
              where: {
                  providerSessionId: {
                      in: sessionIds,
                  },
              },
              select: {
                  id: true,
                  providerSessionId: true,
                  deactivatedAt: true,
              },
          })
        : [];
    return sessionIds.filter((sessionId) => {
        const sessionThreads = threads.filter((thread) => thread.providerSessionId === sessionId);
        return (
            !!sessionThreads.length &&
            sessionThreads.every((thread) => {
                return (
                    thread.deactivatedAt &&
                    thread.deactivatedAt < archivedBefore &&
                    !isThreadInUse(thread.id)
                );
            })
        );
    });
}

/**
 * SQLite keeps deleted rows' pages in the file for later writes. Once most of the file is free, as
 * after the first trim of a long history, `VACUUM` gives the space back. Not `auto_vacuum`: its
 * `incremental_vacuum` frees one page per statement step, and Prisma steps a statement once.
 */
async function reclaimFreePages(prismaClient: PrismaClient) {
    const mostlyFreeRows = await prismaClient.$queryRaw`
        SELECT 1
        FROM pragma_freelist_count(), pragma_page_count()
        WHERE "freelist_count" * 2 > "page_count"
    `;
    if (check.isArray(mostlyFreeRows) && mostlyFreeRows.length) {
        await prismaClient.$executeRawUnsafe('VACUUM');
    }
}
