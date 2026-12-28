import {assert, assertWrap} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {type AnyDuration} from 'date-vir';
import {listUnfinishedSpans, recordFreezeTrail, setDebugLogEnabled} from './debug-log.js';

describe(listUnfinishedSpans.name, () => {
    it('lists only the spans that never ended', () => {
        assert.deepEquals(
            listUnfinishedSpans([
                {
                    event: 'start a',
                },
                {
                    event: 'start b',
                },
                {
                    event: 'end b',
                },
            ]),
            [
                'a',
            ],
        );
    });
    it('ignores an end whose start was trimmed off the trail', () => {
        assert.deepEquals(
            listUnfinishedSpans([
                {
                    event: 'end a',
                },
            ]),
            [],
        );
    });
});

describe(recordFreezeTrail.name, () => {
    it('keeps healthy renders in memory and saves only once per visible stall', () => {
        const originalNow = Date.now;
        const minute = {
            milliseconds: 60_000,
        } as const satisfies AnyDuration;
        const startedAt = Date.now();
        function readTrail() {
            const key = createArray(localStorage.length, (index) => localStorage.key(index)).find(
                (key) => key?.startsWith('agent-storm-freeze-trail:'),
            );
            return key ? localStorage.getItem(key) : undefined;
        }
        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
        });
        try {
            Date.now = () => startedAt;
            setDebugLogEnabled(true);
            recordFreezeTrail('healthy');
            assert.isUndefined(readTrail());

            Date.now = () => startedAt + minute.milliseconds;
            recordFreezeTrail('stalled');
            const saved = assertWrap.isDefined(readTrail());
            assert.isTrue(saved.includes('stalled'));
            Date.now = () => startedAt + 2 * minute.milliseconds;
            recordFreezeTrail('still stalled');
            assert.strictEquals(readTrail(), saved);

            globalThis.dispatchEvent(new Event('visibilitychange'));
            recordFreezeTrail('recovered');
            assert.isUndefined(readTrail());
            Date.now = () => startedAt + 3 * minute.milliseconds;
            recordFreezeTrail('another stall');
            assert.isTrue(assertWrap.isDefined(readTrail()).includes('another stall'));
        } finally {
            setDebugLogEnabled(false);
            Date.now = originalNow;
            Reflect.deleteProperty(document, 'visibilityState');
        }
    });
});
