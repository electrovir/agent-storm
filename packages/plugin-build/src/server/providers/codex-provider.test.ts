import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isCodexLimitError, readSpentCodexWindow} from './codex-provider.js';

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
