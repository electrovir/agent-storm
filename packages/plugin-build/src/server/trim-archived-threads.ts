// cspell:word freelist
import {check} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {ThreadItemKind} from '../build-api.js';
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
 * tool items. The provider's saved session stays, so the thread still resumes with its full
 * history.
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
    if (!threadIds.length) {
        return;
    }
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
    await reclaimFreePages(prismaClient);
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
