import {type AppContext, type AppServices} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage, type SelectFrom} from '@augment-vir/common';
import {Observable} from 'element-vir';
import {type botsApi, botsPluginId, type BotsState} from '../bots-api.js';
import {showBotThread, showBotViewerFile} from './bot-tabs.js';
import {botsClient} from './bots-client.js';

/** The Bots plugin's server state, as this window last read it. */
export type BotsSnapshot = Readonly<{
    /** Undefined until the first read answers. */
    state: Readonly<BotsState> | undefined;
    loadError: string | undefined;
}>;

/** Everything the Bots activity keeps for the window's whole life. */
export function createBotsState() {
    return {
        snapshot: new Observable<BotsSnapshot>({
            defaultValue: {
                state: undefined,
                loadError: undefined,
            },
        }),
    };
}

export type BotsActivityState = ReturnType<typeof createBotsState>;

/** The Bots activity's state, which the activity creates for the window's whole life. */
export function findBotsState({
    activityStates,
}: Readonly<SelectFrom<AppContext, {activityStates: true}>>) {
    return assertWrap.isDefined(
        activityStates[botsPluginId],
    ) satisfies unknown as BotsActivityState;
}

/**
 * Keeps the snapshot current, and gives each bot's AI thread an AI Chat tab in the bot's pane
 * group. Returns its remover.
 */
export function startBotsState({
    state,
    services,
}: Readonly<{
    state: BotsActivityState;
    services: SelectFrom<AppServices, {uiLayout: true}>;
}>) {
    const refreshes = {
        isReading: false,
        isQueued: false,
        isStopped: false,
    };

    function publishSnapshot(snapshot: BotsSnapshot) {
        if (!refreshes.isStopped) {
            state.snapshot.setValue(snapshot);
        }
    }

    async function readSnapshot() {
        try {
            publishSnapshot({
                state: await botsClient.call('readState', {}),
                loadError: undefined,
            });
        } catch (error) {
            publishSnapshot({
                ...state.snapshot.value,
                loadError: extractErrorMessage(error),
            });
        }
    }

    async function loadSnapshot() {
        if (refreshes.isStopped) {
            return;
        }
        refreshes.isQueued = true;
        if (refreshes.isReading) {
            return;
        }
        refreshes.isReading = true;
        try {
            while (refreshes.isQueued) {
                refreshes.isQueued = false;
                await readSnapshot();
            }
        } finally {
            refreshes.isReading = false;
        }
    }

    /**
     * Each bot's thread that its tab last got, by bot id, so a tab the user closes stays closed
     * until the bot moves to another thread. Starts with the threads from before the window opened,
     * which the bot's view still opens.
     */
    const tabs = {
        threadIds: new Map<string, string>(),
        isSeeded: false,
    };

    function addBotTabs() {
        const repos = state.snapshot.value.state?.repos;
        if (!repos) {
            return;
        }
        const botThreads = repos.flatMap((repo) => {
            return repo.bots.flatMap(({botId, aiThreadIds: [threadId]}) => {
                return threadId
                    ? [
                          {
                              repoPath: repo.repoPath,
                              botId,
                              threadId,
                          },
                      ]
                    : [];
            });
        });
        if (!tabs.isSeeded) {
            tabs.isSeeded = true;
            botThreads.forEach(({botId, threadId}) => tabs.threadIds.set(botId, threadId));
            return;
        }
        botThreads
            .filter(({botId, threadId}) => tabs.threadIds.get(botId) !== threadId)
            .forEach((botThread) => {
                if (
                    showBotThread({
                        ...botThread,
                        uiLayout: services.uiLayout,
                        isShown: false,
                    })
                ) {
                    tabs.threadIds.set(botThread.botId, botThread.threadId);
                }
            });
    }

    /**
     * Viewer files requested for bots whose pane group had no saved layout yet, applied once that
     * layout appears.
     */
    const pendingViewerFiles = new Map<
        string,
        Readonly<typeof botsApi.events.showViewerFile.runtimeType>
    >();

    function applyPendingViewerFiles() {
        pendingViewerFiles.forEach((request, botId) => {
            if (
                showBotViewerFile({
                    ...request,
                    uiLayout: services.uiLayout,
                })
            ) {
                pendingViewerFiles.delete(botId);
            }
        });
    }

    const removers = [
        botsClient.listen('stateChanged', loadSnapshot),
        botsClient.listen('showViewerFile', (request) => {
            if (
                showBotViewerFile({
                    ...request,
                    uiLayout: services.uiLayout,
                })
            ) {
                pendingViewerFiles.delete(request.botId);
            } else {
                pendingViewerFiles.set(request.botId, request);
            }
        }),
        botsClient.listenToReconnect(loadSnapshot),
        state.snapshot.listen(false, addBotTabs),
        services.uiLayout.listen(false, applyPendingViewerFiles),
    ];
    void loadSnapshot();

    return () => {
        refreshes.isStopped = true;
        refreshes.isQueued = false;
        removers.forEach((remove) => {
            remove();
        });
    };
}
