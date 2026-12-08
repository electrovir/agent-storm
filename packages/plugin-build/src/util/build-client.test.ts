import {assert} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {defineBuildListSubscription} from './build-client.js';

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
