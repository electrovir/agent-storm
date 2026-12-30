import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {resolvePlanLimit} from './plan-limit.js';

describe(resolvePlanLimit.name, () => {
    const previousReset = Number.MAX_SAFE_INTEGER;
    const weekly = {
        windowId: 'secondary',
        label: 'Weekly',
        usedPercent: 0,
    };

    it('returns to the picked plan when usage drops before its scheduled reset', () => {
        assert.isUndefined(
            resolvePlanLimit(
                {
                    windows: [weekly],
                },
                previousReset,
            ),
        );
    });

    it('keeps the fallback when a reading cannot confirm capacity', () => {
        [
            {
                windows: [],
            },
            {
                windows: [weekly],
                problem: 'Read failed.',
            },
            {
                windows: [
                    weekly,
                    {
                        windowId: 'primary',
                        label: '5-hour',
                        usedPercent: 100,
                    },
                ],
            },
        ].forEach((reading) => {
            assert.strictEquals(resolvePlanLimit(reading, previousReset), previousReset);
        });
    });
});
