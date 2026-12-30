import {type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, filterObject, type SelectFrom} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {
    emptyLinearPriority,
    type LinearConnection,
    linearPluginId,
    type LinearPriorityState,
    type LinearTeamOptions,
    type LinearWorkspace,
} from '../linear-api.js';
import {linearClient} from './linear-client.js';

/** Everything the Linear plugin keeps for the window's whole life. */
export function createLinearState() {
    return {
        /** Undefined until the server first answers. */
        connection: new Observable<LinearConnection | undefined>({
            defaultValue: undefined,
            equalityCheck: check.deepEquals,
        }),
        /** Undefined until loaded, and while Linear isn't connected. */
        workspace: new Observable<LinearWorkspace | undefined>({
            defaultValue: undefined,
            equalityCheck: check.deepEquals,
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
            workspace: 0,
        },
        /** Each team's field choices, by team id, once a picker for that team first opened. */
        teamOptions: new Observable<Readonly<Partial<Record<string, LinearTeamOptions>>>>({
            defaultValue: {},
        }),
        teamOptionLoads: new Map<string, Promise<void>>(),
        /** The issue Linear links to each pull request, by its URL. Empty for one with none. */
        pullRequestIssues: new Observable<Readonly<Partial<Record<string, string>>>>({
            defaultValue: {},
        }),
        pullRequestIssueLoads: new Set<string>(),
    };
}

export type LinearState = ReturnType<typeof createLinearState>;

/** The Linear activity's state. Undefined while the Linear plugin isn't running. */
export function findLinearState({
    activityStates,
}: Readonly<SelectFrom<AppContext, {activityStates: true}>>) {
    return activityStates[linearPluginId] satisfies unknown as LinearState | undefined;
}

/** Whether Linear accepted the saved API key, the last time the server asked it. */
export function isLinearConnected(connection: Readonly<LinearConnection> | undefined) {
    return !!connection?.userName;
}

/**
 * Loads `teamId`'s field choices into `teamOptions` unless they're loaded or loading. A failed load
 * is forgotten, so the next picker that opens tries again.
 */
export async function ensureTeamOptions({
    state,
    teamId,
}: Readonly<{
    state: LinearState;
    teamId: string;
}>) {
    /** Not `getOrSetFromMap`, which stores the awaited value and so can't share a pending load. */
    const pendingLoad = state.teamOptionLoads.get(teamId);
    if (pendingLoad) {
        await pendingLoad;
        return;
    }
    const load = loadTeamOptions({
        state,
        teamId,
    });
    state.teamOptionLoads.set(teamId, load);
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
        const {identifier} = await linearClient.call('readPullRequestIssue', {
            url,
        });
        state.pullRequestIssues.setValue({
            ...state.pullRequestIssues.value,
            [url]: identifier,
        });
    } catch (error) {
        state.loadError.setValue(extractErrorMessage(error));
    } finally {
        state.pullRequestIssueLoads.delete(url);
    }
}

async function loadTeamOptions({
    state,
    teamId,
}: Readonly<{
    state: LinearState;
    teamId: string;
}>) {
    try {
        const options = await linearClient.call('readTeamOptions', {
            teamId,
        });
        state.teamOptions.setValue({
            ...state.teamOptions.value,
            [teamId]: options,
        });
    } catch (error) {
        state.teamOptionLoads.delete(teamId);
        state.loadError.setValue(extractErrorMessage(error));
    }
}

function showConnection({
    state,
    connection,
}: Readonly<{state: LinearState; connection: Readonly<LinearConnection>}>) {
    state.connection.setValue(connection);
    if (isLinearConnected(connection)) {
        return true;
    }
    state.readOrder.workspace++;
    state.workspace.setValue(undefined);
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
            filterObject(state.pullRequestIssues.value, (url, identifier) => !!identifier),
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
            workspace,
            priority,
        } = await linearClient.call('readWorkspaceAndPriority', {});
        if (
            state.readOrder.connection !== connectionRead ||
            !showConnection({
                state,
                connection: currentConnection,
            }) ||
            !workspace ||
            !priority
        ) {
            return;
        }
        const isCurrentWorkspaceRead = state.readOrder.workspace === workspaceRead;
        if (isCurrentWorkspaceRead && 'data' in workspace) {
            state.workspace.setValue(workspace.data);
        }
        if ('data' in priority) {
            state.priority.setValue(priority.data);
        }
        const loadError =
            isCurrentWorkspaceRead && 'loadError' in workspace
                ? workspace.loadError
                : 'loadError' in priority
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

/** Reloads the workspace, as after the user reads a notification in Linear or stars a view. */
export async function refreshWorkspace(state: LinearState) {
    const workspaceRead = ++state.readOrder.workspace;
    try {
        const workspace = await linearClient.call('readWorkspace', {});
        if (state.readOrder.workspace === workspaceRead) {
            state.workspace.setValue(workspace);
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
 * Loads Linear now, then keeps the workspace and the priority issues current so the inbox count and
 * Build's flags follow Linear. Returns the poll's remover.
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
