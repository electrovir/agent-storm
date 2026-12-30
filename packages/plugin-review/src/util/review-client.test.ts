import {ThreadOrigin} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {DeferredPromise, pickObjectKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {queueReviewThreadRead, reviewClient} from './review-client.js';

describe(queueReviewThreadRead.name, () => {
    it('shares queued reads for one folder and dispatches a later read while the first is pending', async () => {
        const originalCall = pickObjectKeys(reviewClient, [
            'call',
        ]);
        const reply = new DeferredPromise<void>();
        const folders: string[] = [];
        const firstFolder = '/fixture-first';
        const secondFolder = '/fixture-second';
        Object.assign(reviewClient, {
            async call(name: string, {folder}: Readonly<{folder: string}>) {
                assert.strictEquals(name, 'readReviewThreads');
                const readNumber = folders.push(folder);
                await reply.promise;
                return {
                    threads: [
                        {
                            threadId: `thread-${readNumber}`,
                            origin: ThreadOrigin.Review,
                        },
                    ],
                };
            },
        });
        try {
            const first = queueReviewThreadRead(firstFolder);
            const shared = queueReviewThreadRead(firstFolder);
            const independent = queueReviewThreadRead(secondFolder);
            await Promise.resolve();
            const later = queueReviewThreadRead(firstFolder);
            await Promise.resolve();
            assert.deepEquals(folders, [
                firstFolder,
                secondFolder,
                firstFolder,
            ]);
            reply.resolve();
            const responses = await Promise.all([
                first,
                shared,
                independent,
                later,
            ]);
            assert.deepEquals(
                responses.flatMap(({threads}) => threads.map(({threadId}) => threadId)),
                [
                    'thread-1',
                    'thread-1',
                    'thread-2',
                    'thread-3',
                ],
            );
        } finally {
            if (!reply.isSettled) {
                reply.resolve();
            }
            Object.assign(reviewClient, originalCall);
        }
    });
});
