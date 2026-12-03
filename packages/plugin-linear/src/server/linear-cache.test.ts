import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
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
});
