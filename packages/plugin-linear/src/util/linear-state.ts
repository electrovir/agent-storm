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

async function loadWorkspace(state: LinearState) {
    state.workspace.setValue(await linearClient.call('readWorkspace', {}));
}

async function loadPriority(state: LinearState) {
    state.priority.setValue(await linearClient.call('readPriorityIssues', {}));
}

/** Runs each load, then shows the first failure in `loadError`, or clears it. */
async function runLoads(state: LinearState, loads: ReadonlyArray<Promise<void>>) {
    const failure = (await Promise.allSettled(loads)).find((result) => {
        return result.status === 'rejected';
    });
    state.loadError.setValue(failure ? extractErrorMessage(failure.reason) : '');
}

/** Shows `connection`, then reloads what depends on it: the workspace and the priority issues. */
export async function applyLinearConnection({
    state,
    connection,
}: Readonly<{
    state: LinearState;
    connection: Readonly<LinearConnection>;
}>) {
    state.connection.setValue(connection);
    state.loadError.setValue('');
    /** A pull request Linear didn't link to an issue yet may be linked since. */
    state.pullRequestIssues.setValue(
        filterObject(state.pullRequestIssues.value, (url, identifier) => !!identifier),
    );
    if (!isLinearConnected(connection)) {
        state.workspace.setValue(undefined);
        state.priority.setValue(emptyLinearPriority);
        return;
    }
    await runLoads(state, [
        loadWorkspace(state),
        loadPriority(state),
    ]);
}

/** Reads the saved connection from the server, then everything that depends on it. */
export async function refreshLinear(state: LinearState) {
    try {
        await applyLinearConnection({
            state,
            connection: await linearClient.call('readConnection', {}),
        });
    } catch (error) {
        state.loadError.setValue(extractErrorMessage(error));
    }
}

/** Reloads the workspace, as after the user reads a notification in Linear or stars a view. */
export async function refreshWorkspace(state: LinearState) {
    await runLoads(state, [
        loadWorkspace(state),
    ]);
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
    void refreshLinear(state);
    const pollHandle = setInterval(
        () => {
            void refreshLinear(state);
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
