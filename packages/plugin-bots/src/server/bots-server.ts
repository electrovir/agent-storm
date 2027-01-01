import {type BotAi} from '@agent-storm/bot/src/bot-ai.js';
import {
    agentStormCheckoutEnvVar,
    agentStormRunFlag,
    BotAiRunStatus,
    botCliCommand,
    BotRunResult,
    type BotArg,
    type BotList,
    type BotRunFile,
} from '@agent-storm/bot/src/protocol.js';
import {
    buildExportsKey,
    canAccessPane,
    getMemberAccess,
    PaneKind,
    RuntimeMode,
    ThreadOrigin,
    ThreadStatus,
    type BuildServerExports,
} from '@agent-storm/common';
import {definePluginServer, type PluginCallHandlers} from '@agent-storm/core/server';
import {
    usageExportsKey,
    type UsageServerExports,
} from '@agent-storm/plugin-usage/src/usage-exports.js';
import {assertWrap, check} from '@augment-vir/assert';
import {
    awaitedForEach,
    createBlockingInterval,
    createCuid2,
    extractErrorMessage,
    getObjectTypedEntries,
    getObjectTypedKeys,
    getOrSetFromMap,
    log,
    mapObject,
    omitObjectKeys,
    PromiseQueue,
    removeDuplicates,
    shellQuote,
    wait,
    type Overwrite,
    type SelectFrom,
} from '@augment-vir/common';
import {assertFolderTrusted, isFolderTrusted, writeFileAtomically} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {rm, stat} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {
    BotInstallAction,
    botPaneId,
    BotRunStatus,
    BotRunTrigger,
    botsApi,
    botsPluginId,
    BotState,
    BotUpdateStep,
    toBotScope,
    type BotQuestion,
    type BotRun,
    type BotSettings,
} from '../bots-api.js';
import {BotsNotificationName, botsNotificationTypes} from '../notification-types.js';
import {buildEfforts, buildProviders} from '../util/bot-ai-build.js';
import {findMissingBotArgs, toBotArgv} from '../util/bot-args.js';
import {dedupeSpendLimitReports} from '../util/bot-reports.js';
import {findStartOfDayTimestamp, isSpendLimitBypassed} from '../util/bot-spend-limit.js';
import {
    findAiThreadStartedAt,
    findLaneThread,
    listBotAiThreadIds,
    pruneAiThreads,
    resolveThreadLocation,
    splitRunEnv,
} from './bot-ai-threads.js';
import {startBotCallServer, type BotCallHandlers} from './bot-call-server.js';
import {createBotId, createRepoId, listRepoBots, readRepoConfig} from './bot-discovery.js';
import {
    BotCheckoutUnchangedError,
    findBotCandidates,
    needsDailyUpdate,
    prepareBotCheckout,
    readBotRemote,
    restoreInstallation,
} from './bot-installation.js';
import {
    findAiRunStop,
    findSpendBreach,
    isAiRunTimedOut,
    readBotLimits,
} from './bot-limits-check.js';
import {migrateModelSettings, readEntryModels} from './bot-model-settings.js';
import {
    createBotsStorage,
    type BotInstallation,
    type StoredAiThreads,
    type StoredBotEnvs,
    type StoredBots,
} from './bots-storage.js';
import {migrateBotIds} from './migrate-bot-ids.js';

const defaultBotSettings: Readonly<BotSettings> = {
    isEnabled: false,
    interval: undefined,
    ai: undefined,
    runtimeMode: RuntimeMode.Auto,
    limits: undefined,
};

/** How many lines one run's history entry keeps, so a chatty bot can't grow its file forever. */
const maxReportsPerRun = 500;

const runStatusFromResult: Readonly<Record<BotRunResult, BotRunStatus>> = {
    [BotRunResult.Succeeded]: BotRunStatus.Succeeded,
    [BotRunResult.NothingToDo]: BotRunStatus.NothingToDo,
    [BotRunResult.Failed]: BotRunStatus.Failed,
};

const isFailedRunStatus: Readonly<Record<BotRunStatus, boolean>> = {
    [BotRunStatus.Running]: false,
    [BotRunStatus.Succeeded]: false,
    [BotRunStatus.NothingToDo]: false,
    [BotRunStatus.Failed]: true,
    [BotRunStatus.Interrupted]: true,
    [BotRunStatus.Stopped]: false,
};

/** How many failed runs in a row turn a bot off. */
const maxFailuresInARow = 5;

/** How many of the newest runs failed since the last one that didn't. */
function countFailuresInARow(runs: ReadonlyArray<Readonly<BotRun>>) {
    const succeededIndex = runs.findIndex((run) => !isFailedRunStatus[run.status]);
    return succeededIndex === -1 ? runs.length : succeededIndex;
}

const aiRunStatuses: Readonly<Record<ThreadStatus, BotAiRunStatus>> = {
    [ThreadStatus.Idle]: BotAiRunStatus.Finished,
    [ThreadStatus.Running]: BotAiRunStatus.Running,
    [ThreadStatus.NeedsApproval]: BotAiRunStatus.Waiting,
    [ThreadStatus.Failed]: BotAiRunStatus.Failed,
};

const isThreadTurnGoing: Readonly<Record<ThreadStatus, boolean>> = {
    [ThreadStatus.Idle]: false,
    [ThreadStatus.Running]: true,
    [ThreadStatus.NeedsApproval]: true,
    [ThreadStatus.Failed]: false,
};

type KnownBot = Readonly<{
    botId: string;
    entry: Readonly<Overwrite<BotList['bots'][number], {args: BotArg[]}>>;
}>;

type KnownRepo = Readonly<{
    name: string;
    remoteKey: string;
    repoId: string;
    repoPath: string;
    configPath: string;
    sourcePath: string;
    checkout: string;
    candidates: ReturnType<typeof findBotCandidates>;
    listError: string | undefined;
    bots: ReadonlyArray<KnownBot>;
}>;

type ActiveRun = {
    runId: string;
    botId: string;
    token: string;
    checkout: string;
    /** As it was when the run started, so a config edited mid-run can't strand the run. */
    repoPath: string;
    /**
     * As the run reported it, else as it was when the run started, so a config edited mid-run can't
     * strand the run.
     */
    entry: KnownBot['entry'];
    /** The Shell tab the run's command was typed into, once it was. */
    shellSessionId: string | undefined;
    /** Epoch milliseconds of the run's last call, or of typing its command before its first. */
    heardAt: number;
    /** Whether the run has called Agent Storm yet. */
    isHeard: boolean;
    /** Set once the user stops the run, which stays active until its command and AI turns end. */
    isStopping: boolean;
};

type PendingQuestion = Readonly<
    BotQuestion & {
        runId: string;
    }
>;

type GivenAnswer = Readonly<{
    questionId: string;
    runId: string;
    answer: string | undefined;
}>;

export default definePluginServer({
    api: botsApi,
    async start({emit, dataDir, tempDir, host, waitForPlugin}) {
        await migrateBotIds(dataDir);
        const storage = createBotsStorage(dataDir);
        const [
            storedBots,
            storedBotEnvs,
            storedRuns,
            storedAiThreads,
        ] = await Promise.all([
            storage.readBots(),
            storage.readBotEnvs(),
            storage.readAllRuns(),
            storage.readAiThreads(),
        ]);
        const initialRepos: ReadonlyArray<KnownRepo> = [];

        const state: {
            stored: StoredBots;
            botEnvs: StoredBotEnvs;
            /** Newest first, by bot id. */
            runs: Map<string, BotRun[]>;
            aiThreads: StoredAiThreads['threads'];
            /** The AI runs Agent Storm stopped at a limit, by thread id, with why. */
            stoppedAiThreads: Map<string, NonNullable<ReturnType<typeof findAiRunStop>>>;
            repos: ReadonlyArray<KnownRepo>;
            /** Each repo's latest `listRepoBots` result, by repo path. */
            lists: Map<
                string,
                Readonly<{
                    hash: string;
                    /** Epoch milliseconds. */
                    listedAt: number;
                    list: BotList | undefined;
                    error: string | undefined;
                }>
            >;
            /** Pending run history writes, by bot id. */
            runWriteTimers: Map<string, ReturnType<typeof setTimeout>>;
            /** Epoch milliseconds of the last schedule pass. */
            lastScheduleAt: number;
            activeRuns: Map<string, ActiveRun>;
            questions: ReadonlyArray<PendingQuestion>;
            answers: GivenAnswer[];
            /** Each bot's shell lookup in progress, so two at once don't make two tabs. */
            shellLookups: Map<
                string,
                Promise<Readonly<{folder: string; scope: string; sessionId: string}>>
            >;
            isStopped: boolean;
            threadOwner: Readonly<{build: BuildServerExports; unregister: () => void}> | undefined;
            /**
             * Each bot thread's variables from the run that last sent it work, by thread id. Never
             * saved, so they can hold secrets, and a restarted app has none until the next run.
             */
            runThreadEnvs: Map<string, ReturnType<typeof splitRunEnv>['threadEnv']>;
            /** The bots that are on but missing required args, as of the last state change. */
            blockedBotIds: Set<string>;
        } = {
            stored: {
                ...storedBots,
                installations: storedBots.installations?.map(restoreInstallation) || [],
            },
            botEnvs: storedBotEnvs,
            runs: storedRuns,
            aiThreads: storedAiThreads.threads,
            stoppedAiThreads: new Map(),
            repos: initialRepos,
            lists: new Map(),
            runWriteTimers: new Map(),
            lastScheduleAt: Date.now(),
            activeRuns: new Map(),
            questions: [],
            answers: [],
            shellLookups: new Map(),
            blockedBotIds: new Set(),
            isStopped: false,
            threadOwner: undefined,
            runThreadEnvs: new Map(),
        };

        /** A run still marked running belongs to an app that stopped before it ended. */
        await Promise.all(
            [...state.runs.entries()].map(
                async ([
                    botId,
                    runs,
                ]) => {
                    if (!runs.some((run) => run.status === BotRunStatus.Running)) {
                        return;
                    }
                    const updated = runs.map((run) => {
                        return run.status === BotRunStatus.Running
                            ? {
                                  ...run,
                                  status: BotRunStatus.Interrupted,
                                  endedAt: run.endedAt ?? Date.now(),
                                  error:
                                      run.error || 'Agent Storm stopped while the run was going.',
                              }
                            : run;
                    });
                    state.runs.set(botId, updated);
                    await storage.writeRuns({
                        botId,
                        runs: updated,
                    });
                },
            ),
        );

        function emitStateChanged() {
            if (!state.isStopped) {
                emit('stateChanged', {});
                notifyNewlyBlockedBots().catch((error: unknown) => {
                    log.error(`Notifying of blocked bots failed: ${extractErrorMessage(error)}`);
                });
            }
        }

        /** Notifies once each time a bot that's on starts missing required args. */
        async function notifyNewlyBlockedBots() {
            const blockedBots = state.repos.flatMap((repo) => {
                return readRepoBotLists({
                    repo,
                    installed: installationFor(repo).installed,
                })
                    .installedBots.filter((bot) => {
                        return readSettings(bot.botId).isEnabled && findBotMissingArgs(bot).length;
                    })
                    .map((bot) => {
                        return {
                            repo,
                            bot,
                        };
                    });
            });
            const newlyBlocked = blockedBots.filter(({bot}) => !state.blockedBotIds.has(bot.botId));
            state.blockedBotIds = new Set(blockedBots.map(({bot}) => bot.botId));
            await Promise.all(
                newlyBlocked.map(async ({repo, bot}) => {
                    await host.notify({
                        type: botsNotificationTypes[BotsNotificationName.NeedsSetup],
                        title: `The ${bot.entry.name} bot can't run`,
                        body: `Set its ${findBotMissingArgs(bot).join(', ')} in its settings.`,
                        paths: [
                            botsPluginId,
                            bot.botId,
                        ],
                        folder: repo.repoPath,
                    });
                }),
            );
        }

        function visibleRepos() {
            const access = getMemberAccess(host.findRequestUser());
            return access
                ? state.repos.filter(({repoPath}) => access.folders.includes(repoPath))
                : state.repos;
        }

        function findBot(botId: string) {
            for (const repo of visibleRepos()) {
                const bot = repo.bots.find((known) => known.botId === botId);
                if (bot && installationFor(repo).installed.includes(bot.entry.name)) {
                    return {
                        repo,
                        bot,
                    };
                }
            }
            return undefined;
        }

        function requireBot(botId: string) {
            return assertWrap.isDefined(
                findBot(botId),
                'That bot is no longer in its repo config.',
            );
        }

        function requireRepo(repoPath: string) {
            return assertWrap.isDefined(
                visibleRepos().find((known) => known.repoPath === repoPath),
                'That repo has no bots in a .agent-storm/agent-storm.config file.',
            );
        }

        const botSettingsBySnapshot = new WeakMap<
            Readonly<StoredBots['bots']>,
            ReadonlyMap<string, Readonly<BotSettings>>
        >();

        function readSettings(botId: string) {
            const settingsById = getOrSetFromMap(botSettingsBySnapshot, state.stored.bots, () => {
                /** The first entry wins when a saved list repeats a bot ID. */
                return new Map(
                    state.stored.bots.toReversed().map(({botId: storedBotId, settings}) => {
                        return [
                            storedBotId,
                            settings,
                        ];
                    }),
                );
            });
            return settingsById.get(botId) || defaultBotSettings;
        }

        /** The Bots tab's settings for the bot's model named `modelName`, else its first model. */
        function readModelSettings({
            botId,
            entry,
            modelName,
        }: Readonly<{
            botId: string;
            entry: KnownBot['entry'];
            modelName: string | undefined;
        }>) {
            const name = modelName || readEntryModels(entry)[0]?.name;
            return name ? readSettings(botId).models?.[name] : undefined;
        }

        function readLimits(run: Readonly<ActiveRun>) {
            return readBotLimits({
                overrides: readSettings(run.botId).limits,
                defaults: run.entry.limits,
            });
        }

        const startedThreadIdsByRuns = new WeakMap<
            ReadonlyArray<Readonly<BotRun>>,
            ReadonlyArray<string>
        >();

        async function readBotCostToday({
            botId,
            usage,
        }: Readonly<{
            botId: string;
            usage: UsageServerExports | undefined;
        }>) {
            if (!usage) {
                return undefined;
            }
            const runs = state.runs.get(botId);
            return await usage.readThreadsCost({
                threadIds: [
                    ...listBotAiThreadIds({
                        threads: state.aiThreads,
                        botId,
                    }),
                    ...(runs
                        ? getOrSetFromMap(startedThreadIdsByRuns, runs, () => {
                              return runs.flatMap(({startedThreadIds}) => startedThreadIds);
                          })
                        : []),
                ],
                since: findStartOfDayTimestamp(),
            });
        }

        /** Why the bot's spend limit keeps it from running more AI, if it does. */
        async function findSpendLimitBreach(run: Readonly<ActiveRun>) {
            const maxSpendPerDayUsd = readLimits(run).maxSpendPerDayUsd;
            if (
                maxSpendPerDayUsd == undefined ||
                isSpendLimitBypassed({
                    bypassUntil: readSettings(run.botId).spendLimitBypassUntil,
                    now: Date.now(),
                })
            ) {
                return undefined;
            }
            const cost = await readBotCostToday({
                botId: run.botId,
                usage: await waitForPlugin(usageExportsKey),
            });
            const breach = findSpendBreach({
                maxSpendPerDayUsd,
                cost,
            });
            if (breach) {
                emitStateChanged();
            }
            return breach;
        }

        const botEnvsBySnapshot = new WeakMap<
            Readonly<StoredBotEnvs['bots']>,
            ReadonlyMap<string, StoredBotEnvs['bots'][number]['env']>
        >();

        function readBotEnv(botId: string) {
            const envsById = getOrSetFromMap(botEnvsBySnapshot, state.botEnvs.bots, () => {
                return new Map(
                    state.botEnvs.bots.toReversed().map(({botId: storedBotId, env}) => {
                        return [
                            storedBotId,
                            env,
                        ];
                    }),
                );
            });
            return envsById.get(botId) || {};
        }

        const updating = new Map<string, BotUpdateStep>();
        const discovery = new PromiseQueue();
        const installationsBySnapshot = new WeakMap<
            ReadonlyArray<Readonly<BotInstallation>>,
            ReadonlyMap<string, BotInstallation>
        >();

        function installationFor({
            remoteKey,
            repoPath,
        }: Readonly<SelectFrom<KnownRepo, {remoteKey: true; repoPath: true}>>): BotInstallation {
            const installations = state.stored.installations;
            const byRepo =
                installations &&
                getOrSetFromMap(installationsBySnapshot, installations, () => {
                    const index = new Map<string, BotInstallation>();
                    installations.forEach((installation) => {
                        getOrSetFromMap(index, installation.remoteKey, () => installation);
                    });
                    return index;
                });
            return (
                byRepo?.get(remoteKey) || {
                    remoteKey,
                    repoPath,
                    installed: [],
                    dismissed: [],
                    isAutoUpdateEnabled: false,
                    lastAttemptAt: 0,
                }
            );
        }

        const botListsByRepo = new WeakMap<
            KnownRepo,
            Readonly<{
                installedNames: ReadonlyArray<string> | undefined;
                installedBots: ReadonlyArray<KnownBot>;
                pendingBots: KnownRepo['candidates'];
            }>
        >();

        function readRepoBotLists({
            repo,
            installed,
        }: Readonly<{repo: KnownRepo; installed: ReadonlyArray<string>}>) {
            const installedNames = installed.length ? installed : undefined;
            const cached = botListsByRepo.get(repo);
            if (cached && cached.installedNames === installedNames) {
                return cached;
            }
            const installedNameSet = installedNames && new Set(installedNames);
            const lists = {
                installedNames,
                installedBots: installedNameSet
                    ? repo.bots.filter(({entry}) => installedNameSet.has(entry.name))
                    : [],
                pendingBots: installedNameSet
                    ? repo.candidates.filter(({name}) => !installedNameSet.has(name))
                    : repo.candidates,
            };
            botListsByRepo.set(repo, lists);
            return lists;
        }

        /** Every stored bot, with the given one turned off. */
        function turnOffStoredBot(botId: string | undefined) {
            return state.stored.bots.map((stored) => {
                return stored.botId === botId
                    ? {
                          ...stored,
                          settings: {
                              ...stored.settings,
                              isEnabled: false,
                          },
                      }
                    : stored;
            });
        }

        async function saveInstallation(
            installation: Readonly<BotInstallation>,
            disableBotId?: string,
        ) {
            await saveStoredBots({
                ...state.stored,
                installations: [
                    ...(state.stored.installations || []).filter(
                        (entry) => entry.remoteKey !== installation.remoteKey,
                    ),
                    installation,
                ],
                bots: turnOffStoredBot(disableBotId),
            });
        }

        function findNextRunAt({
            repo,
            bot,
            now,
        }: Readonly<{repo: KnownRepo; bot: KnownBot; now: number}>) {
            const settings = readSettings(bot.botId);
            if (
                !settings.isEnabled ||
                bot.entry.error ||
                findBotMissingArgs(bot).length ||
                state.activeRuns.has(bot.botId) ||
                updating.has(repo.repoPath)
            ) {
                return undefined;
            }
            const intervalDuration = settings.interval || bot.entry.interval;
            if (!intervalDuration) {
                return undefined;
            }
            const runs = state.runs.get(bot.botId) || [];
            const lastRun = runs[0];
            if (!lastRun) {
                return now;
            }
            const interval = convertDuration(intervalDuration, {
                milliseconds: true,
            }).milliseconds;
            /**
             * Each failure in a row doubles the wait, so a broken bot doesn't notify every
             * interval.
             */
            const backoff = Math.min(
                interval * 2 ** Math.max(countFailuresInARow(runs) - 1, 0),
                convertDuration(
                    {
                        hours: 6,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            );
            return lastRun.startedAt + Math.max(interval, backoff);
        }

        const missingArgsByBot = new WeakMap<
            KnownBot,
            Readonly<{argValues: BotSettings['argValues']; missingArgs: ReadonlyArray<string>}>
        >();

        function findBotMissingArgs(bot: KnownBot) {
            const argValues = readSettings(bot.botId).argValues;
            const cached = missingArgsByBot.get(bot);
            if (cached && cached.argValues === argValues) {
                return cached.missingArgs;
            }
            const missingArgs = findMissingBotArgs({
                args: bot.entry.args,
                argValues,
            });
            missingArgsByBot.set(bot, {
                argValues,
                missingArgs,
            });
            return missingArgs;
        }

        const waitingBotIdsByQuestions = new WeakMap<
            ReadonlyArray<PendingQuestion>,
            ReadonlySet<PendingQuestion['botId']>
        >();

        function findBotState(bot: KnownBot) {
            const lastRun = state.runs.get(bot.botId)?.[0];
            if (
                state.questions.length &&
                getOrSetFromMap(waitingBotIdsByQuestions, state.questions, () => {
                    return new Set(state.questions.map(({botId}) => botId));
                }).has(bot.botId)
            ) {
                return BotState.Waiting;
            } else if (state.activeRuns.has(bot.botId)) {
                return BotState.Running;
            } else if (findBotMissingArgs(bot).length) {
                return BotState.NeedsSetup;
            } else if (!readSettings(bot.botId).isEnabled) {
                return BotState.Off;
            } else if (lastRun && isFailedRunStatus[lastRun.status]) {
                return BotState.Failed;
            } else {
                return BotState.Idle;
            }
        }

        async function toBotInfo({
            repo,
            bot,
            waitForUsage,
        }: Readonly<{
            repo: KnownRepo;
            bot: KnownBot;
            waitForUsage: () => Promise<UsageServerExports | undefined>;
        }>) {
            const settings = readSettings(bot.botId);
            const maxSpendPerDayUsd = readBotLimits({
                overrides: settings.limits,
                defaults: bot.entry.limits,
            }).maxSpendPerDayUsd;
            const spendBreach =
                maxSpendPerDayUsd == undefined
                    ? undefined
                    : findSpendBreach({
                          maxSpendPerDayUsd,
                          cost: await readBotCostToday({
                              botId: bot.botId,
                              usage: await waitForUsage(),
                          }),
                      });
            return {
                botId: bot.botId,
                name: bot.entry.name,
                description: bot.entry.description,
                defaultInterval: bot.entry.interval || undefined,
                models: readEntryModels(bot.entry),
                defaultLimits: bot.entry.limits || undefined,
                loadError: bot.entry.error || undefined,
                args: bot.entry.args,
                settings,
                env: readBotEnv(bot.botId),
                state: findBotState(bot),
                nextRunAt: findNextRunAt({
                    repo,
                    bot,
                    now: Date.now(),
                }),
                lastRun: state.runs.get(bot.botId)?.[0],
                aiThreadIds: listBotAiThreadIds({
                    threads: state.aiThreads,
                    botId: bot.botId,
                }),
                spendBreach,
            };
        }

        async function readSource({
            folder,
            repoPath,
        }: Readonly<{folder: string; repoPath: string}>) {
            if (
                !(await isFolderTrusted(repoPath)) ||
                (folder !== repoPath && !(await isFolderTrusted(folder)))
            ) {
                return undefined;
            }
            const config = await readRepoConfig(folder, host.loadFolderSettings);
            /**
             * A TS or JS config isn't run before approval, so its bot names are unknown and a text
             * match for a `bots` key stands in.
             */
            if (!config || (!config.botNames?.length && !/\bbots['"]?\s*:/.test(config.contents))) {
                return undefined;
            }
            return {
                folder,
                repoPath,
                remote: await readBotRemote(folder),
                names: config.botNames || [],
                configPath: config.configPath,
            };
        }

        async function readRepo({
            sources,
            isForced,
        }: Readonly<{
            sources: ReadonlyArray<NonNullable<Awaited<ReturnType<typeof readSource>>>>;
            isForced: boolean;
        }>) {
            const firstSource = assertWrap.isDefined(sources[0]);
            const remoteKey = firstSource.remote.key;
            const installation = installationFor({
                remoteKey,
                repoPath: firstSource.repoPath,
            });
            const source =
                sources.find((candidate) => candidate.repoPath === installation.repoPath) ||
                firstSource;
            const repoPath = source.repoPath;
            const repoId = createRepoId(remoteKey);
            const checkout = storage.toCheckoutPath(repoId);
            const discovered = sources.flatMap(({names}) => names);
            const base = {
                name: source.remote.name,
                remoteKey,
                repoId,
                repoPath,
                sourcePath: source.folder,
                candidates: findBotCandidates({
                    discovered,
                }),
                checkout,
                configPath: source.configPath,
                listError: installation.setupError || undefined,
                bots: [],
            };
            if (!installation.lastAttemptAt || installation.setupError) {
                return base;
            }
            try {
                await assertFolderTrusted(checkout);
                const config = assertWrap.isDefined(
                    await readRepoConfig(checkout, host.loadFolderSettings),
                    'No bot config in the bot checkout.',
                );
                const repo = {
                    ...base,
                    configPath: config.configPath,
                };
                const cached = state.lists.get(repoPath);
                /**
                 * A failed list is retried less often than discovery runs, since each try spawns
                 * Node.
                 */
                const listed =
                    cached &&
                    !isForced &&
                    cached.hash === config.hash &&
                    (cached.list ||
                        Date.now() - cached.listedAt <
                            convertDuration(
                                {
                                    minutes: 10,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds)
                        ? cached
                        : await listRepoBots({
                              repoPath: checkout,
                              agentStormCheckoutPath: host.readAgentStormCheckoutPath(),
                          }).then(
                              (list) => {
                                  return {
                                      hash: config.hash,
                                      listedAt: Date.now(),
                                      list,
                                      error: undefined,
                                  };
                              },
                              (error: unknown) => {
                                  return {
                                      hash: config.hash,
                                      listedAt: Date.now(),
                                      list: undefined,
                                      error: [
                                          "Couldn't list the repo's bots. Is @agent-storm/bot installed at the repo root?",
                                          extractErrorMessage(error),
                                      ].join(' '),
                                  };
                              },
                          );
                state.lists.set(repoPath, listed);
                return {
                    ...repo,
                    listError: listed.error,
                    candidates: findBotCandidates({
                        discovered,
                        listed: listed.list?.bots.map(({name}) => name),
                        configured: config.botNames,
                    }),
                    bots:
                        listed.list?.bots.map((entry) => {
                            return {
                                botId: createBotId({
                                    repoKey: remoteKey,
                                    name: entry.name,
                                }),
                                entry: {
                                    ...entry,
                                    args: entry.args || [],
                                },
                            };
                        }) || [],
                };
            } catch (error) {
                return {
                    ...base,
                    listError: extractErrorMessage(error),
                };
            }
        }

        async function discover(isForced: boolean) {
            const folders = await host.listFolders();
            const sources = (
                await Promise.all(
                    folders
                        .filter((folder) => !folder.isWorktreeRoot)
                        .map(async (folder) => {
                            return await readSource({
                                folder: folder.path,
                                repoPath: folder.parentRepoPath || folder.path,
                            }).catch(() => undefined);
                        }),
                )
            ).filter(check.isDefined);
            const detached = await Promise.all(
                (state.stored.installations || []).map(
                    async ({remoteKey, repoPath, lastAttemptAt}) => {
                        if (
                            !lastAttemptAt ||
                            sources.some((source) => source.repoPath === repoPath) ||
                            /** A moved or deleted folder gives way to a copy in the sidebar. */
                            (sources.some((source) => source.remote.key === remoteKey) &&
                                !(await stat(repoPath).catch(() => undefined))) ||
                            !(await isFolderTrusted(repoPath))
                        ) {
                            return undefined;
                        }
                        const folder = storage.toCheckoutPath(createRepoId(remoteKey));
                        if (!(await isFolderTrusted(folder))) {
                            return undefined;
                        }
                        const remote = await readBotRemote(folder).catch(() => undefined);
                        return (
                            remote && {
                                folder,
                                repoPath,
                                remote: {
                                    ...remote,
                                    key: remoteKey,
                                },
                                names: [],
                                configPath: '',
                            }
                        );
                    },
                ),
            );
            const grouped = Map.groupBy(
                [
                    ...sources,
                    ...detached.filter(check.isDefined),
                ],
                (source) => source.remote.key,
            );
            const repos = await Promise.all(
                [...grouped.values()].map(async (copies) => {
                    return await readRepo({
                        sources: copies,
                        isForced,
                    });
                }),
            );
            if (state.repos === initialRepos || isForced || !check.deepEquals(state.repos, repos)) {
                state.repos = repos;
                emitStateChanged();
            }
            await pruneLeftovers();
            await migrateStoredModelSettings();
        }

        /** Moves each listed bot's settings from before bots had several models into its models. */
        async function migrateStoredModelSettings() {
            const entriesById = new Map(
                state.repos.flatMap((repo) => {
                    return repo.bots.map((bot) => {
                        return [
                            bot.botId,
                            bot.entry,
                        ] as const;
                    });
                }),
            );
            const bots = state.stored.bots.map((stored) => {
                const entry = entriesById.get(stored.botId);
                const settings =
                    entry &&
                    migrateModelSettings({
                        settings: stored.settings,
                        modelNames: readEntryModels(entry).map(({name}) => name),
                    });
                return settings && settings !== stored.settings
                    ? {
                          ...stored,
                          settings,
                      }
                    : stored;
            });
            if (bots.some((stored, index) => stored !== state.stored.bots[index])) {
                await saveStoredBots({
                    ...state.stored,
                    bots,
                });
            }
        }

        /**
         * Forgets bots their config no longer lists. Only repos whose bots were just listed count,
         * since failed setup or discovery says nothing about which bots remain.
         */
        async function pruneLeftovers() {
            const listedRepos = state.repos.filter((repo) => {
                return installationFor(repo).lastAttemptAt && !repo.listError;
            });
            const listedRemoteKeys = new Set(listedRepos.map(({remoteKey}) => remoteKey));
            const listedBots = listedRepos.flatMap((repo) => {
                return repo.bots.map((bot) => {
                    return {
                        botId: bot.botId,
                        remoteKey: repo.remoteKey,
                    };
                });
            });
            const knownBots = state.stored.knownBots || [];
            const listedBotIds = new Set(listedBots.map(({botId}) => botId));
            const knownBotIds = new Set(knownBots.map(({botId}) => botId));
            const goneBotIds = knownBots
                .filter((known) => {
                    return (
                        listedRemoteKeys.has(known.remoteKey) &&
                        !listedBotIds.has(known.botId) &&
                        !state.activeRuns.has(known.botId)
                    );
                })
                .map((known) => known.botId);
            const newBots = listedBots.filter((listed) => {
                return !knownBotIds.has(listed.botId);
            });
            if (!goneBotIds.length && !newBots.length) {
                return;
            }
            const goneBotIdSet = new Set(goneBotIds);
            await saveStoredBots({
                ...state.stored,
                bots: state.stored.bots.filter((stored) => !goneBotIdSet.has(stored.botId)),
                knownBots: [
                    ...knownBots.filter((known) => !goneBotIdSet.has(known.botId)),
                    ...newBots,
                ],
                notifiedQuestions: state.stored.notifiedQuestions?.filter(
                    (entry) => !goneBotIdSet.has(entry.botId),
                ),
            });
            if (!goneBotIds.length) {
                return;
            }
            state.botEnvs = {
                bots: state.botEnvs.bots.filter((stored) => !goneBotIdSet.has(stored.botId)),
            };
            replaceAiThreads(state.aiThreads.filter((thread) => !goneBotIdSet.has(thread.botId)));
            goneBotIds.forEach((botId) => {
                clearTimeout(state.runWriteTimers.get(botId));
                state.runWriteTimers.delete(botId);
                state.runs.delete(botId);
            });
            await Promise.all([
                storage.writeBotEnvs(state.botEnvs),
                storage.writeAiThreads({
                    threads: state.aiThreads,
                }),
                ...goneBotIds.map(async (botId) => await storage.deleteRuns(botId)),
            ]);
        }

        function findRepoActiveRuns(repoPath: string) {
            return [...state.activeRuns.values()].filter((run) => run.repoPath === repoPath);
        }

        async function updateCheckout(repo: KnownRepo, isInstall: boolean) {
            if (updating.has(repo.repoPath)) {
                throw new Error('This checkout is already updating.');
            }
            function setUpdateStep(step: BotUpdateStep) {
                updating.set(repo.repoPath, step);
                emitStateChanged();
            }
            /** Set before waiting, since it keeps new runs from starting. */
            setUpdateStep(BotUpdateStep.WaitingForRuns);
            try {
                while (findRepoActiveRuns(repo.repoPath).length) {
                    await wait({
                        milliseconds: 250,
                    });
                    if (state.isStopped) {
                        throw new Error('Agent Storm stopped before the update started.');
                    }
                }
                setUpdateStep(BotUpdateStep.Waiting);
                await queueDiscovery(false, async () => {
                    const installation = installationFor(repo);
                    const lastAttemptAt = Date.now();
                    if (installation.lastAttemptAt) {
                        await saveInstallation(
                            restoreInstallation({
                                ...installation,
                                lastAttemptAt,
                                setupError: 'Setup was interrupted. Retry to finish installing.',
                            }),
                        );
                    }
                    state.lists.delete(repo.repoPath);
                    try {
                        await prepareBotCheckout({
                            ...repo,
                            loadSettings: host.loadSettings,
                            readConfigFileFresh: host.readConfigFileFresh,
                            isInstall,
                            onStep: setUpdateStep,
                        });
                    } catch (error) {
                        if (
                            error instanceof BotCheckoutUnchangedError &&
                            installation.lastAttemptAt
                        ) {
                            await saveInstallation({
                                ...installation,
                                lastAttemptAt,
                            });
                        } else if (installation.installed.length) {
                            await saveInstallation({
                                ...installationFor(repo),
                                setupError: extractErrorMessage(error),
                            });
                        }
                        throw error;
                    }
                    await saveInstallation({
                        ...installationFor(repo),
                        lastAttemptAt,
                        setupError: undefined,
                    });
                    setUpdateStep(BotUpdateStep.ListingBots);
                });
            } finally {
                updating.delete(repo.repoPath);
                emitStateChanged();
            }
        }

        /**
         * Runs after any discovery in progress, so an older one can't land last. Runs as the app,
         * not as the caller: the queue runs every item in the request context of whoever started
         * it, and discovery must list every user's folders. Readers filter per request.
         */
        async function queueDiscovery(isForced: boolean, prepare?: () => Promise<void>) {
            await discovery.add(async () => {
                await host.runAsOwner(undefined, async () => {
                    try {
                        await prepare?.();
                    } finally {
                        await discover(isForced).catch((error: unknown) => {
                            log.error(`Bots discovery failed: ${extractErrorMessage(error)}`);
                        });
                    }
                });
            });
        }

        async function writeRuns(botId: string) {
            clearTimeout(state.runWriteTimers.get(botId));
            state.runWriteTimers.delete(botId);
            if (!state.isStopped) {
                emit('runsChanged', {
                    botId,
                });
            }
            await storage.writeRuns({
                botId,
                runs: state.runs.get(botId) || [],
            });
        }

        async function saveRuns(botId: string, update: (runs: BotRun[]) => BotRun[]) {
            state.runs.set(botId, update(state.runs.get(botId) || []));
            await writeRuns(botId);
        }

        function changeRun(
            {botId, runId}: Readonly<{botId: string; runId: string}>,
            update: (run: BotRun) => BotRun,
        ) {
            state.runs.set(
                botId,
                (state.runs.get(botId) || []).map((run) => (run.id === runId ? update(run) : run)),
            );
        }

        async function updateRun(
            run: Readonly<{botId: string; runId: string}>,
            update: (run: BotRun) => BotRun,
        ) {
            changeRun(run, update);
            await writeRuns(run.botId);
        }

        /** Saved shortly after, so a bot reporting many lines at once costs one write. */
        function appendReport(run: Readonly<{botId: string; runId: string}>, line: string) {
            changeRun(run, (stored) => {
                return {
                    ...stored,
                    reports: dedupeSpendLimitReports([
                        ...stored.reports,
                        line,
                    ]).slice(-maxReportsPerRun),
                };
            });
            if (state.runWriteTimers.has(run.botId)) {
                return;
            }
            state.runWriteTimers.set(
                run.botId,
                setTimeout(
                    async () => {
                        try {
                            await writeRuns(run.botId);
                        } catch (error) {
                            log.error(
                                `Couldn't save a bot's run history: ${extractErrorMessage(error)}`,
                            );
                        }
                    },
                    convertDuration(
                        {
                            seconds: 1,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds,
                ),
            );
        }

        function toRunFilePath(runId: string) {
            return join(tempDir, `${runId}.json`);
        }

        async function saveStoredBots(stored: StoredBots) {
            state.stored = stored;
            emitStateChanged();
            await storage.writeBots(stored);
        }

        async function clearNotifiedQuestion(botId: string) {
            const existing = state.stored.notifiedQuestions || [];
            if (!existing.some((entry) => entry.botId === botId)) {
                return false;
            }
            await saveStoredBots({
                ...state.stored,
                notifiedQuestions: existing.filter((entry) => entry.botId !== botId),
            });
            return true;
        }

        async function lookUpBotShell(botId: string) {
            const {repo} = requireBot(botId);
            const scope = toBotScope(botId);
            function findSession(sessions: Awaited<ReturnType<typeof host.getFolderSessions>>) {
                return sessions[PaneKind.Shell].find((session) => session.scope === scope);
            }
            const session =
                findSession(await host.getFolderSessions(repo.repoPath)) ||
                findSession(
                    await host.createFolderSession({
                        folder: repo.repoPath,
                        kind: PaneKind.Shell,
                        scope,
                    }),
                );
            return {
                folder: repo.repoPath,
                scope,
                sessionId: assertWrap.isDefined(session, "Couldn't make the bot's shell tab.").id,
            };
        }

        async function ensureBotShell(botId: string) {
            const pending = state.shellLookups.get(botId) || lookUpBotShell(botId);
            state.shellLookups.set(botId, pending);
            try {
                return await pending;
            } finally {
                state.shellLookups.delete(botId);
            }
        }

        async function finishRun({
            activeRun,
            status,
            error,
        }: Readonly<{
            activeRun: Readonly<ActiveRun>;
            status: BotRunStatus;
            error: string | undefined;
        }>) {
            if (state.activeRuns.get(activeRun.botId) !== activeRun) {
                return;
            }
            state.activeRuns.delete(activeRun.botId);
            state.questions = state.questions.filter(
                (question) => question.runId !== activeRun.runId,
            );
            state.answers = state.answers.filter((answer) => answer.runId !== activeRun.runId);
            findRunAiThreadIds(activeRun).forEach((threadId) => {
                state.stoppedAiThreads.delete(threadId);
            });
            await updateRun(activeRun, (run) => {
                return {
                    ...run,
                    status,
                    endedAt: Date.now(),
                    error,
                };
            }).finally(emitStateChanged);
            /** The CLI deletes it once read, so it is only left when the command never started. */
            await rm(toRunFilePath(activeRun.runId), {
                force: true,
            });
            if (status === BotRunStatus.Succeeded || status === BotRunStatus.NothingToDo) {
                await clearNotifiedQuestion(activeRun.botId);
            }
            if (isFailedRunStatus[status]) {
                const failureCount = countFailuresInARow(state.runs.get(activeRun.botId) || []);
                /**
                 * Checks for a multiple since the count keeps growing after the user turns the bot
                 * back on, and one more failure shouldn't turn it right back off.
                 */
                const isTurningOff =
                    readSettings(activeRun.botId).isEnabled &&
                    failureCount % maxFailuresInARow === 0;
                if (isTurningOff) {
                    appendReport(
                        activeRun,
                        `Turned the bot off after ${failureCount} failed runs in a row.`,
                    );
                    await saveStoredBots({
                        ...state.stored,
                        bots: turnOffStoredBot(activeRun.botId),
                    });
                }
                const reason = error || 'The run failed.';
                await host.notify({
                    type: botsNotificationTypes[BotsNotificationName.RunFailed],
                    title: isTurningOff
                        ? `The ${activeRun.entry.name} bot was turned off`
                        : `The ${activeRun.entry.name} bot failed`,
                    body: isTurningOff
                        ? `It failed ${failureCount} runs in a row. Last error: ${reason}`
                        : reason,
                    paths: [
                        botsPluginId,
                        activeRun.botId,
                    ],
                    folder: activeRun.repoPath,
                });
            }
        }

        async function startRun({
            botId,
            trigger,
        }: Readonly<{botId: string; trigger: BotRunTrigger}>) {
            const {repo, bot} = requireBot(botId);
            await assertFolderTrusted(repo.repoPath);
            await assertFolderTrusted(repo.checkout);
            if (
                updating.has(repo.repoPath) ||
                installationFor(repo).setupError ||
                requireBot(botId).repo !== repo
            ) {
                throw new Error('The bot checkout is changing. Try again.');
            } else if (state.activeRuns.has(botId)) {
                throw new Error('The bot is already running.');
            }
            const runId = randomUUID();
            const now = Date.now();
            const activeRun: ActiveRun = {
                runId,
                botId,
                token: randomBytes(32).toString('hex'),
                repoPath: repo.repoPath,
                checkout: repo.checkout,
                entry: bot.entry,
                shellSessionId: undefined,
                heardAt: now,
                isHeard: false,
                isStopping: false,
            };
            state.activeRuns.set(botId, activeRun);
            try {
                await saveRuns(botId, (runs) => {
                    return [
                        {
                            id: runId,
                            botId,
                            trigger,
                            status: BotRunStatus.Running,
                            startedAt: now,
                            endedAt: undefined,
                            reports: [],
                            aiThreadIds: [],
                            startedThreadIds: [],
                            error: undefined,
                        },
                        ...runs,
                    ];
                });
                emitStateChanged();
                if (!(await readRepoConfig(repo.checkout))) {
                    await queueDiscovery(false);
                    throw new Error(
                        'The repo no longer has bots in a .agent-storm/agent-storm.config file.',
                    );
                }
                const shell = await ensureBotShell(botId);
                if (
                    await host.isPaneRunningCommand({
                        folder: shell.folder,
                        kind: PaneKind.Shell,
                        sessionId: shell.sessionId,
                    })
                ) {
                    throw new Error(
                        "The bot's Shell tab is still running something. Stop it there, then run the bot again.",
                    );
                }
                const runFilePath = toRunFilePath(runId);
                await writeFileAtomically({
                    path: runFilePath,
                    contents: JSON.stringify({
                        url: callServer.url,
                        token: activeRun.token,
                        runId,
                        ai: readModelSettings({
                            botId,
                            entry: bot.entry,
                            modelName: undefined,
                        })?.ai,
                        models: mapObject(readSettings(botId).models || {}, (modelName, model) => {
                            return model.ai
                                ? {
                                      key: modelName,
                                      value: model.ai,
                                  }
                                : undefined;
                        }),
                        env: {
                            ...readBotEnv(botId),
                            [agentStormCheckoutEnvVar]: host.readAgentStormCheckoutPath() || '',
                        },
                        interval: readSettings(botId).interval || bot.entry.interval,
                        memoryDir: storage.toMemoryPath(botId),
                    } satisfies BotRunFile),
                    mode: 0o600,
                });
                if (activeRun.isStopping) {
                    /** Stopping the run may have deleted this file before it was written. */
                    await rm(runFilePath, {
                        force: true,
                    });
                    return;
                }
                activeRun.shellSessionId = shell.sessionId;
                activeRun.heardAt = Date.now();
                await host.sendPaneText({
                    folder: shell.folder,
                    kind: PaneKind.Shell,
                    sessionId: shell.sessionId,
                    text: [
                        'cd',
                        shellQuote(repo.checkout),
                        '&&',
                        botCliCommand,
                        `--${agentStormRunFlag}`,
                        shellQuote(runFilePath),
                        shellQuote(bot.entry.name),
                        ...toBotArgv({
                            args: bot.entry.args,
                            argValues: readSettings(botId).argValues,
                        }).map(shellQuote),
                    ].join(' '),
                });
            } catch (error) {
                await finishRun({
                    activeRun,
                    status: BotRunStatus.Failed,
                    error: `Couldn't start the run: ${extractErrorMessage(error)}`,
                });
            }
        }

        function findRunAiThreadIds(run: Readonly<{botId: string; runId: string}>) {
            return (
                state.runs.get(run.botId)?.find((stored) => stored.id === run.runId)?.aiThreadIds ||
                []
            );
        }

        async function requireBuild() {
            return assertWrap.isDefined(
                await registerThreadOwner(),
                'Turn on Build for bots to run AI.',
            );
        }

        /**
         * Replaces the tracked AI threads, forgetting the run variables of each thread dropped.
         * Build reads a tracked thread's run variables each time it starts the thread's session
         * again, so they can't be forgotten any sooner.
         */
        function replaceAiThreads(threads: ReadonlyArray<StoredAiThreads['threads'][number]>) {
            const retainedThreadIds = new Set(threads.map(({threadId}) => threadId));
            state.aiThreads.forEach(({threadId}) => {
                if (!retainedThreadIds.has(threadId)) {
                    state.runThreadEnvs.delete(threadId);
                }
            });
            state.aiThreads = [
                ...threads,
            ];
        }

        /**
         * Puts a line naming the bot above a message it sends to a sidebar thread, the way
         * `send_to_thread` names its sender, so the user and the thread's agent both see where the
         * message came from.
         */
        function labelBotMessage({
            run,
            text,
        }: Readonly<{
            run: Readonly<SelectFrom<ActiveRun, {entry: {name: true}; repoPath: true}>>;
            text: string;
        }>) {
            return [
                `From the "${run.entry.name}" bot in ${basename(run.repoPath)}, which Agent Storm's Bots plugin runs.`,
                text,
            ].join('\n\n');
        }

        /** Starts a Build thread in the run's repo, on the run's model and its bot's settings. */
        async function startRunThread({
            run,
            ai,
            modelName,
            threadEnv,
            workingDirectory,
            ...params
        }: Readonly<
            SelectFrom<
                Parameters<BuildServerExports['startPluginThread']>[0],
                {
                    origin: true;
                    text: true;
                    isInWorktree: true;
                    title: true;
                    workingDirectory: true;
                    isUnattended: true;
                    tools: true;
                }
            > & {
                run: Readonly<ActiveRun>;
                ai: Readonly<BotAi>;
                /** Unset from a bot CLI too old to send it, which means the bot's first model. */
                modelName: string | undefined;
                threadEnv: ReturnType<typeof splitRunEnv>['threadEnv'];
            }
        >) {
            const runSettings = readSettings(run.botId);
            const modelSettings = readModelSettings({
                botId: run.botId,
                entry: run.entry,
                modelName,
            });
            const location = await resolveThreadLocation({
                repoPath: run.repoPath,
                workingDirectory,
                origin: params.origin,
                findFolderRepoPath: host.findFolderRepoPath,
                assertTrusted: assertFolderTrusted,
            });
            const threadId = createCuid2();
            state.runThreadEnvs.set(threadId, threadEnv);
            return await (
                await requireBuild()
            ).startPluginThread({
                ...params,
                threadId,
                ...location,
                provider: buildProviders[ai.provider],
                model: ai.model,
                effort: ai.effort ? buildEfforts[ai.effort] : undefined,
                speedTier: modelSettings?.speedTier || undefined,
                isUltracodeEnabled: modelSettings?.isUltracodeEnabled,
                authMethodId: modelSettings?.authMethodId || undefined,
                runtimeMode: runSettings.runtimeMode,
                pluginId: botsPluginId,
                ownerId: run.botId,
            });
        }

        async function registerThreadOwner() {
            const build = await waitForPlugin(buildExportsKey);
            if (state.isStopped) {
                return undefined;
            } else if (state.threadOwner?.build !== build) {
                const ownerRenames = state.stored.threadOwnerRenames;
                if (build && ownerRenames?.length) {
                    await awaitedForEach(ownerRenames, async (rename) => {
                        await build.renamePluginThreadOwner({
                            ...rename,
                            pluginId: botsPluginId,
                        });
                    });
                    await saveStoredBots({
                        ...state.stored,
                        threadOwnerRenames: undefined,
                    });
                }
                const nextThreadOwner = build && {
                    build,
                    unregister: build.registerThreadOwner({
                        pluginId: botsPluginId,
                        readEnv({ownerId, threadId}) {
                            const threadEnv = state.runThreadEnvs.get(threadId);
                            return {
                                env: {
                                    ...threadEnv?.env,
                                    ...readBotEnv(ownerId),
                                },
                                mcpServerEnvs: threadEnv?.mcpServerEnvs || {},
                            };
                        },
                    }),
                };
                state.threadOwner?.unregister();
                state.threadOwner = nextThreadOwner;
            }
            return build;
        }

        /** Ends the run's command and its AI turns before the run itself. */
        async function stopRunForUpdate(run: ActiveRun) {
            run.isStopping = true;
            if (run.shellSessionId) {
                await host.killPaneSession({
                    folder: run.repoPath,
                    kind: PaneKind.Shell,
                    sessionId: run.shellSessionId,
                });
            }
            const build = await waitForPlugin(buildExportsKey);
            await Promise.all(
                findRunAiThreadIds(run).map(async (threadId) => {
                    const thread = await build?.readPluginThread(threadId);
                    if (thread && isThreadTurnGoing[thread.status]) {
                        await build?.interruptPluginThread(threadId);
                    }
                }),
            );
            appendReport(run, 'Stopped to update the bots of this repo.');
            await finishRun({
                activeRun: run,
                status: BotRunStatus.Stopped,
                error: undefined,
            });
        }

        /** Stops each run's AI turn that went past its bot's time or spend limit. */
        async function enforceAiLimits() {
            const build = await waitForPlugin(buildExportsKey);
            if (!build) {
                return;
            }
            /** A bot with lanes has one AI run going per lane. */
            await Promise.all(
                [...state.activeRuns.values()]
                    .flatMap((run) => {
                        const limits = readLimits(run);
                        if (!limits.maxAiRunDuration && limits.maxSpendPerDayUsd == undefined) {
                            return [];
                        }
                        return findRunAiThreadIds(run).map((threadId) => {
                            return {
                                run,
                                threadId,
                            };
                        });
                    })
                    .map(async ({run, threadId}) => {
                        if (state.stoppedAiThreads.has(threadId)) {
                            return;
                        }
                        const thread = await build.readPluginThread(threadId);
                        if (!thread || !isThreadTurnGoing[thread.status]) {
                            return;
                        }
                        const maxAiRunDuration = readLimits(run).maxAiRunDuration;
                        const isTimedOut =
                            !!maxAiRunDuration &&
                            isAiRunTimedOut({
                                maxAiRunDuration,
                                startedAt: findAiThreadStartedAt({
                                    threads: state.aiThreads,
                                    threadId,
                                }),
                                now: Date.now(),
                            });
                        const stop = findAiRunStop({
                            isTimedOut,
                            spendBreach: isTimedOut ? undefined : await findSpendLimitBreach(run),
                        });
                        if (!stop || state.stoppedAiThreads.has(threadId)) {
                            return;
                        }
                        state.stoppedAiThreads.set(threadId, stop);
                        try {
                            await build.interruptPluginThread(threadId);
                        } catch (error) {
                            if (state.stoppedAiThreads.get(threadId) === stop) {
                                state.stoppedAiThreads.delete(threadId);
                            }
                            throw error;
                        }
                        if (state.stoppedAiThreads.get(threadId) === stop) {
                            appendReport(run, stop.reason);
                        }
                    }),
            );
        }

        /** Why the run is over though it never said so, if it is. */
        async function findRunEnding(run: Readonly<ActiveRun>, now: number) {
            const quietFor = now - run.heardAt;
            /**
             * A running CLI calls in more often than every 30 seconds, so a quieter one may have
             * exited. Windows can't tell whether the shell runs a command, so there only the quiet
             * limits below apply.
             */
            const hasShellExited =
                process.platform !== 'win32' &&
                !!run.shellSessionId &&
                quietFor >
                    convertDuration(
                        {
                            seconds: 30,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds &&
                !(await host
                    .isPaneRunningCommand({
                        folder: run.repoPath,
                        kind: PaneKind.Shell,
                        sessionId: run.shellSessionId,
                    })
                    .catch(() => true));
            if (hasShellExited) {
                return run.isHeard
                    ? {
                          status: BotRunStatus.Interrupted,
                          error: "The bot's command ended before it finished its run. Its Shell tab shows why.",
                      }
                    : {
                          status: BotRunStatus.Failed,
                          error: "The bot's command exited before it reached Agent Storm. Its Shell tab shows why.",
                      };
            }
            /** Before its first call the command may still be installing or compiling. */
            const maxQuiet = convertDuration(
                run.isHeard
                    ? {
                          minutes: 2,
                      }
                    : {
                          minutes: 10,
                      },
                {
                    milliseconds: true,
                },
            ).milliseconds;
            if (quietFor <= maxQuiet) {
                return undefined;
            }
            return {
                status: BotRunStatus.Interrupted,
                error: run.isHeard
                    ? 'Agent Storm stopped hearing from the run.'
                    : "The bot's command didn't reach Agent Storm in time.",
            };
        }

        async function runSchedule() {
            /** A restarted Build has forgotten the reader. */
            await registerThreadOwner();
            if (state.isStopped) {
                return;
            }
            const now = Date.now();
            /**
             * A long gap since the last pass means the computer slept or the app stalled, which
             * paused the runs' calls too.
             */
            if (
                now - state.lastScheduleAt >
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds
            ) {
                state.activeRuns.forEach((run) => {
                    run.heardAt = now;
                });
            }
            state.lastScheduleAt = now;
            await Promise.all(
                Array.from(state.activeRuns.values(), async (run) => {
                    const heardAt = run.heardAt;
                    const ending = await findRunEnding(run, now);
                    if (ending && run.heardAt === heardAt) {
                        await finishRun({
                            activeRun: run,
                            ...ending,
                        });
                    }
                }),
            );
            await enforceAiLimits();
            const dueBots = state.repos.flatMap((repo) => {
                return readRepoBotLists({
                    repo,
                    installed: installationFor(repo).installed,
                }).installedBots.filter((bot) => {
                    const nextRunAt = findNextRunAt({
                        repo,
                        bot,
                        now,
                    });
                    return nextRunAt != undefined && nextRunAt <= now;
                });
            });
            await Promise.all(
                dueBots.map(async (bot) => {
                    await startRun({
                        botId: bot.botId,
                        trigger: BotRunTrigger.Schedule,
                    });
                }),
            );
        }

        const runHandlers: BotCallHandlers<ActiveRun> = {
            heartbeat() {
                return {};
            },
            report({run, request}) {
                appendReport(run, request.line);
                return {};
            },
            reportDefinition({run, request}) {
                const entry = {
                    ...omitObjectKeys(request, ['error']),
                    name: run.entry.name,
                    args: request.args || [],
                };
                run.entry = entry;
                const cached = state.lists.get(run.repoPath);
                if (cached?.list) {
                    state.lists.set(run.repoPath, {
                        ...cached,
                        list: {
                            bots: cached.list.bots.map((listed) => {
                                return listed.name === entry.name ? entry : listed;
                            }),
                        },
                    });
                }
                const repos = state.repos.map((repo) => {
                    return repo.repoPath === run.repoPath
                        ? {
                              ...repo,
                              bots: repo.bots.map((bot) => {
                                  return bot.botId === run.botId
                                      ? {
                                            ...bot,
                                            entry,
                                        }
                                      : bot;
                              }),
                          }
                        : repo;
                });
                if (!check.deepEquals(state.repos, repos)) {
                    state.repos = repos;
                    emitStateChanged();
                }
                return {};
            },
            async finishRun({run, request}) {
                await finishRun({
                    activeRun: run,
                    status: runStatusFromResult[request.result],
                    error: request.error || undefined,
                });
                return {};
            },
            async startAi({run, request}) {
                const spendBreach = await findSpendLimitBreach(run);
                if (spendBreach) {
                    appendReport(run, `${spendBreach} The AI run didn't start.`);
                    return {
                        threadId: undefined,
                    };
                }
                const build = await requireBuild();
                const modelSettings = readModelSettings({
                    botId: run.botId,
                    entry: run.entry,
                    modelName: request.modelName || undefined,
                });
                const launchKey = createHash('sha256')
                    .update(
                        JSON.stringify({
                            provider: request.ai.provider,
                            /**
                             * A thread on a Claude API key ignores a later login, so a model with
                             * another login needs its own thread.
                             */
                            authMethodId: modelSettings?.authMethodId || undefined,
                            cwd: request.cwd || run.checkout,
                            /**
                             * Left out when unset, so bots that don't use it keep the key, and the
                             * thread, they already have.
                             */
                            threadKey: request.threadKey || undefined,
                            env: getObjectTypedEntries(request.env).toSorted(
                                ([firstKey], [secondKey]) => firstKey.localeCompare(secondKey),
                            ),
                            tools: request.tools,
                        }),
                    )
                    .digest('hex');
                const latest = findLaneThread({
                    threads: state.aiThreads,
                    botId: run.botId,
                    lane: request.lane,
                });
                const runSettings = readSettings(run.botId);
                const botThread =
                    latest?.launchKey === launchKey
                        ? await build.readPluginThread(latest.threadId)
                        : undefined;
                if (botThread && isThreadTurnGoing[botThread.status]) {
                    const busyPlace = request.lane ? `'${request.lane}' thread` : 'AI Chat tab';
                    throw new Error(
                        `The bot's ${busyPlace} is still busy with an earlier message, so the AI run didn't start.`,
                    );
                }
                const {threadEnv, tools} = splitRunEnv(request);
                if (botThread) {
                    state.runThreadEnvs.set(botThread.id, threadEnv);
                }
                const thread =
                    (botThread &&
                        (await build.continuePluginThread({
                            threadId: botThread.id,
                            text: request.text,
                            model: request.ai.model,
                            effort: request.ai.effort ? buildEfforts[request.ai.effort] : undefined,
                            speedTier: modelSettings?.speedTier || undefined,
                            isUltracodeEnabled: modelSettings?.isUltracodeEnabled,
                            authMethodId: modelSettings?.authMethodId || undefined,
                            runtimeMode: runSettings.runtimeMode,
                            isUnattended: !!request.isUnattended,
                        }))) ||
                    (await startRunThread({
                        run,
                        ai: request.ai,
                        modelName: request.modelName || undefined,
                        origin: ThreadOrigin.Bot,
                        text: request.text,
                        isInWorktree: false,
                        threadEnv,
                        title: request.lane
                            ? `${run.entry.name} bot (${request.lane})`
                            : `${run.entry.name} bot`,
                        workingDirectory: request.cwd || run.checkout,
                        isUnattended: !!request.isUnattended,
                        tools,
                    }));
                state.stoppedAiThreads.delete(thread.id);
                if (run.isStopping) {
                    await build.interruptPluginThread(thread.id);
                }
                /**
                 * A lane only goes back to its latest thread, so the one a new thread replaces is
                 * never used again. Left alone, a bot starting a thread each run piles them up.
                 */
                if (latest && latest.threadId !== thread.id) {
                    try {
                        const replaced = await build.readPluginThread(latest.threadId);
                        if (replaced && !isThreadTurnGoing[replaced.status]) {
                            await build.archivePluginThread(replaced.id);
                        }
                    } catch (error) {
                        log.warning(
                            `Archiving bot thread ${latest.threadId} after a new one replaced it failed: ${extractErrorMessage(error)}`,
                        );
                    }
                }
                const now = Date.now();
                const oldestMessageAt =
                    now -
                    convertDuration(
                        {
                            days: 2,
                        },
                        {
                            milliseconds: true,
                        },
                    ).milliseconds;
                /** Older messages are out of every limit's window. */
                replaceAiThreads([
                    ...pruneAiThreads({
                        threads: state.aiThreads,
                        oldestMessageAt,
                    }),
                    {
                        botId: run.botId,
                        threadId: thread.id,
                        startedAt: now,
                        launchKey,
                        lane: request.lane || undefined,
                    },
                ]);
                await storage.writeAiThreads({
                    threads: state.aiThreads,
                });
                await updateRun(run, (stored) => {
                    return {
                        ...stored,
                        aiThreadIds: stored.aiThreadIds.includes(thread.id)
                            ? stored.aiThreadIds
                            : [
                                  ...stored.aiThreadIds,
                                  thread.id,
                              ],
                    };
                });
                emitStateChanged();
                return {
                    threadId: thread.id,
                };
            },
            async readAi({run, request}) {
                if (!findRunAiThreadIds(run).includes(request.threadId)) {
                    throw new Error('That AI run belongs to another bot run.');
                }
                const thread = await (await requireBuild()).readPluginThread(request.threadId);
                const stoppedStatus = state.stoppedAiThreads.get(request.threadId)?.status;
                if (!thread) {
                    return {
                        status: BotAiRunStatus.Failed,
                    };
                }
                return {
                    status:
                        stoppedStatus && !isThreadTurnGoing[thread.status]
                            ? stoppedStatus
                            : aiRunStatuses[thread.status],
                };
            },
            async askQuestion({run, request}) {
                const questionId = randomUUID();
                const alreadyNotified = (state.stored.notifiedQuestions || []).some((entry) => {
                    return entry.botId === run.botId && entry.question === request.question;
                });
                state.questions = [
                    ...state.questions,
                    {
                        ...request,
                        questionId,
                        botId: run.botId,
                        runId: run.runId,
                        askedAt: Date.now(),
                    },
                ];
                if (alreadyNotified) {
                    emitStateChanged();
                } else {
                    await saveStoredBots({
                        ...state.stored,
                        notifiedQuestions: [
                            ...(state.stored.notifiedQuestions || []).filter(
                                (entry) => entry.botId !== run.botId,
                            ),
                            {
                                botId: run.botId,
                                question: request.question,
                            },
                        ],
                    });
                    await host.notify({
                        type: botsNotificationTypes[BotsNotificationName.Question],
                        title: `The ${run.entry.name} bot asks`,
                        body: request.question,
                        paths: [
                            botsPluginId,
                            run.botId,
                            botPaneId,
                        ],
                        folder: run.repoPath,
                    });
                }
                return {
                    questionId,
                };
            },
            readAnswer({run, request}) {
                const given = state.answers.find((answer) => {
                    return answer.questionId === request.questionId && answer.runId === run.runId;
                });
                if (given) {
                    state.answers = state.answers.filter((answer) => answer !== given);
                    return {
                        isPending: false,
                        answer: given.answer,
                    };
                }
                return {
                    isPending: state.questions.some((question) => {
                        return (
                            question.questionId === request.questionId &&
                            question.runId === run.runId
                        );
                    }),
                    answer: undefined,
                };
            },
            async startThread({run, request}) {
                const spendBreach = await findSpendLimitBreach(run);
                if (spendBreach) {
                    appendReport(run, `${spendBreach} The thread didn't start.`);
                    return {
                        threadId: undefined,
                    };
                }
                const thread = await startRunThread({
                    run,
                    ai: request.ai,
                    modelName: request.modelName || undefined,
                    origin: ThreadOrigin.User,
                    text: labelBotMessage({
                        run,
                        text: request.text,
                    }),
                    isInWorktree: request.isInWorktree,
                    threadEnv: {
                        env: request.env || {},
                        mcpServerEnvs: {},
                    },
                    title: request.title || undefined,
                    workingDirectory: request.cwd || undefined,
                    isUnattended: !!request.isUnattended,
                });
                await updateRun(run, (stored) => {
                    return {
                        ...stored,
                        startedThreadIds: [
                            ...stored.startedThreadIds,
                            thread.id,
                        ],
                    };
                });
                return {
                    threadId: thread.id,
                };
            },
            async sendToThread({run, request}) {
                const spendBreach = await findSpendLimitBreach(run);
                if (spendBreach) {
                    throw new Error(`${spendBreach} The message wasn't sent.`);
                }
                await (
                    await requireBuild()
                ).sendToOwnedPluginThread({
                    ...request,
                    text: labelBotMessage({
                        run,
                        text: request.text,
                    }),
                    pluginId: botsPluginId,
                    ownerId: run.botId,
                });
                return {};
            },
            async readThread({run, request}) {
                const thread = await (
                    await requireBuild()
                ).readOwnedPluginThread({
                    threadId: request.threadId,
                    pluginId: botsPluginId,
                    ownerId: run.botId,
                });
                return {
                    thread: thread && {
                        latestActivityAt: thread.updatedAt,
                        isTurnGoing: isThreadTurnGoing[thread.status],
                        hasOwnWorktree: !!thread.worktreeBranch,
                    },
                };
            },
            async archiveThread({run, request}) {
                await (
                    await requireBuild()
                ).archiveOwnedPluginThread({
                    threadId: request.threadId,
                    pluginId: botsPluginId,
                    ownerId: run.botId,
                });
                return {};
            },
            async readLastUserInput() {
                return {
                    lastUserInputAt: await host.readLastUserInputAt(),
                };
            },
            async createWorktree({run, request}) {
                return await host.createWorktree({
                    folder: run.repoPath,
                    name: request.name,
                    scope: toBotScope(run.botId),
                });
            },
            async notify({run, request}) {
                await host.notify({
                    type: botsNotificationTypes[BotsNotificationName.Message],
                    title: request.title,
                    body: request.body,
                    paths: [
                        botsPluginId,
                        run.botId,
                    ],
                    folder: run.repoPath,
                });
                return {};
            },
            showFile({run, request}) {
                emit(
                    'showViewerFile',
                    {
                        botId: run.botId,
                        repoPath: run.repoPath,
                        path: request.path,
                        closePaths: [
                            ...(request.closePaths || []),
                        ],
                    },
                    {
                        repoPath: run.repoPath,
                    },
                );
                return {};
            },
        };

        const callServer = await startBotCallServer({
            findRun(token) {
                for (const run of state.activeRuns.values()) {
                    if (run.token === token && !run.isStopping) {
                        run.heardAt = Date.now();
                        run.isHeard = true;
                        return run;
                    }
                }
                return undefined;
            },
            handlers: runHandlers,
        });

        async function saveBotEnv({
            botId,
            env,
        }: Readonly<{
            botId: string;
            env: Readonly<Record<string, string>>;
        }>) {
            state.botEnvs = {
                bots: [
                    ...state.botEnvs.bots.filter((stored) => stored.botId !== botId),
                    ...(getObjectTypedKeys(env).length
                        ? [
                              {
                                  botId,
                                  env,
                              },
                          ]
                        : []),
                ],
            };
            emitStateChanged();
            await storage.writeBotEnvs(state.botEnvs);
        }

        const calls: PluginCallHandlers<typeof botsApi> = {
            async readState() {
                const usageRead: {
                    result: Promise<UsageServerExports | undefined> | undefined;
                } = {
                    result: undefined,
                };
                function waitForUsage() {
                    usageRead.result ||= waitForPlugin(usageExportsKey);
                    return usageRead.result;
                }
                const repos = await Promise.all(
                    visibleRepos().map(async (repo) => {
                        const installation = installationFor(repo);
                        const {installedBots, pendingBots} = readRepoBotLists({
                            repo,
                            installed: installation.installed,
                        });
                        return {
                            repoId: repo.repoId,
                            repoPath: repo.repoPath,
                            name: repo.name,
                            configPath: repo.configPath,
                            checkout: repo.checkout,
                            isInstalled: !!installation.lastAttemptAt,
                            isAutoUpdateEnabled: installation.isAutoUpdateEnabled,
                            updateStep: updating.get(repo.repoPath),
                            dismissed: installation.dismissed,
                            needsInstall: !installation.lastAttemptAt && !pendingBots.length,
                            pendingBots,
                            listError: repo.listError,
                            bots: await Promise.all(
                                installedBots.map((bot) => {
                                    return toBotInfo({
                                        repo,
                                        bot,
                                        waitForUsage,
                                    });
                                }),
                            ),
                        };
                    }),
                );
                const visibleBotIds = state.questions.length
                    ? new Set(repos.flatMap(({bots}) => bots.map(({botId}) => botId)))
                    : undefined;
                return {
                    repos,
                    questions: state.questions
                        .filter(({botId}) => visibleBotIds?.has(botId))
                        .map((question) => {
                            return omitObjectKeys(question, [
                                'runId',
                            ]);
                        }),
                };
            },
            async readConfigFile({folder: repoPath}) {
                const config = assertWrap.isDefined(
                    await readRepoConfig(requireRepo(repoPath).checkout),
                    'The repo no longer has bots in a .agent-storm/agent-storm.config file.',
                );
                return {
                    contents: config.contents,
                };
            },
            async changeInstallation({folder: repoPath, action, name}) {
                const repo = requireRepo(repoPath);
                const installation = installationFor(repo);
                if (updating.has(repoPath)) {
                    throw new Error('This checkout is already updating.');
                }
                const botName = name || '';
                const botId = createBotId({
                    repoKey: repo.remoteKey,
                    name: botName,
                });
                const actions: Record<BotInstallAction, () => Promise<void>> = {
                    async [BotInstallAction.Install]() {
                        if (installation.installed.includes(botName)) {
                            return;
                        }
                        if (!botName || !repo.bots.some((bot) => bot.entry.name === botName)) {
                            await updateCheckout(repo, true);
                        }
                        if (!botName) {
                            return;
                        }
                        const listed = requireRepo(repoPath);
                        if (!listed.bots.some((bot) => bot.entry.name === botName)) {
                            throw new Error(
                                listed.listError ||
                                    listed.candidates.find(({name}) => name === botName)?.error ||
                                    'This bot is not available on the default branch.',
                            );
                        }
                        const current = installationFor(repo);
                        await saveInstallation(
                            {
                                ...current,
                                installed: removeDuplicates([
                                    ...current.installed,
                                    botName,
                                ]),
                                dismissed: current.dismissed.filter((entry) => entry !== botName),
                            },
                            botId,
                        );
                    },
                    async [BotInstallAction.Dismiss]() {
                        await saveInstallation({
                            ...installation,
                            dismissed: removeDuplicates([
                                ...installation.dismissed,
                                botName,
                            ]),
                        });
                    },
                    async [BotInstallAction.Uninstall]() {
                        if (state.activeRuns.has(botId)) {
                            throw new Error('Wait for this bot to finish before uninstalling it.');
                        }
                        const installed = installation.installed.filter(
                            (entry) => entry !== botName,
                        );
                        await saveInstallation(
                            {
                                ...installation,
                                installed,
                                isAutoUpdateEnabled:
                                    !!installed.length && installation.isAutoUpdateEnabled,
                                dismissed: removeDuplicates([
                                    ...installation.dismissed,
                                    botName,
                                ]),
                            },
                            botId,
                        );
                    },
                    async [BotInstallAction.Update]() {
                        await updateCheckout(repo, false);
                    },
                };
                await actions[action]();
                return {};
            },
            async stopRunsForUpdate({folder: repoPath}) {
                requireRepo(repoPath);
                if (updating.get(repoPath) === BotUpdateStep.WaitingForRuns) {
                    await Promise.all(findRepoActiveRuns(repoPath).map(stopRunForUpdate));
                }
                return {};
            },
            async setAutoUpdate({folder: repoPath, isEnabled}) {
                await saveInstallation({
                    ...installationFor(requireRepo(repoPath)),
                    isAutoUpdateEnabled: isEnabled,
                });
                return {};
            },
            async refresh() {
                await queueDiscovery(true);
                return {};
            },
            async updateBotSettings({botId, settings, env}) {
                requireBot(botId);
                await saveStoredBots({
                    ...state.stored,
                    bots: [
                        ...state.stored.bots.filter((stored) => stored.botId !== botId),
                        {
                            botId,
                            settings,
                        },
                    ],
                });
                if (env) {
                    await saveBotEnv({
                        botId,
                        env,
                    });
                }
                return {};
            },
            async runNow({botId}) {
                const {bot} = requireBot(botId);
                const missingArgs = findBotMissingArgs(bot);
                if (bot.entry.error) {
                    throw new Error(`The bot didn't load: ${bot.entry.error}`);
                } else if (missingArgs.length) {
                    throw new Error(
                        `Set the bot's ${missingArgs.join(', ')} in its settings first.`,
                    );
                }
                await startRun({
                    botId,
                    trigger: BotRunTrigger.Manual,
                });
                return {};
            },
            readRuns({botId}) {
                requireBot(botId);
                return {
                    runs: state.runs.get(botId) || [],
                };
            },
            async answerQuestion({questionId, answer}) {
                const question = assertWrap.isDefined(
                    state.questions.find((pending) => pending.questionId === questionId),
                    'That question was already answered or its run ended.',
                );
                requireBot(question.botId);
                state.questions = state.questions.filter((pending) => pending !== question);
                state.answers = [
                    ...state.answers,
                    {
                        questionId,
                        runId: question.runId,
                        answer: answer || undefined,
                    },
                ];
                if (!(await clearNotifiedQuestion(question.botId))) {
                    emitStateChanged();
                }
                return {};
            },
            async ensureBotShell({botId}) {
                requireBot(botId);
                if (
                    !canAccessPane({
                        access: getMemberAccess(host.findRequestUser()),
                        paneId: PaneKind.Shell,
                    })
                ) {
                    throw new Error('You do not have access to the terminal.');
                }
                const shell = await ensureBotShell(botId);
                return {
                    folder: shell.folder,
                    scope: shell.scope,
                };
            },
        };

        registerThreadOwner().catch((error: unknown) => {
            log.error(`Registering bot thread owners failed: ${extractErrorMessage(error)}`);
        });
        await queueDiscovery(false);
        const timers = [
            setInterval(
                async () => {
                    if (!discovery.size) {
                        await queueDiscovery(false);
                        const due = state.repos.find((repo) => {
                            return (
                                needsDailyUpdate(installationFor(repo), Date.now()) &&
                                !findRepoActiveRuns(repo.repoPath).length
                            );
                        });
                        if (due) {
                            await updateCheckout(due, false).catch((error: unknown) => {
                                return log.error(extractErrorMessage(error));
                            });
                        }
                    }
                },
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
            createBlockingInterval(
                async () => {
                    try {
                        await runSchedule();
                    } catch (error) {
                        log.error(`Bots schedule failed: ${extractErrorMessage(error)}`);
                    }
                },
                {
                    seconds: 15,
                },
            ).intervalId,
        ];

        return {
            calls,
            async stop() {
                await Promise.all(
                    [...state.runWriteTimers.keys()].map(async (botId) => await writeRuns(botId)),
                );
                state.isStopped = true;
                state.threadOwner?.unregister();
                timers.forEach((timer) => {
                    clearInterval(timer);
                });
                await callServer.close();
            },
        };
    },
});
