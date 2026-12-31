import {type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterObject,
    getObjectTypedValues,
    type SelectFrom,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {
    emptyLinearPriority,
    type LinearAccount,
    type LinearConnection,
    linearPluginId,
    type LinearPriorityState,
    type LinearTeamOptions,
    type LinearWorkspace,
} from '../linear-api.js';
import {linearClient} from './linear-client.js';
import {linearMemory} from './linear-memory.js';

export type PullRequestIssueMatch = Readonly<{
    accountId: string;
    identifier: string;
}>;

/** Everything the Linear plugin keeps for the window's whole life. */
export function createLinearState() {
    return {
        /** Undefined until the server first answers. */
        connection: new Observable<LinearConnection | undefined>({
            defaultValue: undefined,
            equalityCheck: check.deepEquals,
        }),
        /** Loaded workspace per connected account id. */
        workspaces: new Observable<Readonly<Partial<Record<string, LinearWorkspace>>>>({
            defaultValue: {},
            equalityCheck: check.deepEquals,
        }),
        /** Currently selected Linear workspace id in the Linear tab. */
        activeAccountId: new Observable<string>({
            defaultValue: linearMemory.selectedAccount.window.read() || '',
        }),
        /** Why the workspace or priority issues last failed to load. Empty after they load. */
        loadError: new Observable<string>({
            defaultValue: '',
        }),
        priority: new Observable<Readonly<LinearPriorityState>>({
            defaultValue: emptyLinearPriority,
            equalityCheck: check.deepEquals,
        }),
        readOrder: {
            connection: 0,
            preferences: 0,
            workspace: 0,
        },
        /** Each team's field choices, by `${accountId}:${teamId}`, once a picker first opened. */
        teamOptions: new Observable<Readonly<Partial<Record<string, LinearTeamOptions>>>>({
            defaultValue: {},
        }),
        teamOptionLoads: new Map<string, Promise<void>>(),
        /** The issue Linear links to each pull request, by its URL. Empty identifier for none. */
        pullRequestIssues: new Observable<Readonly<Partial<Record<string, PullRequestIssueMatch>>>>(
            {
                defaultValue: {},
            },
        ),
        pullRequestIssueLoads: new Set<string>(),
    };
}

export type LinearState = ReturnType<typeof createLinearState>;

export function toTeamOptionsKey({
    accountId,
    teamId,
}: Readonly<{
    accountId: string;
    teamId: string;
}>) {
    return `${accountId}:${teamId}`;
}

/** The Linear activity's state. Undefined while the Linear plugin isn't running. */
export function findLinearState({
    activityStates,
}: Readonly<SelectFrom<AppContext, {activityStates: true}>>) {
    return activityStates[linearPluginId] satisfies unknown as LinearState | undefined;
}

/** Whether at least one saved Linear API key is currently accepted by Linear. */
export function isLinearConnected(connection: Readonly<LinearConnection> | undefined) {
    return !!connection?.accounts.some((account) => !!account.userName);
}

/** Connected accounts in saved order. */
export function findConnectedAccounts(
    connection: Readonly<LinearConnection> | undefined,
): ReadonlyArray<Readonly<LinearAccount>> {
    return (connection?.accounts || []).filter((account) => !!account.userName);
}

/** The active connected account in the Linear tab, falling back to the first connected account. */
export function findActiveAccount(state: LinearState): Readonly<LinearAccount> | undefined {
    const connected = findConnectedAccounts(state.connection.value);
    if (!connected.length) {
        return undefined;
    }
    const activeId = state.activeAccountId.value;
    return connected.find((account) => account.id === activeId) || connected[0];
}

/** The active account's loaded workspace, if any. */
export function findActiveWorkspace(state: LinearState): Readonly<LinearWorkspace> | undefined {
    const activeAccount = findActiveAccount(state);
    return activeAccount ? state.workspaces.value[activeAccount.id] : undefined;
}

/** Every team key known across all connected Linear workspaces. */
export function findAllTeamKeys(state: LinearState): ReadonlyArray<string> {
    const keys = new Set<string>();
    getObjectTypedValues(state.workspaces.value).forEach((workspace) => {
        workspace.teamKeys.forEach((key) => {
            keys.add(key);
        });
    });
    return [
        ...keys,
    ];
}

/**
 * Loads `teamId`'s field choices into `teamOptions` unless they're loaded or loading. A failed load
 * is forgotten, so the next picker that opens tries again.
 */
export async function ensureTeamOptions({
    state,
    accountId,
    teamId,
}: Readonly<{
    state: LinearState;
    accountId: string;
    teamId: string;
}>) {
    const key = toTeamOptionsKey({
        accountId,
        teamId,
    });
    /** Not `getOrSetFromMap`, which stores the awaited value and so can't share a pending load. */
    const pendingLoad = state.teamOptionLoads.get(key);
    if (pendingLoad) {
        await pendingLoad;
        return;
    }
    const load = loadTeamOptions({
        state,
        accountId,
        teamId,
        key,
    });
    state.teamOptionLoads.set(key, load);
    await load;
}

/**
 * Loads the issue Linear links to the pull request at `url` into `pullRequestIssues` unless it's
 * loaded or loading. A failed load is forgotten, so a later call tries again.
 */
export async function ensurePullRequestIssue({
    state,
    url,
}: Readonly<{
    state: LinearState;
    url: string;
}>) {
    if (url in state.pullRequestIssues.value || state.pullRequestIssueLoads.has(url)) {
        return;
    }
    state.pullRequestIssueLoads.add(url);
    try {
        const match = await linearClient.call('readPullRequestIssue', {
            url,
        });
        state.pullRequestIssues.setValue({
            ...state.pullRequestIssues.value,
            [url]: match,
        });
    } catch (error) {
        state.loadError.setValue(extractErrorMessage(error));
    } finally {
        state.pullRequestIssueLoads.delete(url);
    }
}

async function loadTeamOptions({
    state,
    accountId,
    teamId,
    key,
}: Readonly<{
    state: LinearState;
    accountId: string;
    teamId: string;
    key: string;
}>) {
    try {
        const options = await linearClient.call('readTeamOptions', {
            accountId,
            teamId,
        });
        state.teamOptions.setValue({
            ...state.teamOptions.value,
            [key]: options,
        });
    } catch (error) {
        state.teamOptionLoads.delete(key);
        state.loadError.setValue(extractErrorMessage(error));
    }
}

function showConnection({
    state,
    connection,
}: Readonly<{state: LinearState; connection: Readonly<LinearConnection>}>) {
    state.connection.setValue(connection);
    const connected = findConnectedAccounts(connection);
    if (connected.length) {
        const currentActiveId = state.activeAccountId.value;
        if (!connected.some((account) => account.id === currentActiveId)) {
            state.activeAccountId.setValue(connected[0]?.id || '');
        }
        return true;
    }
    state.readOrder.workspace++;
    state.workspaces.setValue({});
    state.priority.setValue(emptyLinearPriority);
    return false;
}

export async function refreshLinear({
    state,
    connection,
}: Readonly<{
    state: LinearState;
    connection?: Readonly<LinearConnection> | undefined;
}>) {
    const connectionRead = ++state.readOrder.connection;
    const preferencesRead = state.readOrder.preferences;
    try {
        const initialConnection =
            connection ||
            (state.connection.value == undefined
                ? await linearClient.call('readConnection', {})
                : undefined);
        if (state.readOrder.connection !== connectionRead) {
            return;
        }
        state.loadError.setValue('');
        /** A pull request Linear didn't link to an issue yet may be linked since. */
        state.pullRequestIssues.setValue(
            filterObject(state.pullRequestIssues.value, (url, match) => !!match.identifier),
        );
        if (
            initialConnection &&
            !showConnection({
                state,
                connection: initialConnection,
            })
        ) {
            return;
        }
        const workspaceRead = ++state.readOrder.workspace;
        const {
            connection: currentConnection,
            workspaces,
            priority,
        } = await linearClient.call('readWorkspaceAndPriority', {});
        if (
            state.readOrder.connection !== connectionRead ||
            !showConnection({
                state,
                connection:
                    preferencesRead === state.readOrder.preferences
                        ? currentConnection
                        : {
                              ...currentConnection,
                              collapsedSidebarKeys:
                                  state.connection.value?.collapsedSidebarKeys ||
                                  currentConnection.collapsedSidebarKeys,
                          },
            })
        ) {
            return;
        }
        const isCurrentWorkspaceRead = state.readOrder.workspace === workspaceRead;
        let workspaceLoadError = '';
        if (isCurrentWorkspaceRead) {
            const nextWorkspaces: Record<string, LinearWorkspace> = {};
            workspaces.forEach(({accountId, outcome}) => {
                if ('data' in outcome) {
                    nextWorkspaces[accountId] = outcome.data;
                } else {
                    const existing = state.workspaces.value[accountId];
                    if (existing) {
                        nextWorkspaces[accountId] = existing;
                    }
                    if (!workspaceLoadError) {
                        workspaceLoadError = outcome.loadError;
                    }
                }
            });
            state.workspaces.setValue(nextWorkspaces);
        }
        if (priority && 'data' in priority) {
            state.priority.setValue(priority.data);
        }
        const loadError =
            isCurrentWorkspaceRead && workspaceLoadError
                ? workspaceLoadError
                : priority && 'loadError' in priority
                  ? priority.loadError
                  : undefined;
        if (loadError != undefined || isCurrentWorkspaceRead) {
            state.loadError.setValue(loadError || '');
        }
    } catch (error) {
        if (state.readOrder.connection === connectionRead) {
            state.loadError.setValue(extractErrorMessage(error));
        }
    }
}

/** Reloads one workspace, as after the user reads a notification in Linear or stars a view. */
export async function refreshWorkspace({
    state,
    accountId,
}: Readonly<{
    state: LinearState;
    accountId: string;
}>) {
    const workspaceRead = ++state.readOrder.workspace;
    try {
        const workspace = await linearClient.call('readWorkspace', {
            accountId,
        });
        if (state.readOrder.workspace === workspaceRead) {
            state.workspaces.setValue({
                ...state.workspaces.value,
                [accountId]: workspace,
            });
            state.loadError.setValue('');
        }
    } catch (error) {
        if (state.readOrder.workspace === workspaceRead) {
            state.loadError.setValue(extractErrorMessage(error));
        }
    }
}

/** Makes the server ask Linear again on the next reads, for a Reload button. */
export async function clearLinearCache(state: LinearState) {
    try {
        await linearClient.call('clearCache', {});
    } catch (error) {
        state.loadError.setValue(extractErrorMessage(error));
    }
}

/**
 * Loads Linear now, then keeps the workspaces and the priority issues current so the inbox count
 * and Build's flags follow Linear. Returns the poll's remover.
 */
export function startLinearPolling(state: LinearState) {
    void refreshLinear({
        state,
    });
    const pollHandle = setInterval(
        () => {
            void refreshLinear({
                state,
            });
        },
        convertDuration(
            {
                minutes: 5,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    return () => {
        clearInterval(pollHandle);
    };
}
