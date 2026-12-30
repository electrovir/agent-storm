import {authStatusEndpoint, publicUserShape, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {AiProvider, providerModelShape} from '../build-api.js';
import {buildModelListings, defineBuildListSubscription} from './build-client.js';

describe('model listing reads', () => {
    it('shares the pending listing and keeps a replacement when the old read settles', async () => {
        const originalFetch = globalThis.fetch;
        const originalReply = new DeferredPromise<Response>();
        const replacementReply = new DeferredPromise<Response>();
        const replies = [
            originalReply,
            replacementReply,
        ];
        const request = {
            provider: AiProvider.Codex,
            authMethodId: 'fixture-login',
        };
        let readCount = 0;
        function makeReply(id: string) {
            return Response.json({
                response: {
                    models: [
                        {
                            ...providerModelShape.default,
                            id,
                        },
                    ],
                },
            });
        }
        Object.defineProperty(document, 'cookie', {
            configurable: true,
            get() {
                return 'auth-vir-csrf=fixture-csrf';
            },
        });
        globalThis.fetch = (input) => {
            const url = input instanceof Request ? input.url : String(input);
            if (url.includes(authStatusEndpoint.path)) {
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
            }
            return replies[readCount++]?.promise || Promise.resolve(makeReply('separate-read'));
        };
        try {
            const original = buildModelListings.read(request);
            assert.strictEquals(
                buildModelListings.read({
                    ...request,
                    customProviderId: undefined,
                }),
                original,
            );

            buildModelListings.invalidate();
            const replacement = buildModelListings.read(request);
            originalReply.resolve(makeReply('original-model'));
            assert.strictEquals((await original).models[0]?.id, 'original-model');
            assert.strictEquals(buildModelListings.read(request), replacement);
            const otherLogin = await buildModelListings.read({
                ...request,
                authMethodId: 'other-fixture-login',
            });
            assert.strictEquals(otherLogin.models[0]?.id, 'separate-read');

            replacementReply.resolve(makeReply('replacement-model'));
            assert.strictEquals((await replacement).models[0]?.id, 'replacement-model');
            assert.strictEquals(
                (await buildModelListings.read(request)).models[0]?.id,
                'separate-read',
            );
            assert.strictEquals(readCount, 4);
        } finally {
            buildModelListings.invalidate();
            globalThis.fetch = originalFetch;
            Reflect.deleteProperty(document, 'cookie');
        }
    });
});

describe(defineBuildListSubscription.name, () => {
    it('shares the live listener and reads for subscribers added during a change', async () => {
        const listeners = new Set<(snapshot: string) => void>();
        const loaded = new DeferredPromise<undefined>();
        const removers: (() => Promise<void>)[] = [];
        let readCount = 0;
        const listenToList = defineBuildListSubscription({
            read() {
                readCount++;
                return Promise.resolve('first read');
            },
            listen(onChange) {
                listeners.add(onChange);
                return () => {
                    listeners.delete(onChange);
                    return Promise.resolve();
                };
            },
        });

        try {
            removers.push(
                listenToList({
                    onList(snapshot) {
                        if (snapshot === 'live change') {
                            removers.push(
                                listenToList({
                                    onList() {},
                                }),
                            );
                        } else {
                            loaded.resolve(undefined);
                        }
                    },
                }),
                listenToList({
                    onList() {},
                }),
            );
            await loaded.promise;
            const initialListenerCount = listeners.size;
            [...listeners].forEach((listener) => listener('live change'));
            removers.push(
                listenToList({
                    onList() {},
                }),
            );

            assert.deepEquals(
                {
                    initialListenerCount,
                    readCount,
                },
                {
                    initialListenerCount: 1,
                    readCount: 2,
                },
            );
        } finally {
            await Promise.all(removers.map((remove) => remove()));
        }
    });
});
