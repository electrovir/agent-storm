import {assert, assertWrap} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {LinearListKind} from '../linear-api.js';
import {rawIssueRowShape} from './linear-issue-rows.js';
import {deleteComment, readIssueList, toCommentThreads} from './linear-queries.js';

function createComment({
    id,
    parentId,
    createdAtMs,
}: Readonly<{
    id: string;
    parentId: string;
    createdAtMs: number;
}>) {
    return {
        id,
        parentId,
        createdAtMs,
        body: `Comment ${id}.`,
        authorId: 'user-1',
        authorName: 'sam',
        isResolved: false,
    };
}

describe(toCommentThreads.name, () => {
    it('puts replies under their thread, oldest first', () => {
        const threads = toCommentThreads([
            createComment({
                id: 'reply-2',
                parentId: 'thread-1',
                createdAtMs: 4,
            }),
            createComment({
                id: 'thread-2',
                parentId: '',
                createdAtMs: 2,
            }),
            createComment({
                id: 'thread-1',
                parentId: '',
                createdAtMs: 1,
            }),
            createComment({
                id: 'reply-1',
                parentId: 'thread-1',
                createdAtMs: 3,
            }),
        ]);
        assert.deepEquals(
            threads.map((thread) => {
                return {
                    id: thread.id,
                    replyIds: thread.replies.map((reply) => reply.id),
                };
            }),
            [
                {
                    id: 'thread-1',
                    replyIds: [
                        'reply-1',
                        'reply-2',
                    ],
                },
                {
                    id: 'thread-2',
                    replyIds: [],
                },
            ],
        );
    });
    it('shows a reply whose thread was not read as its own thread', () => {
        const threads = toCommentThreads([
            createComment({
                id: 'reply-1',
                parentId: 'unread-thread',
                createdAtMs: 1,
            }),
        ]);
        assert.deepEquals(threads, [
            {
                id: 'reply-1',
                createdAtMs: 1,
                body: 'Comment reply-1.',
                authorId: 'user-1',
                authorName: 'sam',
                isResolved: false,
                replies: [],
            },
        ]);
    });
});

describe(readIssueList.name, () => {
    it('preserves issue order and caps a list at five pages', async () => {
        const emptyConnection = {
            nodes: [],
        };
        const rows = createArray(5, (index) => {
            return {
                ...rawIssueRowShape.default,
                id: `issue-${index}`,
                identifier: `FIX-${index}`,
                title: `Issue ${index}`,
                createdAt: '2026-12-20T00:00:00Z',
                updatedAt: '2026-12-25T00:00:00Z',
                labels: emptyConnection,
                children: emptyConnection,
                attachments: emptyConnection,
            };
        });
        const originalFetch = globalThis.fetch;
        let requests = 0;
        globalThis.fetch = () => {
            const row = assertWrap.isDefined(rows[requests++]);
            return Promise.resolve(
                Response.json({
                    data: {
                        issues: {
                            nodes: [row],
                            pageInfo: {
                                hasNextPage: true,
                                endCursor: `page-${requests}`,
                            },
                        },
                    },
                }),
            );
        };
        try {
            const {issues, isTruncated} = await readIssueList({
                apiKey: 'fixture-key',
                kind: LinearListKind.Team,
                id: 'fixture-team',
            });
            assert.deepEquals(
                {
                    ids: issues.map(({id}) => id),
                    isTruncated,
                    requests,
                },
                {
                    ids: rows.map(({id}) => id),
                    isTruncated: true,
                    requests: 5,
                },
            );
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

describe(deleteComment.name, () => {
    async function deleteWithResult(success: boolean) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = () => {
            return Promise.resolve(
                Response.json({
                    data: {
                        commentDelete: {
                            success,
                        },
                    },
                }),
            );
        };
        try {
            await deleteComment({
                apiKey: 'mutation-test-key',
                commentId: 'comment-1',
            });
        } finally {
            globalThis.fetch = originalFetch;
        }
    }

    it('resolves when Linear reports success', async () => {
        await assert.doesNotThrow(() => deleteWithResult(true));
    });

    it('throws when Linear reports the mutation failed', async () => {
        await assert.throws(() => deleteWithResult(false), {
            matchMessage: 'Linear did not complete commentDelete.',
        });
    });
});
