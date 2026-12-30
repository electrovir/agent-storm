import {clientErrorEndpoint, definePluginApi, publicUserShape, UserRole} from '@agent-storm/common';
import {assert, check} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {CommonWebSocketState, MockWebSocket} from '@rest-vir/api';
import {createCustomShape} from 'object-shape-tester';
import {parseUrl} from 'url-vir';
import {client} from './api-client.js';
import {createPluginApiClient} from './plugin-api-client.js';

describe(createPluginApiClient.name, () => {
    it('validates each shape once per event and keeps delivering when listeners fail', async () => {
        const validatedMessages: string[] = [];
        const fixtureEventShape = createCustomShape({
            default: '',
            name: 'fixturePluginEvent',
            checkValue(value): value is string {
                if (!check.isString(value)) {
                    return false;
                }
                validatedMessages.push(value);
                return true;
            },
        });
        const eventShape = fixtureEventShape();
        const api = definePluginApi({
            pluginId: 'fixture',
            calls: {},
            events: {
                updated: eventShape,
                removed: eventShape,
            },
        });
        const pluginClient = createPluginApiClient(api);
        const alternateSchemaClient = createPluginApiClient({
            ...api,
            events: {
                updated: fixtureEventShape(),
            },
        });
        const otherPluginClient = createPluginApiClient({
            ...api,
            pluginId: 'other-fixture',
        });
        const messages: string[] = [];
        const reports: string[] = [];
        const reported = new DeferredPromise<void>();
        const reportedReconnectError = new DeferredPromise<void>();
        const removers: (() => Promise<void>)[] = [];
        const reconnectRemovers: (() => void)[] = [];
        const opened = new DeferredPromise<MockWebSocket>();
        const sockets: MockWebSocket[] = [];
        const connected = new DeferredPromise<void>();
        const originalSocketConstructor = client.webSocketConstructor;
        const originalConnect = client.connectWebSocket.bind(client);
        const originalFetch = globalThis.fetch;
        const originalCookie = Object.getOwnPropertyDescriptor(globalThis.document, 'cookie');
        Object.defineProperty(globalThis.document, 'cookie', {
            configurable: true,
            value: 'auth-vir-csrf=fixture-csrf',
        });
        globalThis.fetch = (input, init) => {
            const url = parseUrl(input instanceof Request ? input.url : input);
            if (url.pathname === clientErrorEndpoint.path) {
                assert.isString(init?.body);
                reports.push(init.body);
                if (reports.length === 2) {
                    reported.resolve();
                } else if (reports.length === 4) {
                    reportedReconnectError.resolve();
                }
                return Promise.resolve(
                    Response.json({
                        ok: true,
                    }),
                );
            }
            return Promise.resolve(
                Response.json({
                    hasUsers: true,
                    user: {
                        ...publicUserShape.default,
                        username: 'fixture',
                        role: UserRole.Admin,
                    },
                }),
            );
        };
        client.webSocketConstructor = class extends MockWebSocket {
            constructor(...params: ConstructorParameters<typeof MockWebSocket>) {
                super(...params);
                this.addEventListener('open', () => {
                    sockets.push(this);
                    if (sockets.length === 1) {
                        opened.resolve(this);
                    }
                });
            }
        };
        client.connectWebSocket = new Proxy(originalConnect, {
            apply(target, thisArg, params) {
                const connection: unknown = Reflect.apply(target, thisArg, params);
                if (!connected.isSettled && check.isPromiseLike(connection)) {
                    void Promise.resolve(connection).then(
                        () => connected.resolve(),
                        (error: unknown) => connected.reject(error),
                    );
                }
                return connection;
            },
        });
        try {
            removers.push(
                pluginClient.listen('updated', (data) => {
                    messages.push(`First ${data}`);
                    if (data === 'one') {
                        removers.push(
                            pluginClient.listen('updated', (laterData) => {
                                messages.push(`Added ${laterData}`);
                            }),
                        );
                        throw new Error('Fixture listener threw.');
                    }
                    return Promise.reject(new Error('Fixture listener rejected.'));
                }),
                pluginClient.listen('updated', async (data) => {
                    messages.push(`Second ${data}`);
                    if (data === 'one') {
                        await removeDuringDelivery();
                    }
                }),
            );
            const removeDuringDelivery = pluginClient.listen('updated', (data) => {
                messages.push(`Removed ${data}`);
            });
            removers.push(
                removeDuringDelivery,
                pluginClient.listen('removed', () => {
                    messages.push('Other event');
                }),
                otherPluginClient.listen('updated', () => {
                    messages.push('Other plugin');
                }),
            );
            await connected.promise;
            const socket = await opened.promise;
            const previousValidations = validatedMessages.length;
            socket.sendFromHost({
                pluginId: api.pluginId,
                event: 'updated',
                data: 'one',
            });
            removers.push(
                alternateSchemaClient.listen('updated', (data) => {
                    messages.push(`Alternate ${data}`);
                }),
            );
            socket.sendFromHost({
                pluginId: api.pluginId,
                event: 'updated',
                data: 'two',
            });
            assert.deepEquals(messages, [
                'First one',
                'Second one',
                'Removed one',
                'First two',
                'Second two',
                'Added two',
                'Alternate two',
            ]);
            await reported.promise;
            assert.isTrue(reports.some((body) => body.includes('Fixture listener threw.')));
            assert.isTrue(reports.some((body) => body.includes('Fixture listener rejected.')));
            assert.deepEquals(validatedMessages.slice(previousValidations), [
                'one',
                'two',
                'two',
            ]);

            const reconnectAttempted = new DeferredPromise<void>();
            const reconnectOrder: string[] = [];
            reconnectRemovers.push(
                pluginClient.listenToReconnect(() => {
                    reconnectOrder.push('First');
                    reconnectAttempted.resolve();
                    throw new Error('Fixture reconnect listener threw.');
                }),
                pluginClient.listenToReconnect(() => {
                    reconnectOrder.push('Second');
                    return Promise.reject(new Error('Fixture reconnect listener rejected.'));
                }),
                pluginClient.listenToReconnect(() => {
                    reconnectOrder.push('Third');
                }),
            );
            socket.close();
            await reconnectAttempted.promise;
            assert.deepEquals(reconnectOrder, [
                'First',
                'Second',
                'Third',
            ]);
            await reportedReconnectError.promise;
            assert.isTrue(
                reports.some((body) => body.includes('Fixture reconnect listener threw.')),
            );
            assert.isTrue(
                reports.some((body) => body.includes('Fixture reconnect listener rejected.')),
            );
        } finally {
            reconnectRemovers.forEach((remove) => remove());
            await Promise.all(removers.map((remove) => remove()));
            client.connectWebSocket = originalConnect;
            client.webSocketConstructor = originalSocketConstructor;
            globalThis.fetch = originalFetch;
            if (originalCookie) {
                Object.defineProperty(globalThis.document, 'cookie', originalCookie);
            } else {
                Reflect.deleteProperty(globalThis.document, 'cookie');
            }
        }
        assert.deepEquals(
            sockets.map((socket) => socket.readyState),
            [
                CommonWebSocketState.Closed,
                CommonWebSocketState.Closed,
            ],
        );
    });
});
