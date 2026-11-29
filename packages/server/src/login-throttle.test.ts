import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createLoginThrottle} from './login-throttle.js';

function createTestThrottle() {
    const clock = {
        now: 0,
    };
    return {
        clock,
        throttle: createLoginThrottle({
            maxAttempts: 2,
            window: {
                minutes: 1,
            },
            now() {
                return clock.now;
            },
        }),
    };
}

describe(createLoginThrottle.name, () => {
    it('blocks a key after too many attempts until they age out', () => {
        const {clock, throttle} = createTestThrottle();
        const attempts = [
            throttle.reserveAttempt('alice'),
            throttle.reserveAttempt('alice'),
            throttle.reserveAttempt('alice'),
            throttle.reserveAttempt('bob'),
        ];
        clock.now = 60_001;
        assert.deepEquals(
            {
                attempts,
                afterWindow: throttle.reserveAttempt('alice'),
            },
            {
                attempts: [
                    true,
                    true,
                    false,
                    true,
                ],
                afterWindow: true,
            },
        );
    });

    it('forgets attempts once one succeeds', () => {
        const {throttle} = createTestThrottle();
        throttle.reserveAttempt('alice');
        throttle.reserveAttempt('alice');
        throttle.clearAttempts('alice');
        assert.isTrue(throttle.reserveAttempt('alice'));
    });
});
