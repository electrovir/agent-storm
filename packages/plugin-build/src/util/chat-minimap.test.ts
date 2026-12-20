import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ThreadItemKind, ThreadItemStatus, type ThreadItem} from '../build-api.js';
import {buildMinimapTurns, getMinimapViewport, updateLastMinimapReply} from './chat-minimap.js';
import {applyItemDelta} from './thread-timeline.js';

function createItem(overrides: Readonly<Partial<ThreadItem>>): ThreadItem {
    return {
        id: 'item',
        threadId: 'thread',
        turnId: 'turn',
        kind: ThreadItemKind.Command,
        status: ThreadItemStatus.Completed,
        title: '',
        text: '',
        imagePaths: [],
        order: 0,
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    };
}

describe(updateLastMinimapReply.name, () => {
    it('keeps the previous preview until the final reply has text', () => {
        const turns = [
            {
                id: 'request',
                userText: 'Check the build.',
                replyText: 'Starting the build.',
            },
        ];
        assert.strictEquals(
            updateLastMinimapReply({
                turns,
                text: ' \n ',
            }),
            turns,
        );
        assert.deepEquals(
            updateLastMinimapReply({
                turns,
                text: '  The build passes.  ',
            }),
            [
                {
                    id: 'request',
                    userText: 'Check the build.',
                    replyText: 'The build passes.',
                },
            ],
        );
    });
});

describe(buildMinimapTurns.name, () => {
    it('pairs each user message with its last reply with text', () => {
        assert.deepEquals(
            buildMinimapTurns([
                createItem({
                    id: 'first',
                    kind: ThreadItemKind.UserMessage,
                    text: 'fix the build',
                }),
                createItem({
                    kind: ThreadItemKind.AssistantMessage,
                    text: 'Looking into it.',
                }),
                createItem({
                    kind: ThreadItemKind.Command,
                    text: 'npm run compile',
                }),
                createItem({
                    kind: ThreadItemKind.AssistantMessage,
                    text: 'The build passes now.',
                }),
                createItem({
                    kind: ThreadItemKind.AssistantMessage,
                    text: ' \n ',
                }),
                createItem({
                    id: 'second',
                    kind: ThreadItemKind.UserMessage,
                    text: 'thanks',
                }),
            ]),
            [
                {
                    id: 'first',
                    userText: 'fix the build',
                    replyText: 'The build passes now.',
                },
                {
                    id: 'second',
                    userText: 'thanks',
                    replyText: '',
                },
            ],
        );
    });
    it('reuses earlier turns and the user preview while a reply streams', () => {
        const userTextReads = {
            count: 0,
        };
        const items = [
            createItem({
                id: 'earlier-message',
                kind: ThreadItemKind.UserMessage,
                text: 'Check the tests.',
            }),
            createItem({
                id: 'earlier-reply',
                kind: ThreadItemKind.AssistantMessage,
                text: 'The tests pass.',
            }),
            {
                ...createItem({
                    id: 'user-message',
                    kind: ThreadItemKind.UserMessage,
                }),
                get text() {
                    userTextReads.count++;
                    return 'Fix the build.';
                },
            },
            createItem({
                id: 'assistant-reply',
                kind: ThreadItemKind.AssistantMessage,
                text: 'The build',
            }),
        ];
        const initialTurns = buildMinimapTurns(items);
        const turns = buildMinimapTurns(
            applyItemDelta(items, {
                itemId: 'assistant-reply',
                delta: ' passes.',
            }).items,
        );

        assert.deepEquals(
            {
                turns,
                reusedEarlierTurn: turns[0] === initialTurns[0],
                userTextReads: userTextReads.count,
            },
            {
                turns: [
                    {
                        id: 'earlier-message',
                        userText: 'Check the tests.',
                        replyText: 'The tests pass.',
                    },
                    {
                        id: 'user-message',
                        userText: 'Fix the build.',
                        replyText: 'The build passes.',
                    },
                ],
                reusedEarlierTurn: true,
                userTextReads: 1,
            },
        );
    });

    it('drops attachment paths and ignores items before the first user message', () => {
        assert.deepEquals(
            buildMinimapTurns([
                createItem({
                    kind: ThreadItemKind.AssistantMessage,
                    text: 'Moved to a worktree.',
                }),
                createItem({
                    id: 'only',
                    kind: ThreadItemKind.UserMessage,
                    text: [
                        'see this',
                        '/var/folders/xy/T/agent-storm-plugins/build/1763500000000-a12345678901234567890123-shot.png',
                    ].join('\n'),
                }),
            ]),
            [
                {
                    id: 'only',
                    userText: 'see this',
                    replyText: '',
                },
            ],
        );
    });
});

function createTurnEntry(turnId: string, top: number) {
    return {
        dataset: {
            turnId,
        },
        getBoundingClientRect() {
            return {
                top,
            };
        },
    };
}

describe(getMinimapViewport.name, () => {
    it('keeps an empty current turn ID when a later turn has an ID', () => {
        const viewport = getMinimapViewport({
            entries: [
                createTurnEntry('', 0),
                createTurnEntry('second', 100),
            ],
            view: {
                top: 0,
                bottom: 160,
            },
            contentBottom: 200,
            jumpOffset: 24,
        });
        assert.strictEquals(viewport.currentId, '');
    });

    it('reuses the visible turn list while the current turn changes', () => {
        const entries = [
            createTurnEntry('first', 0),
            createTurnEntry('second', 100),
        ];
        const viewport = {
            entries,
            view: {
                top: 60,
                bottom: 160,
            },
            contentBottom: 200,
            jumpOffset: 24,
        };
        const first = getMinimapViewport(viewport);
        const next = getMinimapViewport({
            ...viewport,
            view: {
                top: 80,
                bottom: 180,
            },
            previousInViewIds: first.inViewIds,
        });
        assert.strictEquals(next.inViewIds, first.inViewIds);
        assert.deepEquals(
            [
                first.currentId,
                next.currentId,
            ],
            [
                'first',
                'second',
            ],
        );
        assert.deepEquals(
            getMinimapViewport({
                ...viewport,
                entries: entries.with(1, createTurnEntry('replacement', 100)),
                previousInViewIds: next.inViewIds,
            }).inViewIds,
            [
                'first',
                'replacement',
            ],
        );
    });

    it('reuses each turn measurement only within the current update', () => {
        const positions = [
            0,
            100,
            200,
            300,
        ];
        const readsByTurn = new Map<number, number>();
        const viewport = {
            entries: positions.map((_top, index) => {
                return {
                    dataset: {
                        turnId: `turn-${index}`,
                    },
                    getBoundingClientRect() {
                        readsByTurn.set(index, (readsByTurn.get(index) ?? 0) + 1);
                        return {
                            top: positions[index] ?? 0,
                        };
                    },
                };
            }),
            view: {
                top: 90,
                bottom: 210,
            },
            contentBottom: 400,
            jumpOffset: 24,
        };
        assert.strictEquals(getMinimapViewport(viewport).currentId, 'turn-1');
        assert.isLengthExactly([...readsByTurn], 3);
        assert.isTrue([...readsByTurn.values()].every((reads) => reads === 1));

        positions[1] = 140;
        assert.strictEquals(getMinimapViewport(viewport).currentId, 'turn-0');
    });

    it('highlights a partly visible turn and picks the turn at the jump offset', () => {
        assert.deepEquals(
            getMinimapViewport({
                entries: {
                    0: createTurnEntry('first', 0),
                    1: createTurnEntry('second', 100),
                    2: createTurnEntry('third', 210),
                    length: 3,
                },
                view: {
                    top: 90,
                    bottom: 210,
                },
                contentBottom: 240,
                jumpOffset: 24,
            }),
            {
                inViewIds: [
                    'first',
                    'second',
                ],
                currentId: 'second',
                isAtEnd: false,
            },
        );
    });

    it('drops the final turn when the view starts at the end of the content', () => {
        assert.deepEquals(
            getMinimapViewport({
                entries: [
                    createTurnEntry('last', 210),
                ],
                view: {
                    top: 240,
                    bottom: 260,
                },
                contentBottom: 240,
                jumpOffset: 24,
            }),
            {
                inViewIds: [],
                currentId: undefined,
                isAtEnd: true,
            },
        );
    });
});
