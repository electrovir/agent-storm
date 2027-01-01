import {type BotCallRequest} from '@agent-storm/bot/src/protocol.js';
import {ThreadOrigin} from '@agent-storm/common';
import {type PluginServerHost} from '@agent-storm/core/server';
import {
    getOrSetFromMap,
    mapObjectValues,
    omitObjectKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {type assertFolderTrusted} from 'agent-storm-util';
import {type StoredAiThreads} from './bots-storage.js';

export async function resolveThreadLocation({
    repoPath,
    workingDirectory,
    origin,
    findFolderRepoPath,
    assertTrusted,
}: Readonly<{
    repoPath: string;
    workingDirectory: string | undefined;
    origin: ThreadOrigin;
    findFolderRepoPath: PluginServerHost['findFolderRepoPath'];
    assertTrusted: typeof assertFolderTrusted;
}>) {
    if (origin === ThreadOrigin.User && workingDirectory && findFolderRepoPath(workingDirectory)) {
        await assertTrusted(workingDirectory);
        return {
            cwd: workingDirectory,
            workingDirectory: undefined,
        };
    }
    return {
        cwd: repoPath,
        workingDirectory,
    };
}

type StoredAiThread = StoredAiThreads['threads'][number];

const startTimesBySnapshot = new WeakMap<
    ReadonlyArray<Readonly<StoredAiThread>>,
    Map<string, number | undefined>
>();

export function findAiThreadStartedAt({
    threads,
    threadId,
}: Readonly<{
    threads: ReadonlyArray<Readonly<StoredAiThread>>;
    threadId: string;
}>) {
    const startTimes = getOrSetFromMap(startTimesBySnapshot, threads, () => new Map());
    return getOrSetFromMap(startTimes, threadId, () => {
        return threads.findLast((stored) => stored.threadId === threadId)?.startedAt;
    });
}

const threadIdsBySnapshot = new WeakMap<
    ReadonlyArray<Readonly<StoredAiThread>>,
    ReadonlyMap<string, ReadonlySet<string>>
>();

/** Lists a bot's unique thread IDs in latest-message order from an immutable history snapshot. */
export function listBotAiThreadIds({
    threads,
    botId,
}: Readonly<{
    threads: ReadonlyArray<Readonly<StoredAiThread>>;
    botId: string;
}>) {
    const threadIds = getOrSetFromMap(threadIdsBySnapshot, threads, () => {
        return threads.reduceRight((idsByBot, {botId, threadId}) => {
            getOrSetFromMap(idsByBot, botId, () => new Set<string>()).add(threadId);
            return idsByBot;
        }, new Map<string, Set<string>>());
    }).get(botId);
    return threadIds
        ? [
              ...threadIds,
          ]
        : [];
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
    const laneName = lane || '';
    return threads.findLast((stored) => {
        return stored.botId === botId && (stored.lane || '') === laneName;
    });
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
    const latestIndexByBot = new Map<string, Map<string, number>>();
    threads.forEach(({botId, lane}, index) => {
        getOrSetFromMap(latestIndexByBot, botId, () => new Map<string, number>()).set(
            lane || '',
            index,
        );
    });
    return threads.filter(({botId, lane, startedAt}, index) => {
        return (
            startedAt > oldestMessageAt || latestIndexByBot.get(botId)?.get(lane || '') === index
        );
    });
}

/**
 * Splits an AI run's variables, which only the bots server keeps, from the tools that Build saves
 * with the run's thread.
 */
export function splitRunEnv({
    env,
    tools,
}: Readonly<SelectFrom<BotCallRequest<'startAi'>, {env: true; tools: true}>>) {
    return {
        threadEnv: {
            env,
            mcpServerEnvs: mapObjectValues(tools?.mcpServers || {}, (name, server) => server.env),
        },
        tools: tools
            ? {
                  ...tools,
                  mcpServers: mapObjectValues(tools.mcpServers, (name, server) => {
                      return omitObjectKeys(server, ['env']);
                  }),
              }
            : undefined,
    };
}
