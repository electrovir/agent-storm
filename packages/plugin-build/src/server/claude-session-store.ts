// cspell:word subkeys
import {
    type SessionKey,
    type SessionStore,
    type SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import {check} from '@augment-vir/assert';
import {awaitedBlockingMap} from '@augment-vir/common';
import {createHash} from 'node:crypto';
import {type PrismaClient} from './generated/client.js';

function hashAttachment(content: string) {
    return createHash('sha256').update(content).digest('hex');
}

/**
 * Fills in `contentHash` for attachments stored before that column existed. Must finish before
 * anything appends transcript entries: an append can't find a row without a hash, so it would store
 * a second copy that this would then collide with.
 */
export async function backfillAttachmentHashes(prismaClient: PrismaClient) {
    /** Batched so the worker never loads every attachment at once. */
    const rows = await prismaClient.claudeTranscriptAttachment.findMany({
        where: {
            contentHash: null,
        },
        select: {
            id: true,
            content: true,
        },
        take: 200,
    });
    if (!rows.length) {
        return;
    }
    await prismaClient.$transaction(
        rows.map((row) => {
            return prismaClient.claudeTranscriptAttachment.update({
                where: {
                    id: row.id,
                },
                data: {
                    contentHash: hashAttachment(row.content),
                },
                select: {
                    id: true,
                },
            });
        }),
    );
    await backfillAttachmentHashes(prismaClient);
}

/**
 * Keeps Claude's session transcripts in the plugin's database instead of `~/.claude/projects`.
 *
 * Entries are keyed by session id alone, ignoring the SDK's `projectKey`: that key comes from the
 * working directory, and a thread that moves to a worktree must still resume its session there.
 */
export function createClaudeSessionStore(prismaClient: PrismaClient): SessionStore {
    return {
        async append({sessionId, subpath}: Readonly<SessionKey>, entries) {
            await prismaClient.$transaction(async (transaction) => {
                const uuids = entries.map((entry) => entry.uuid).filter(check.isString);
                const [
                    existing,
                    {_max},
                ] = await Promise.all([
                    transaction.claudeTranscriptEntry.findMany({
                        where: {
                            sessionId,
                            subpath: subpath || '',
                            uuid: {
                                in: uuids,
                            },
                        },
                        select: {
                            uuid: true,
                        },
                    }),
                    transaction.claudeTranscriptEntry.aggregate({
                        where: {
                            sessionId,
                            subpath: subpath || '',
                        },
                        _max: {
                            order: true,
                        },
                    }),
                ]);
                const seenUuids = existing.map((row) => row.uuid);
                /** The SDK may resend entries it already appended, which it marks by `uuid`. */
                const newEntries = entries.filter((entry, index) => {
                    return (
                        !entry.uuid ||
                        (!seenUuids.includes(entry.uuid) &&
                            entries.findIndex((other) => other.uuid === entry.uuid) === index)
                    );
                });
                const firstOrder = (_max.order ?? -1) + 1;
                /** Sequential, so entries in one batch that share an attachment share its row. */
                const data = await awaitedBlockingMap(newEntries, async (entry, index) => {
                    const row = {
                        sessionId,
                        subpath: subpath || '',
                        order: firstOrder + index,
                        uuid: entry.uuid || null,
                    };
                    const {attachment, rendered, ...rest} = entry;
                    if (attachment == undefined) {
                        return {
                            ...row,
                            entry: JSON.stringify(entry),
                        };
                    }
                    const content = JSON.stringify({
                        attachment,
                        rendered,
                    });
                    const contentHash = hashAttachment(content);
                    const {id} = await transaction.claudeTranscriptAttachment.upsert({
                        where: {
                            contentHash,
                        },
                        create: {
                            content,
                            contentHash,
                        },
                        update: {},
                        select: {
                            id: true,
                        },
                    });
                    return {
                        ...row,
                        entry: JSON.stringify(rest),
                        attachmentId: id,
                    };
                });
                await transaction.claudeTranscriptEntry.createMany({
                    data,
                });
            });
        },
        async load({sessionId, subpath}) {
            const rows = await prismaClient.claudeTranscriptEntry.findMany({
                where: {
                    sessionId,
                    subpath: subpath || '',
                },
                orderBy: {
                    order: 'asc',
                },
                select: {
                    entry: true,
                    attachmentRecord: {
                        select: {
                            content: true,
                        },
                    },
                },
            });
            return rows.length
                ? rows.map((row) => {
                      return {
                          ...JSON.parse(row.entry),
                          ...(row.attachmentRecord && JSON.parse(row.attachmentRecord.content)),
                      } as SessionStoreEntry;
                  })
                : null;
        },
        async listSubkeys({sessionId}) {
            const rows = await prismaClient.claudeTranscriptEntry.findMany({
                where: {
                    sessionId,
                    subpath: {
                        not: '',
                    },
                },
                distinct: [
                    'subpath',
                ],
                select: {
                    subpath: true,
                },
            });
            return rows.map((row) => row.subpath);
        },
        async delete({sessionId, subpath}) {
            const where = {
                sessionId,
                ...(subpath == undefined
                    ? {}
                    : {
                          subpath,
                      }),
            };
            const attachmentRows = await prismaClient.claudeTranscriptEntry.findMany({
                where: {
                    ...where,
                    attachmentId: {
                        not: null,
                    },
                },
                distinct: [
                    'attachmentId',
                ],
                select: {
                    attachmentId: true,
                },
            });
            await prismaClient.claudeTranscriptEntry.deleteMany({
                where,
            });
            await prismaClient.claudeTranscriptAttachment.deleteMany({
                where: {
                    id: {
                        in: attachmentRows.map((row) => row.attachmentId).filter(check.isString),
                    },
                    entries: {
                        none: {},
                    },
                },
            });
        },
    };
}
