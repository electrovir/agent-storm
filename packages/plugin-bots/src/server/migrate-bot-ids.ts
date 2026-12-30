import {assert, check} from '@augment-vir/assert';
import {awaitedForEach, extractErrorMessage, log, removeDuplicates} from '@augment-vir/common';
import {hasErrorCode, isFolderTrusted, saveFolderTrust} from 'agent-storm-util';
import {readFile, rename, stat, symlink} from 'node:fs/promises';
import {checkValidShape, defineShape, nullableShape, pickShape} from 'object-shape-tester';
import {createBotId, createRepoId} from './bot-discovery.js';
import {readBotRemote} from './bot-installation.js';
import {botInstallationShape, createBotsStorage, storedBotsShape} from './bots-storage.js';

/** The parts of `bots.json` that versions keying repos by their sidebar folder saved differently. */
const legacyStoredBotsShape = defineShape({
    installations: nullableShape([
        pickShape(botInstallationShape, {
            repoPath: true,
            installed: true,
            dismissed: true,
            lastAttemptAt: true,
            setupError: true,
            isAutoUpdateEnabled: true,
        }),
    ]),
    knownBots: nullableShape([
        {
            botId: '',
            repoPath: '',
        },
    ]),
});

const unchangedStoredBotsShape = pickShape(storedBotsShape, {
    approvals: true,
    bots: true,
});

/** False when `from` doesn't exist. */
async function moveIfExists({from, to}: Readonly<{from: string; to: string}>) {
    try {
        await rename(from, to);
        return true;
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) {
            return false;
        }
        throw error;
    }
}

/** `undefined` only when `folder` has no remote to give. Throws when git couldn't answer. */
async function readRemoteIfAny(folder: string) {
    /** Git fails with the same error for a missing folder as for git itself missing. */
    const folderStats = await stat(folder).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    });
    if (!folderStats?.isDirectory()) {
        return undefined;
    }
    try {
        return await readBotRemote(folder);
    } catch (error) {
        const hasNoOrigin = check.hasKey(error, 'code') && error.code === 2;
        const isOutsideRepo =
            check.hasKey(error, 'stderr') &&
            check.isString(error.stderr) &&
            error.stderr.includes('not a git repository');
        if (hasNoOrigin || isOutsideRepo) {
            return undefined;
        }
        throw error;
    }
}

/**
 * Moves the plugin's data from repo and bot ids made from the repo's sidebar folder to ids made
 * from its remote. Does nothing once `bots.json` has no installation keyed by folder, so it's safe
 * to run on every start. Must finish before the plugin reads its data. Throws before it changes
 * anything when git can't read a repo's remote, so the next start tries again.
 */
export async function migrateBotIds(dataDir: string) {
    const storage = createBotsStorage(dataDir);
    const stored = await readFile(storage.paths.bots, 'utf8')
        .then((contents): unknown => JSON.parse(contents))
        .catch(() => undefined);
    if (
        checkValidShape(stored, storedBotsShape) ||
        !checkValidShape(stored, legacyStoredBotsShape) ||
        !checkValidShape(stored, unchangedStoredBotsShape)
    ) {
        return;
    }
    const located = (
        await Promise.all(
            (stored.installations || []).map(async (installation) => {
                const legacyCheckout = storage.toCheckoutPath(createRepoId(installation.repoPath));
                const remote =
                    (await readRemoteIfAny(installation.repoPath)) ||
                    (await readRemoteIfAny(legacyCheckout));
                if (!remote) {
                    log.warning(
                        `Forgetting the bots of ${installation.repoPath}, since neither it nor its bot checkout has a readable remote.`,
                    );
                    return undefined;
                }
                return {
                    installation: {
                        ...installation,
                        remoteKey: remote.key,
                    },
                    legacyCheckout,
                    botIdRenames: removeDuplicates([
                        ...installation.installed,
                        ...installation.dismissed,
                    ]).map((name) => {
                        return {
                            name,
                            from: createBotId({
                                repoKey: installation.repoPath,
                                name,
                            }),
                            to: createBotId({
                                repoKey: remote.key,
                                name,
                            }),
                        };
                    }),
                };
            }),
        )
    ).filter(check.isDefined);
    /**
     * Copies of a repo in two folders share one installation, with the bots of every copy. A bot
     * that several copies installed keeps the data of only one: a working copy's before a failed
     * one's, then the latest one's.
     */
    const migrated = [
        ...Map.groupBy(
            located.toSorted((first, second) => {
                return (
                    Number(!!first.installation.setupError) -
                        Number(!!second.installation.setupError) ||
                    second.installation.lastAttemptAt - first.installation.lastAttemptAt
                );
            }),
            (entry) => entry.installation.remoteKey,
        ).values(),
    ].map((copies) => {
        assert.isLengthAtLeast(copies, 1);
        const installed = removeDuplicates(copies.flatMap((copy) => copy.installation.installed));
        return {
            ...copies[0],
            installation: {
                ...copies[0].installation,
                installed,
                dismissed: removeDuplicates(
                    copies.flatMap((copy) => copy.installation.dismissed),
                ).filter((name) => !installed.includes(name)),
            },
            botIdRenames: removeDuplicates(
                [
                    ...copies.flatMap((copy) => {
                        return copy.botIdRenames.filter(({name}) => {
                            return copy.installation.installed.includes(name);
                        });
                    }),
                    ...copies.flatMap((copy) => copy.botIdRenames),
                ],
                ({name}) => name,
            ),
        };
    });
    const botIdRenames = migrated
        .flatMap((entry) => entry.botIdRenames)
        .filter(({from, to}) => from !== to)
        .map(({from, to}) => {
            return {
                from,
                to,
            };
        });
    function renameBotId(botId: string) {
        return botIdRenames.find(({from}) => from === botId)?.to || botId;
    }

    await awaitedForEach(migrated, async ({installation, legacyCheckout}) => {
        const checkout = storage.toCheckoutPath(createRepoId(installation.remoteKey));
        try {
            await moveIfExists({
                from: legacyCheckout,
                to: checkout,
            });
            /** A move interrupted before trusting its checkout trusts it on the next start. */
            if (await stat(checkout).catch(() => undefined)) {
                /** Trust is saved by path, so the old path still answers after the move. */
                if (await isFolderTrusted(legacyCheckout)) {
                    await saveFolderTrust({
                        folder: checkout,
                        isTrusted: true,
                    });
                }
                /**
                 * Build threads and git worktrees still name the old folder, and Build archives
                 * every thread whose folder is gone.
                 */
                await symlink(checkout, legacyCheckout).catch((error: unknown) => {
                    if (!hasErrorCode(error, 'EEXIST')) {
                        throw error;
                    }
                });
            }
        } catch (error) {
            log.warning(
                `Moving the bot checkout of ${installation.remoteKey} to ${checkout} failed, so it needs reinstalling: ${extractErrorMessage(error)}`,
            );
        }
    });
    const runs = await storage.readAllRuns();
    await awaitedForEach(botIdRenames, async ({from, to}) => {
        const botRuns = runs.get(from);
        /** No runs can also mean an unreadable file, which stays where it is. */
        if (botRuns?.length) {
            await storage.writeRuns({
                botId: to,
                runs: botRuns.map((run) => {
                    return {
                        ...run,
                        botId: to,
                    };
                }),
            });
            await storage.deleteRuns(from);
        }
        await moveIfExists({
            from: storage.toMemoryPath(from),
            to: storage.toMemoryPath(to),
        }).catch((error: unknown) => {
            log.warning(
                `Moving the memory of bot ${from} failed, so it starts without it: ${extractErrorMessage(error)}`,
            );
        });
    });
    const botEnvs = await storage.readBotEnvs();
    /** A file that can't be read gives no bots, and must not be replaced with an empty list. */
    if (botEnvs.bots.length) {
        await storage.writeBotEnvs({
            bots: botEnvs.bots.map((bot) => {
                return {
                    ...bot,
                    botId: renameBotId(bot.botId),
                };
            }),
        });
    }
    const aiThreads = await storage.readAiThreads();
    if (aiThreads.threads.length) {
        await storage.writeAiThreads({
            threads: aiThreads.threads.map((thread) => {
                return {
                    ...thread,
                    botId: renameBotId(thread.botId),
                };
            }),
        });
    }
    /** Every copy's, so bots of a copy that wasn't kept are cleaned up the next time bots list. */
    const remoteKeys = new Map(
        located.map(({installation}) => {
            return [
                installation.repoPath,
                installation.remoteKey,
            ];
        }),
    );
    /** Written last, since it's what marks the migration done. */
    await storage.writeBots({
        approvals: stored.approvals,
        bots: stored.bots.map((bot) => {
            return {
                ...bot,
                botId: renameBotId(bot.botId),
            };
        }),
        installations: migrated.map(({installation}) => installation),
        knownBots: (stored.knownBots || []).flatMap(({botId, repoPath}) => {
            const remoteKey = remoteKeys.get(repoPath);
            return remoteKey
                ? [
                      {
                          botId: renameBotId(botId),
                          remoteKey,
                      },
                  ]
                : [];
        }),
        threadOwnerRenames: botIdRenames,
    });
}
