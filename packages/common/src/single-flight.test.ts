import {assert} from '@augment-vir/assert';
import {createArray, DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createKeyedSingleFlight} from './single-flight.js';

describe(createKeyedSingleFlight.name, () => {
    it('shares a running read until it settles', async () => {
        const flight = createKeyedSingleFlight<string, number>();
        const keys: string[] = [];
        function run(key: string) {
            return flight.run(key, () => {
                keys.push(key);
                return Promise.resolve(keys.length);
            });
        }
        assert.deepEquals(
            [
                await Promise.all([
                    run('first'),
                    run('first'),
                    run('second'),
                ]),
                await run('first'),
            ],
            [
                [
                    1,
                    1,
                    2,
                ],
                3,
            ],
        );
    });
    it('keeps sharing the read that replaced a discarded one', async () => {
        const flight = createKeyedSingleFlight<string, string>();
        const reads = createArray(2, () => new DeferredPromise<string>());
        const discarded = flight.run('key', () => reads[0].promise);
        flight.discard('key');
        const replacement = flight.run('key', () => reads[1].promise);
        reads[0].resolve('old');
        await discarded;
        const joined = flight.run('key', () => Promise.reject(new Error('Read again.')));
        reads[1].resolve('new');
        assert.deepEquals(
            await Promise.all([
                replacement,
                joined,
            ]),
            [
                'new',
                'new',
            ],
        );
    });
});
