/** Shares one running read between overlapping callers with the same key. */
export function createKeyedSingleFlight<Key, Result>() {
    const pendingByKey = new Map<Key, Promise<Result>>();
    return {
        run(key: Key, read: () => Promise<Result>) {
            const pending = pendingByKey.get(key);
            if (pending) {
                return pending;
            }
            const reading = read().finally(() => {
                /** A discarded read must not clear the read that replaced it. */
                if (pendingByKey.get(key) === reading) {
                    pendingByKey.delete(key);
                }
            });
            pendingByKey.set(key, reading);
            return reading;
        },
        /** The next `run` for `key` reads again, even while the discarded read is still running. */
        discard(key: Key) {
            pendingByKey.delete(key);
        },
        discardAll() {
            pendingByKey.clear();
        },
    };
}
