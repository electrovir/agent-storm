// cspell:word subkeys
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {withBuildDatabase} from './build-database.mock.js';
import {backfillAttachmentHashes, createClaudeSessionStore} from './claude-session-store.js';

const key = {
    projectKey: 'project',
    sessionId: 'session',
};

function createUserEntry(uuid: string) {
    return {
        type: 'user',
        uuid,
        message: {
            content: uuid,
        },
    };
}

function createAttachmentEntry(uuid: string) {
    return {
        type: 'attachment',
        uuid,
        attachment: {
            type: 'instructions',
            content: 'Shared instructions.',
        },
        rendered: [
            {
                content: 'Shared instructions.',
            },
        ],
    };
}

describe(createClaudeSessionStore.name, () => {
    it('stores a repeated attachment once and loads every entry intact', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            const entries = [
                createAttachmentEntry('first'),
                {
                    type: 'user',
                    uuid: 'message',
                    message: {
                        content: 'Hello.',
                    },
                },
            ];
            await store.append(key, entries);
            await store.append(key, [
                createAttachmentEntry('second'),
            ]);

            assert.deepEquals(await store.load(key), [
                ...entries,
                createAttachmentEntry('second'),
            ]);
            assert.strictEquals(await prismaClient.claudeTranscriptAttachment.count(), 1);
        });
    });
    it('deletes attachments no remaining entry uses', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            await store.append(key, [
                createAttachmentEntry('first'),
            ]);
            await store.delete?.(key);

            assert.strictEquals(await prismaClient.claudeTranscriptAttachment.count(), 0);
        });
    });
    it('skips entries whose uuid was already stored, including repeats within one batch', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            await store.append(key, [
                createUserEntry('one'),
                createUserEntry('one'),
            ]);
            await store.append(key, [
                createUserEntry('one'),
                createUserEntry('two'),
            ]);

            assert.deepEquals(await store.load(key), [
                createUserEntry('one'),
                createUserEntry('two'),
            ]);
        });
    });
    it('keeps every entry that has no uuid', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            const entry = {
                type: 'summary',
            };
            await store.append(key, [
                entry,
            ]);
            await store.append(key, [
                entry,
            ]);

            assert.deepEquals(await store.load(key), [
                entry,
                entry,
            ]);
        });
    });
    it('lists subpaths and keeps them apart from the main transcript', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            await store.append(key, [
                createUserEntry('main'),
            ]);
            await store.append(
                {
                    ...key,
                    subpath: 'subagents/agent-1',
                },
                [
                    createUserEntry('sub'),
                ],
            );

            assert.deepEquals(await store.listSubkeys?.(key), [
                'subagents/agent-1',
            ]);
            assert.deepEquals(await store.load(key), [
                createUserEntry('main'),
            ]);
        });
    });
    it('keeps an attachment another session still uses when one session is deleted', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const store = createClaudeSessionStore(prismaClient);
            await store.append(key, [
                createAttachmentEntry('first'),
            ]);
            await store.append(
                {
                    ...key,
                    sessionId: 'other-session',
                },
                [
                    createAttachmentEntry('second'),
                ],
            );
            await store.delete?.(key);

            assert.strictEquals(await prismaClient.claudeTranscriptAttachment.count(), 1);
            assert.isNull(await store.load(key));
            assert.isLengthExactly(
                (await store.load({
                    ...key,
                    sessionId: 'other-session',
                })) || [],
                1,
            );
        });
    });
    it('loads null for an unknown session', async () => {
        await withBuildDatabase(async (prismaClient) => {
            assert.isNull(await createClaudeSessionStore(prismaClient).load(key));
        });
    });
});

describe(backfillAttachmentHashes.name, () => {
    it('lets later appends reuse attachments stored before hashing', async () => {
        await withBuildDatabase(async (prismaClient) => {
            const {attachment, rendered} = createAttachmentEntry('first');
            await prismaClient.claudeTranscriptAttachment.create({
                data: {
                    content: JSON.stringify({
                        attachment,
                        rendered,
                    }),
                },
                select: {
                    id: true,
                },
            });
            await backfillAttachmentHashes(prismaClient);
            await createClaudeSessionStore(prismaClient).append(key, [
                createAttachmentEntry('second'),
            ]);

            assert.strictEquals(await prismaClient.claudeTranscriptAttachment.count(), 1);
        });
    });
});
