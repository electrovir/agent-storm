import {type MaybePromise} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';

export function startVisiblePoll({
    interval,
    poll,
}: Readonly<{
    interval: AnyDuration;
    poll: () => MaybePromise<void>;
}>) {
    const pollInterval = convertDuration(interval, {
        milliseconds: true,
    });
    const timing: {
        nextAt: number;
        timer: ReturnType<typeof setTimeout> | undefined;
        pending: Readonly<{retryAt: number}> | undefined;
        isStopped: boolean;
    } = {
        nextAt: 0,
        timer: undefined,
        pending: undefined,
        isStopped: false,
    };

    function canSchedulePoll() {
        return !timing.isStopped && !document.hidden;
    }

    async function pollWhenVisible() {
        clearTimeout(timing.timer);
        if (!canSchedulePoll()) {
            return;
        }
        const now = performance.now();
        const nextAt = Math.max(timing.nextAt, timing.pending?.retryAt ?? 0);
        if (now < nextAt) {
            timing.timer = setTimeout(pollWhenVisible, Math.ceil(nextAt - now));
            return;
        }

        /**
         * Holds the next poll while this one is pending, for one extra interval at most so a hung
         * request can't stop polling.
         */
        const request = {
            retryAt: now + 2 * pollInterval.milliseconds,
        };
        timing.pending = request;
        timing.nextAt = now + pollInterval.milliseconds;
        timing.timer = setTimeout(pollWhenVisible, Math.ceil(pollInterval.milliseconds));
        try {
            await poll();
        } finally {
            if (timing.pending === request) {
                timing.pending = undefined;
                if (canSchedulePoll() && performance.now() >= timing.nextAt) {
                    clearTimeout(timing.timer);
                    timing.timer = setTimeout(pollWhenVisible, 0);
                }
            }
        }
    }

    document.addEventListener('visibilitychange', pollWhenVisible);
    void pollWhenVisible();
    return () => {
        timing.isStopped = true;
        clearTimeout(timing.timer);
        document.removeEventListener('visibilitychange', pollWhenVisible);
    };
}
