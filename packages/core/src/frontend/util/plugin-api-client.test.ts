import {definePluginApi, publicUserShape, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {CommonWebSocketState, MockWebSocket} from '@rest-vir/api';
import {defineShape} from 'object-shape-tester';
import {client} from './api-client.js';
import {createPluginApiClient} from './plugin-api-client.js';

describe(createPluginApiClient.name, () => {
    it('delivers events in order and applies new subscriptions to the next message', async () => {
        const eventShape = defineShape('');
        const api = definePluginApi({
            pluginId: 'fixture',
            calls: {},
            events: {
                updated: eventShape,
                removed: eventShape,
            },
        });
        const pluginClient = createPluginApiClient(api);
        const otherPluginClient = createPluginApiClient({
            ...api,
            pluginId: 'other-fixture',
        });
        const messages: string[] = [];
        const removers: (() => Promise<void>)[] = [];
        const opened = new DeferredPromise<MockWebSocket>();
        const originalSocketConstructor = client.webSocketConstructor;
        const originalFetch = globalThis.fetch;
        const originalCookie = Object.getOwnPropertyDescriptor(globalThis.document, 'cookie');
        Object.defineProperty(globalThis.document, 'cookie', {
            configurable: true,
            value: 'auth-vir-csrf=fixture-csrf',
        });
        globalThis.fetch = () => {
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
                    opened.resolve(this);
                });
            }
        };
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
                    }
                }),
                pluginClient.listen('updated', (data) => {
                    messages.push(`Second ${data}`);
                }),
                pluginClient.listen('removed', () => {
                    messages.push('Other event');
                }),
                otherPluginClient.listen('updated', () => {
                    messages.push('Other plugin');
                }),
            );
            const socket = await opened.promise;
            socket.sendFromHost({
                pluginId: api.pluginId,
                event: 'updated',
                data: 'one',
            });
            socket.sendFromHost({
                pluginId: api.pluginId,
                event: 'updated',
                data: 'two',
            });
            assert.deepEquals(messages, [
                'First one',
                'Second one',
                'First two',
                'Second two',
                'Added two',
            ]);
        } finally {
            await Promise.all(removers.map((remove) => remove()));
            client.webSocketConstructor = originalSocketConstructor;
            globalThis.fetch = originalFetch;
            if (originalCookie) {
                Object.defineProperty(globalThis.document, 'cookie', originalCookie);
            } else {
                Reflect.deleteProperty(globalThis.document, 'cookie');
            }
        }
        assert.strictEquals((await opened.promise).readyState, CommonWebSocketState.Closed);
    });
});
