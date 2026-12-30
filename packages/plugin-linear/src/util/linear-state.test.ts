import {pluginCallEndpoint} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseJsonWithShape} from 'object-shape-tester';
import {emptyLinearPriority, linearApi, linearWorkspaceShape} from '../linear-api.js';

if (!('addEventListener' in globalThis)) {
    Object.assign(globalThis, {
        addEventListener() {},
    });
}

const {client} = await import('@agent-storm/core/frontend');
const {createLinearState, refreshLinear} = await import('./linear-state.js');

describe(refreshLinear.name, () => {
    it('refreshes a known connection and its workspace together, including disconnects', async () => {
        const state = createLinearState();
        const disconnected = {
            ...linearApi.calls.readConnection.responseShape.default,
            priorityViewIds: [],
        };
        const connected = {
            ...disconnected,
            userName: 'Fixture user',
            hasApiKey: true,
        };
        state.connection.setValue(connected);
        const response = {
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
                    viewNames: ['Priority'],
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
                              ...(response.connection.hasApiKey
                                  ? {
                                        workspace: {
                                            data: workspace,
                                        },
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
            assert.deepEquals(calls, ['readWorkspaceAndPriority']);
            assert.deepEquals(
                {
                    connection: state.connection.value,
                    workspace: state.workspace.value,
                    priority: state.priority.value,
                },
                {
                    connection: response.connection,
                    workspace,
                    priority,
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
                    workspace: state.workspace.value,
                    priority: state.priority.value,
                },
                {
                    calls: [
                        'readWorkspaceAndPriority',
                        'readWorkspaceAndPriority',
                    ],
                    connection: disconnected,
                    workspace: undefined,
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
        const disconnected = {
            ...linearApi.calls.readConnection.responseShape.default,
            priorityViewIds: [],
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
                        userName: 'Fixture user',
                        hasApiKey: true,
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
});
