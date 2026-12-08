import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createSingleFlight} from './single-flight.js';

function createCountedFlight() {
    const counter = {
        reads: 0,
    };
    const flight = createSingleFlight(async () => {
        counter.reads++;
        const readNumber = counter.reads;
        await Promise.resolve();
        return readNumber;
    });
    return {
        counter,
        flight,
    };
}

describe(createSingleFlight.name, () => {
    it('shares one read between overlapping callers, then reads again', async () => {
        const {counter, flight} = createCountedFlight();
        assert.deepEquals(
            await Promise.all([
                flight.run(),
                flight.run(),
            ]),
            [
                1,
                1,
            ],
        );
        assert.strictEquals(await flight.run(), 2);
        assert.strictEquals(counter.reads, 2);
    });

    it('starts a new read after discard without letting the old one clear it', async () => {
        const {counter, flight} = createCountedFlight();
        const first = flight.run();
        flight.discard();
        const second = flight.run();
        assert.deepEquals(
            await Promise.all([
                first,
                second,
            ]),
            [
                1,
                2,
            ],
        );
        await Promise.all([
            flight.run(),
            flight.run(),
        ]);
        assert.strictEquals(counter.reads, 3);
    });
});
