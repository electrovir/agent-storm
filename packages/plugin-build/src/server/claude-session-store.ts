// cspell:word subkeys
import {
    type SessionKey,
    type SessionStore,
    type SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import {check} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    awaitedForEach,
    getObjectTypedEntries,
    getOrSetFromMap,
    mapObjectValuesSync,
    omitObjectKeys,
    removeDuplicates,
    type SelectFrom,
} from '@augment-vir/common';
import {hasErrorCode} from 'agent-storm-util';
import {createHash} from 'node:crypto';
import {type Prisma, type PrismaClient} from './generated/client.js';

export type ClaudeSessionStore = SessionStore & {
    loadSubagentTranscripts(
        params: Readonly<{sessionId: string; subpaths: ReadonlyArray<string>}>,
    ): Promise<Map<string, SessionStoreEntry[]>>;
};

const transcriptEntrySelect = {
    subpath: true,
    entry: true,
    attachmentRecord: {
        select: {
            content: true,
        },
    },
    images: {
        select: {
            data: true,
            contentHash: true,
        },
    },
} satisfies Prisma.ClaudeTranscriptEntrySelect;

function hashContent(content: string) {
    return createHash('sha256').update(content).digest('hex');
}

/** Prefixes the hash that stands in an entry's JSON for data moved into `ClaudeTranscriptImage`. */
const imageTokenPrefix = 'agent-storm-image:';

function isImageToken(value: unknown): value is string {
    return check.isString(value) && value.startsWith(imageTokenPrefix);
}

/**
 * Replaces every object in a parsed JSON value with what `mapObject` returns for it, parents before
 * their children.
 */
function mapJsonObjects(
    value: unknown,
    mapObject: (object: Readonly<Record<string, unknown>>) => Record<string, unknown>,
): unknown /* Recursion needs the annotation. */ {
    if (check.isArray(value)) {
        return value.map((item) => mapJsonObjects(item, mapObject));
    }
    return check.isPlainObject(value)
        ? mapObjectValuesSync(mapObject(value), (key, item) => mapJsonObjects(item, mapObject))
        : value;
}

function decodeTranscriptEntry({
    entry,
    attachmentRecord,
    images,
}: Readonly<Prisma.ClaudeTranscriptEntryGetPayload<{select: typeof transcriptEntrySelect}>>) {
    const decoded = mapJsonObjects(JSON.parse(entry), (object) => {
        return mapObjectValuesSync(object, (key, value) => {
            return (
                images.find((image) => {
                    return `${imageTokenPrefix}${image.contentHash}` === value;
                })?.data || value
            );
        });
    });
    return {
        ...(check.isPlainObject(decoded) ? decoded : {}),
        ...(attachmentRecord && JSON.parse(attachmentRecord.content)),
    } satisfies Record<string, unknown> as SessionStoreEntry;
}

/**
 * Whether `key` of `object` holds base64 data: a content block source's `data` or a `toolUseResult`
 * file's `base64`.
 */
function isBase64Field(object: Readonly<Record<PropertyKey, unknown>>, key: PropertyKey) {
    const value = object[key];
    return (
        check.isString(value) &&
        !!value &&
        !isImageToken(value) &&
        (key === 'base64' || (key === 'data' && object.type === 'base64'))
    );
}

function findBase64Data(value: unknown): string[] /* Recursion needs the annotation. */ {
    if (check.isArray(value)) {
        return value.flatMap(findBase64Data);
    } else if (check.isPlainObject(value)) {
        return getObjectTypedEntries(value).flatMap(
            ([
                key,
                item,
            ]) => {
                return check.isString(item) && isBase64Field(value, key)
                    ? [
                          item,
                      ]
                    : findBase64Data(item);
            },
        );
    } else {
        return [];
    }
}

/**
 * Stores each piece of base64 data in `entry` once, however many entries carry it. Resolves to the
 * entry's JSON with a token in each piece's place, and the ids of the stored pieces.
 */
async function storeImages(transaction: Prisma.TransactionClient, entry: unknown) {
    const json = JSON.stringify(
        mapJsonObjects(entry, (object) => {
            return mapObjectValuesSync(object, (key, value) => {
                return isBase64Field(object, key)
                    ? `${imageTokenPrefix}${hashContent(String(value))}`
                    : value;
            });
        }),
    );
    const imageIds = await awaitedBlockingMap(
        removeDuplicates(findBase64Data(entry)),
        async (data) => {
            return await transaction.claudeTranscriptImage.upsert({
                where: {
                    contentHash: hashContent(data),
                },
                create: {
                    data,
                    contentHash: hashContent(data),
                },
                update: {},
                select: {
                    id: true,
                },
            });
        },
    );
    return {
        json,
        imageIds,
    };
}

/**
 * Moves the base64 data of entries stored before `ClaudeTranscriptImage` existed into it, a few
 * entries at a time.
 */
export async function moveInlineImages(prismaClient: PrismaClient) {
    const rows = await prismaClient.claudeTranscriptEntry.findMany({
        where: {
            hasInlineImages: true,
        },
        select: {
            id: true,
            entry: true,
        },
        /** Small, since each entry may hold megabytes of images. */
        take: 20,
    });
    if (!rows.length) {
        return;
    }
    await awaitedForEach(rows, async (row) => {
        await prismaClient.$transaction(async (transaction) => {
            const {json, imageIds} = await storeImages(transaction, JSON.parse(row.entry));
            await transaction.claudeTranscriptEntry.update({
                where: {
                    id: row.id,
                },
                data: {
                    entry: json,
                    hasInlineImages: false,
                    images: {
                        connect: imageIds,
                    },
                },
                select: {
                    id: true,
                },
            });
        });
    });
    await moveInlineImages(prismaClient);
}

/**
 * Replaces the images in the transcripts of `sessionIds` with a short note, then deletes the images
 * no entry uses anymore. The sessions still resume, without seeing those images.
 */
export async function stripClaudeTranscriptImages({
    prismaClient,
    sessionIds,
}: Readonly<{
    prismaClient: PrismaClient;
    sessionIds: ReadonlyArray<string>;
}>) {
    const rows = await prismaClient.claudeTranscriptEntry.findMany({
        where: {
            sessionId: {
                in: [...sessionIds],
            },
            images: {
                some: {},
            },
        },
        select: {
            id: true,
            entry: true,
        },
        take: 20,
    });
    if (!rows.length) {
        await deleteUnusedImages(prismaClient);
        return;
    }
    await awaitedForEach(rows, async (row) => {
        await prismaClient.claudeTranscriptEntry.update({
            where: {
                id: row.id,
            },
            data: {
                entry: JSON.stringify(
                    mapJsonObjects(JSON.parse(row.entry), (object) => {
                        /**
                         * An image or document content block. A text block keeps the API request a
                         * resumed session sends valid, where an emptied source would not.
                         */
                        if (
                            check.isPlainObject(object.source) &&
                            isImageToken(object.source.data)
                        ) {
                            return {
                                type: 'text',
                                text: '[Image removed from this archived thread to save space.]',
                            };
                        }
                        return mapObjectValuesSync(object, (key, value) => {
                            return isImageToken(value) ? '' : value;
                        });
                    }),
                ),
                images: {
                    set: [],
                },
            },
            select: {
                id: true,
            },
        });
    });
    await stripClaudeTranscriptImages({
        prismaClient,
        sessionIds,
    });
}

async function deleteUnusedImages(prismaClient: PrismaClient) {
    await prismaClient.claudeTranscriptImage.deleteMany({
        where: {
            entries: {
                none: {},
            },
        },
    });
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
                    contentHash: hashContent(row.content),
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
export function createClaudeSessionStore(prismaClient: PrismaClient) {
    function readTranscriptRows(
        where: Readonly<
            Required<
                SelectFrom<Prisma.ClaudeTranscriptEntryWhereInput, {sessionId: true; subpath: true}>
            >
        >,
    ) {
        return prismaClient.claudeTranscriptEntry.findMany({
            where,
            orderBy: [
                {
                    subpath: 'asc',
                },
                {
                    order: 'asc',
                },
            ],
            select: transcriptEntrySelect,
        });
    }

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
                /**
                 * Sequential, so entries in one batch that share an attachment or image share its
                 * row.
                 */
                const rows = await awaitedBlockingMap(newEntries, async (entry, index) => {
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
                            ...(await storeImages(transaction, entry)),
                        };
                    }
                    const content = JSON.stringify({
                        attachment,
                        rendered,
                    });
                    const contentHash = hashContent(content);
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
                        ...(await storeImages(transaction, rest)),
                        attachmentId: id,
                    };
                });
                /** `createMany` can't link images, so only entries without any go through it. */
                await transaction.claudeTranscriptEntry.createMany({
                    data: rows
                        .filter((row) => !row.imageIds.length)
                        .map((row) => {
                            return {
                                ...omitObjectKeys(row, [
                                    'json',
                                    'imageIds',
                                ]),
                                entry: row.json,
                            };
                        }),
                });
                await awaitedForEach(
                    rows.filter((row) => row.imageIds.length),
                    async ({json, imageIds, ...row}) => {
                        await transaction.claudeTranscriptEntry.create({
                            data: {
                                ...row,
                                entry: json,
                                images: {
                                    connect: imageIds,
                                },
                            },
                            select: {
                                id: true,
                            },
                        });
                    },
                );
            });
        },
        async load({sessionId, subpath}) {
            const rows = await readTranscriptRows({
                sessionId,
                subpath: subpath || '',
            });
            return rows.length ? rows.map(decodeTranscriptEntry) : null;
        },
        async loadSubagentTranscripts({sessionId, subpaths}) {
            const transcripts = new Map<string, SessionStoreEntry[]>();
            async function readBatch(paths: ReadonlyArray<string>) {
                try {
                    const rows = await readTranscriptRows({
                        sessionId,
                        subpath: {
                            in: [...paths],
                        },
                    });
                    rows.forEach((row) => {
                        getOrSetFromMap(transcripts, row.subpath, () => []).push(
                            decodeTranscriptEntry(row),
                        );
                    });
                } catch (error) {
                    /** A long transcript's relation reads can exceed SQLite's bind limit. */
                    if (paths.length <= 1 || !hasErrorCode(error, 'P2029')) {
                        throw error;
                    }
                    const middle = Math.floor(paths.length / 2);
                    await readBatch(paths.slice(0, middle));
                    await readBatch(paths.slice(middle));
                }
            }
            await readBatch(subpaths);
            return transcripts;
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
            await deleteUnusedImages(prismaClient);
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
    } satisfies ClaudeSessionStore;
}
