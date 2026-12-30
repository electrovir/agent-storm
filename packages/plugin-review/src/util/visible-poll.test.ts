import {assert} from '@augment-vir/assert';
import {DeferredPromise, wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {startVisiblePoll} from './visible-poll.js';

describe(startVisiblePoll.name, () => {
    it('polls only while visible, one at a time, until stopped', async () => {
        const page = {
            isHidden: true,
        };
        Object.defineProperty(globalThis.document, 'hidden', {
            configurable: true,
            get() {
                return page.isHidden;
            },
        });
        const neverSettling = new DeferredPromise();
        let pollCount = 0;
        const stop = startVisiblePoll({
            interval: {
                milliseconds: 100,
            },
            poll() {
                pollCount++;
                return neverSettling.promise;
            },
        });
        try {
            const hiddenCount = pollCount;
            page.isHidden = false;
            globalThis.document.dispatchEvent(new Event('visibilitychange'));
            const visibleCount = pollCount;
            await wait({
                milliseconds: 150,
            });
            const pendingCount = pollCount;
            stop();
            await wait({
                milliseconds: 200,
            });

            assert.deepEquals(
                {
                    hiddenCount,
                    visibleCount,
                    pendingCount,
                    stoppedCount: pollCount,
                },
                {
                    hiddenCount: 0,
                    visibleCount: 1,
                    pendingCount: 1,
                    stoppedCount: 1,
                },
            );
        } finally {
            stop();
            /** Uncovers `Document.prototype`'s own `hidden` accessor again. */
            Reflect.deleteProperty(globalThis.document, 'hidden');
        }
    });
});
