import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isCodexLimitError, readSpentCodexWindow, resolveCodexPlanLimit} from './codex-provider.js';

describe(isCodexLimitError.name, () => {
    it('recognizes usage limits and upstream throttling without retrying unrelated failures', () => {
        assert.isTrue(isCodexLimitError('usageLimitExceeded'));
        assert.isTrue(
            isCodexLimitError({
                httpConnectionFailed: {
                    httpStatusCode: 429,
                },
            }),
        );
        assert.isFalse(isCodexLimitError('contextWindowExceeded'));
    });
});

describe(readSpentCodexWindow.name, () => {
    it('waits for the last exhausted window to reset', () => {
        const primary = {
            usedPercent: 100,
            resetsAt: 100,
        };
        const secondary = {
            usedPercent: 100,
            resetsAt: 200,
        };
        assert.strictEquals(
            readSpentCodexWindow({
                rateLimits: {
                    primary,
                    secondary,
                },
            })?.resetsAt,
            secondary.resetsAt * 1000,
        );
        assert.isUndefined(
            readSpentCodexWindow({
                rateLimits: {
                    primary: {
                        ...primary,
                        usedPercent: 99,
                    },
                    secondary: null,
                },
            }),
        );
    });
});

describe(resolveCodexPlanLimit.name, () => {
    const previousReset = Number.MAX_SAFE_INTEGER;
    const weekly = {
        windowId: 'secondary',
        label: 'Weekly',
        usedPercent: 0,
    };

    it('returns to the picked plan when usage drops before its scheduled reset', () => {
        assert.isUndefined(
            resolveCodexPlanLimit(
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
            assert.strictEquals(resolveCodexPlanLimit(reading, previousReset), previousReset);
        });
    });
});
