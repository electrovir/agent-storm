import {type AnyDuration, convertDuration} from 'date-vir';

/**
 * Counts login attempts per key (a normalized username) and blocks a key after too many within
 * `window`, until its oldest counted attempt ages out. A successful attempt clears its key.
 */
export function createLoginThrottle({
    maxAttempts,
    window,
    now = Date.now,
}: Readonly<{
    maxAttempts: number;
    window: Readonly<AnyDuration>;
    /** Tests pass a fake clock. */
    now?: (() => number) | undefined;
}>) {
    const windowMs = convertDuration(window, {
        milliseconds: true,
    }).milliseconds;
    const attempts = new Map<string, ReadonlyArray<number>>();

    /** Drops expired attempts from every key, so keys nobody retries don't pile up. */
    function sweepExpired() {
        const cutoff = now() - windowMs;
        attempts.forEach((attemptTimes, key) => {
            const recent = attemptTimes.filter((attemptedAt) => attemptedAt > cutoff);
            if (recent.length) {
                attempts.set(key, recent);
            } else {
                attempts.delete(key);
            }
        });
    }

    return {
        /**
         * Counts an attempt for `key` before it is checked, so attempts sent while another is still
         * being checked count too. False, counting nothing, once the key has too many.
         */
        reserveAttempt(key: string) {
            sweepExpired();
            const recent = attempts.get(key) || [];
            if (recent.length >= maxAttempts) {
                return false;
            }
            attempts.set(key, [
                ...recent,
                now(),
            ]);
            return true;
        },
        clearAttempts(key: string) {
            attempts.delete(key);
        },
    };
}
