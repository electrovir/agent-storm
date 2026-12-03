import {type StoredAiThreads} from './bots-storage.js';

type StoredAiThread = StoredAiThreads['threads'][number];

function toLaneKey({botId, lane}: Readonly<Pick<StoredAiThread, 'botId' | 'lane'>>) {
    return JSON.stringify([
        botId,
        lane || '',
    ]);
}

/** The newest stored thread of one bot lane. An unset lane is the bot's default lane. */
export function findLaneThread({
    threads,
    botId,
    lane,
}: Readonly<{
    threads: ReadonlyArray<Readonly<StoredAiThread>>;
    botId: string;
    lane: string | null | undefined;
}>) {
    const laneKey = toLaneKey({
        botId,
        lane,
    });
    return threads.findLast((stored) => toLaneKey(stored) === laneKey);
}

/**
 * Drops messages that started before `oldestMessageAt`, except each bot lane's latest one, since it
 * names that lane's thread.
 */
export function pruneAiThreads({
    threads,
    oldestMessageAt,
}: Readonly<{
    threads: ReadonlyArray<Readonly<StoredAiThread>>;
    oldestMessageAt: number;
}>) {
    const latestIndexByLane = new Map(
        threads.map((stored, index) => {
            return [
                toLaneKey(stored),
                index,
            ] as const;
        }),
    );
    return threads.filter((stored, index) => {
        return (
            stored.startedAt > oldestMessageAt || latestIndexByLane.get(toLaneKey(stored)) === index
        );
    });
}
