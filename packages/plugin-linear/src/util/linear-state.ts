import {type AppContext} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {Observable} from 'element-vir';
import {
    type LinearConnection,
    linearPluginId,
    type LinearPriorityIssue,
    type LinearView,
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
        views: new Observable<ReadonlyArray<LinearView> | undefined>({
            defaultValue: undefined,
            equalityCheck: check.deepEquals,
        }),
        /** Why the views or priority issues last failed to load. Empty after they load. */
        loadError: new Observable<string>({
            defaultValue: '',
        }),
        priority: new Observable<
            Readonly<{
                teamKeys: ReadonlyArray<string>;
                issues: ReadonlyArray<LinearPriorityIssue>;
            }>
        >({
            defaultValue: {
                teamKeys: [],
                issues: [],
            },
            equalityCheck: check.deepEquals,
        }),
    };
}

export type LinearState = ReturnType<typeof createLinearState>;

/** The Linear activity's state. Undefined while the Linear plugin isn't running. */
export function findLinearState({activityStates}: Readonly<Pick<AppContext, 'activityStates'>>) {
    return activityStates[linearPluginId] satisfies unknown as LinearState | undefined;
}

/** Whether Linear accepted the saved API key, the last time the server asked it. */
export function isLinearConnected(connection: Readonly<LinearConnection> | undefined) {
    return !!connection?.userName;
}

async function loadPriority(state: LinearState) {
    try {
        state.priority.setValue(await linearClient.call('readPriorityIssues', {}));
        state.loadError.setValue('');
    } catch (error) {
        state.loadError.setValue(extractErrorMessage(error));
    }
}

/** Shows `connection`, then reloads what depends on it: the views and the priority issues. */
export async function applyLinearConnection({
    state,
    connection,
}: Readonly<{
    state: LinearState;
    connection: Readonly<LinearConnection>;
}>) {
    state.connection.setValue(connection);
    state.loadError.setValue('');
    if (!isLinearConnected(connection)) {
        state.views.setValue(undefined);
        state.priority.setValue({
            teamKeys: [],
            issues: [],
        });
        return;
    }
    await Promise.all([
        linearClient.call('listViews', {}).then(
            ({views}) => {
                state.views.setValue(views);
            },
            (error: unknown) => {
                state.loadError.setValue(extractErrorMessage(error));
            },
        ),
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

/**
 * Loads Linear now, then keeps the priority issues current so Build's flags follow the views as
 * tickets move in and out of them. Returns the poll's remover.
 */
export function startLinearPolling(state: LinearState) {
    void refreshLinear(state);
    const pollHandle = setInterval(
        () => {
            if (isLinearConnected(state.connection.value)) {
                void loadPriority(state);
            }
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
