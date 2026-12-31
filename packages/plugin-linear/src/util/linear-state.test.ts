import {pluginCallEndpoint} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseJsonWithShape} from 'object-shape-tester';
import {
    emptyLinearPriority,
    linearApi,
    linearWorkspaceShape,
    type LinearConnection,
} from '../linear-api.js';

if (!('addEventListener' in globalThis)) {
    Object.assign(globalThis, {
        addEventListener() {},
    });
}

const {client} = await import('@agent-storm/core/frontend');
const {createLinearState, refreshLinear} = await import('./linear-state.js');

describe(refreshLinear.name, () => {
    it('refreshes known accounts and their workspaces together, including disconnects', async () => {
        const state = createLinearState();
        const disconnected: LinearConnection = {
            ...linearApi.calls.readConnection.responseShape.default,
            accounts: [],
        };
        const connected: LinearConnection = {
            ...disconnected,
            accounts: [
                {
                    id: 'org-1',
                    userName: 'Fixture user',
                    organizationName: 'Flax Ai',
                    priorityViewIds: [],
                    defaultFolderPath: '/repos/flax',
                    errorMessage: '',
                },
            ],
        };
        state.connection.setValue(connected);
        const response: {connection: LinearConnection} = {
            connection: {
                ...connected,
                isFavoritesOnly: true,
            },
        };
        const workspace = {
            ...linearWorkspaceShape.default,
            unreadNotificationCount: 7,
        };
        const priority = {
            issues: [
                {
                    identifier: 'TEAM-1',
                    viewNames: [
                        'Priority',
                    ],
                },
            ],
        };
        const originalFetch = client.fetchOverride;
        const calls: string[] = [];
        client.fetchOverride = (_url, request, {path}) => {
            assert.strictEquals(path, pluginCallEndpoint.path);
            assert.isString(request.body);
            const {call} = parseJsonWithShape(
                request.body,
                pluginCallEndpoint.requests.POST.requestData,
            );
            calls.push(call);
            return Response.json({
                response:
                    call === 'readConnection'
                        ? response.connection
                        : {
                              connection: response.connection,
                              workspaces: response.connection.accounts.length
                                  ? [
                                        {
                                            accountId: 'org-1',
                                            outcome: {
                                                data: workspace,
                                            },
                                        },
                                    ]
                                  : [],
                              ...(response.connection.accounts.length
                                  ? {
                                        priority: {
                                            data: priority,
                                        },
                                    }
                                  : {}),
                          },
            });
        };
        try {
            await refreshLinear({
                state,
            });
            assert.deepEquals(calls, [
                'readWorkspaceAndPriority',
            ]);
            assert.deepEquals(
                {
                    connection: state.connection.value,
                    workspaces: state.workspaces.value,
                    priority: state.priority.value,
                    activeAccountId: state.activeAccountId.value,
                },
                {
                    connection: response.connection,
                    workspaces: {
                        'org-1': workspace,
                    },
                    priority,
                    activeAccountId: 'org-1',
                },
            );

            response.connection = disconnected;
            await refreshLinear({
                state,
            });
            assert.deepEquals(
                {
                    calls,
                    connection: state.connection.value,
                    workspaces: state.workspaces.value,
                    priority: state.priority.value,
                },
                {
                    calls: [
                        'readWorkspaceAndPriority',
                        'readWorkspaceAndPriority',
                    ],
                    connection: disconnected,
                    workspaces: {},
                    priority: emptyLinearPriority,
                },
            );
        } finally {
            client.fetchOverride = originalFetch;
        }
    });

    it('ignores a pending connection read after disconnecting', async () => {
        const state = createLinearState();
        const originalFetch = client.fetchOverride;
        const pending = Promise.withResolvers<Response>();
        const disconnected: LinearConnection = {
            ...linearApi.calls.readConnection.responseShape.default,
            accounts: [],
        };
        let requests = 0;
        client.fetchOverride = (_url, _request, {path}) => {
            assert.strictEquals(path, pluginCallEndpoint.path);
            requests++;
            return pending.promise;
        };
        try {
            const refreshing = refreshLinear({
                state,
            });
            await refreshLinear({
                state,
                connection: disconnected,
            });
            pending.resolve(
                Response.json({
                    response: {
                        ...disconnected,
                        accounts: [
                            {
                                id: 'org-1',
                                userName: 'Fixture user',
                                organizationName: 'Flax Ai',
                                priorityViewIds: [],
                                defaultFolderPath: '',
                                errorMessage: '',
                            },
                        ],
                    },
                }),
            );
            await refreshing;
            assert.deepEquals(
                {
                    connection: state.connection.value,
                    requests,
                },
                {
                    connection: disconnected,
                    requests: 1,
                },
            );
        } finally {
            client.fetchOverride = originalFetch;
        }
    });

    it('keeps a section folded while a read was pending', async () => {
        const state = createLinearState();
        const originalFetch = client.fetchOverride;
        const pending = Promise.withResolvers<Response>();
        const connection: LinearConnection = {
            ...linearApi.calls.readConnection.responseShape.default,
            accounts: [
                {
                    id: 'org-1',
                    userName: 'Fixture user',
                    organizationName: 'Flax Ai',
                    priorityViewIds: [],
                    defaultFolderPath: '',
                    errorMessage: '',
                },
            ],
        };
        state.connection.setValue(connection);
        client.fetchOverride = () => pending.promise;
        try {
            const refreshing = refreshLinear({
                state,
            });
            state.readOrder.preferences++;
            state.connection.setValue({
                ...connection,
                collapsedSidebarKeys: ['teams'],
            });
            pending.resolve(
                Response.json({
                    response: {
                        connection,
                        workspaces: [],
                    },
                }),
            );
            await refreshing;

            assert.deepEquals(state.connection.value?.collapsedSidebarKeys, ['teams']);
        } finally {
            client.fetchOverride = originalFetch;
        }
    });
});
