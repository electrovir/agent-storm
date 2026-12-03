import {type AnyDuration, convertDuration} from 'date-vir';

/**
 * Wraps `load` so a request equal to an earlier one gets that call's result while the result is
 * younger than `freshness`, and concurrent equal requests share one call. A failed call is
 * forgotten, so the next request tries again.
 */
export function createCachedLoad<Request, Response>({
    freshness,
    load,
}: Readonly<{
    freshness: AnyDuration;
    load: (request: Request) => Promise<Response>;
}>) {
    const freshnessMs = convertDuration(freshness, {
        milliseconds: true,
    }).milliseconds;
    const entries = new Map<
        string,
        {
            response: Promise<Response>;
            loadedAtMs: number;
        }
    >();

    return {
        async load(request: Request) {
            const nowMs = Date.now();
            entries.forEach((entry, key) => {
                if (nowMs - entry.loadedAtMs >= freshnessMs) {
                    entries.delete(key);
                }
            });
            const key = JSON.stringify(request);
            const cached = entries.get(key);
            if (cached) {
                return await cached.response;
            }
            const response = load(request);
            entries.set(key, {
                response,
                loadedAtMs: nowMs,
            });
            try {
                return await response;
            } catch (error) {
                if (entries.get(key)?.response === response) {
                    entries.delete(key);
                }
                throw error;
            }
        },
        clear() {
            entries.clear();
        },
    };
}
