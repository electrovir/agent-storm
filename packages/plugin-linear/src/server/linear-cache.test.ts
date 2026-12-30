import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mock} from 'node:test';
import {createCachedLoad} from './linear-cache.js';

describe(createCachedLoad.name, () => {
    it('shares one call between equal requests and calls again for a different one', async () => {
        const requests: string[] = [];
        const cachedLoad = createCachedLoad({
            freshness: {
                minutes: 1,
            },
            load(request: string) {
                requests.push(request);
                return Promise.resolve(request.toUpperCase());
            },
        });
        assert.deepEquals(
            await Promise.all([
                cachedLoad.load('a'),
                cachedLoad.load('a'),
                cachedLoad.load('b'),
            ]),
            [
                'A',
                'A',
                'B',
            ],
        );
        await cachedLoad.load('a');
        assert.deepEquals(requests, [
            'a',
            'b',
        ]);
    });
    it('calls again after a failed call', async () => {
        const loads = [
            () => Promise.reject(new Error('Linear is down.')),
            () => Promise.resolve('loaded'),
        ];
        const cachedLoad = createCachedLoad({
            freshness: {
                minutes: 1,
            },
            async load() {
                return await (loads.shift() || (() => Promise.resolve('')))();
            },
        });
        await assert.throws(cachedLoad.load(undefined), {
            matchMessage: 'Linear is down.',
        });
        assert.strictEquals(await cachedLoad.load(undefined), 'loaded');
    });

    it('keeps a slow request shared and ages its result from completion', async () => {
        const freshness = {
            milliseconds: 1000,
        };
        let elapsed = 0;
        let wallTime = Date.now();
        const monotonicClock = mock.method(performance, 'now', () => elapsed);
        const wallClock = mock.method(Date, 'now', () => wallTime);
        const delayed = Promise.withResolvers<string>();
        let readCount = 0;
        const cachedLoad = createCachedLoad({
            freshness,
            load() {
                return ++readCount === 1 ? delayed.promise : Promise.resolve('new');
            },
        });
        try {
            const first = cachedLoad.load('issue');
            elapsed += freshness.milliseconds + 1;
            wallTime += freshness.milliseconds + 1;
            const overlapping = cachedLoad.load('issue');
            delayed.resolve('original');
            const results = await Promise.all([
                first,
                overlapping,
            ]);

            elapsed += freshness.milliseconds - 1;
            wallTime -= freshness.milliseconds * 2;
            const warm = await cachedLoad.load('issue');
            elapsed++;
            const expired = await cachedLoad.load('issue');

            assert.deepEquals(
                {
                    results,
                    warm,
                    expired,
                    readCount,
                },
                {
                    results: [
                        'original',
                        'original',
                    ],
                    warm: 'original',
                    expired: 'new',
                    readCount: 2,
                },
            );
        } finally {
            monotonicClock.mock.restore();
            wallClock.mock.restore();
        }
    });

    it('keeps a replacement entry when a cleared request rejects', async () => {
        const delayed = Promise.withResolvers<string>();
        let readCount = 0;
        const cachedLoad = createCachedLoad({
            freshness: {
                minutes: 1,
            },
            load() {
                return ++readCount === 1 ? delayed.promise : Promise.resolve('new');
            },
        });
        const rejected = assert.throws(cachedLoad.load('issue'), {
            matchMessage: 'Old request failed.',
        });
        cachedLoad.clear();
        assert.strictEquals(await cachedLoad.load('issue'), 'new');
        delayed.reject(new Error('Old request failed.'));
        await rejected;
        assert.deepEquals(
            {
                result: await cachedLoad.load('issue'),
                readCount,
            },
            {
                result: 'new',
                readCount: 2,
            },
        );
    });
});
