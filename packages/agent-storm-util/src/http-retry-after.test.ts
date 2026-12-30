import {assert} from '@augment-vir/assert';
import {assertWrapTestContext, describe, it, TestEnv} from '@augment-vir/test';
import {calculateRelativeDate, getNowInUtcTimezone, toHttpDateString, toTimestamp} from 'date-vir';
import {readRetryAfterResumeAtMs} from './http-retry-after.js';

describe(readRetryAfterResumeAtMs.name, () => {
    it('reads delay seconds and an HTTP date as absolute times', (context) => {
        const {mock} = assertWrapTestContext(context, TestEnv.Node);
        mock.timers.enable({
            apis: ['Date'],
            now: Date.UTC(2026, 11, 25, 9),
        });
        const resumeAt = calculateRelativeDate(getNowInUtcTimezone(), {
            minutes: 3,
        });
        assert.deepEquals(
            [
                readRetryAfterResumeAtMs(' 180 '),
                readRetryAfterResumeAtMs(toHttpDateString(resumeAt)),
                readRetryAfterResumeAtMs('0'),
            ],
            [
                toTimestamp(resumeAt),
                toTimestamp(resumeAt),
                Date.now(),
            ],
        );
    });

    it('rejects absent, malformed, and overflowing retry times', () => {
        assert.isTrue(
            [
                null,
                '',
                '-3',
                '4.5',
                'Tue, 99 Nov 2026 16:00:00 GMT',
                '9007199254740991',
            ].every((header) => readRetryAfterResumeAtMs(header) == undefined),
        );
    });
});
