import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findLaneThread, pruneAiThreads} from './bot-ai-threads.js';

function createThread({
    threadId,
    startedAt,
    lane,
}: Readonly<{
    threadId: string;
    startedAt: number;
    lane?: string;
}>) {
    return {
        botId: 'bot-a',
        threadId,
        startedAt,
        launchKey: 'launch',
        lane,
    };
}

const threads = [
    createThread({
        threadId: 'default-old',
        startedAt: 1,
    }),
    createThread({
        threadId: 'lane-old',
        startedAt: 2,
        lane: 'build',
    }),
    createThread({
        threadId: 'default-new',
        startedAt: 3,
    }),
];

describe(findLaneThread.name, () => {
    it('keeps each lane of one bot on its own thread', () => {
        assert.deepEquals(
            [
                undefined,
                null,
                'build',
                'other',
            ].map((lane) => {
                return findLaneThread({
                    threads,
                    botId: 'bot-a',
                    lane,
                })?.threadId;
            }),
            [
                'default-new',
                'default-new',
                'lane-old',
                undefined,
            ],
        );
    });
});

describe(pruneAiThreads.name, () => {
    it('keeps the latest message of every lane once all of them are old', () => {
        assert.deepEquals(
            pruneAiThreads({
                threads,
                oldestMessageAt: 10,
            }).map((thread) => thread.threadId),
            [
                'lane-old',
                'default-new',
            ],
        );
    });
});
