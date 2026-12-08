/**
 * Shares one running `read` between overlapping callers.
 *
 * @category Util
 */
export function createSingleFlight<Result>(read: () => Promise<Result>) {
    const flight: {pending: Promise<Result> | undefined} = {
        pending: undefined,
    };
    return {
        /** Joins the running read, or starts a new one when none is running. */
        run() {
            const reading = (flight.pending ??= read().finally(() => {
                /** A discarded read must not clear the read that replaced it. */
                if (flight.pending === reading) {
                    flight.pending = undefined;
                }
            }));
            return reading;
        },
        /**
         * Makes the next `run` start a new read even while one is running, for when a write makes
         * the running read's result stale.
         */
        discard() {
            flight.pending = undefined;
        },
    };
}
