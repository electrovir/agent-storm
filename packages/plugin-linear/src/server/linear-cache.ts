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
            expiresAtMs: number;
        }
    >();
    let earliestExpiryAtMs = Infinity;

    return {
        async load(request: Request) {
            const nowMs = performance.now();
            const key = JSON.stringify(request);
            const cached = entries.get(key);
            if (cached && nowMs < cached.expiresAtMs) {
                return await cached.response;
            }
            if (nowMs >= earliestExpiryAtMs) {
                earliestExpiryAtMs = Infinity;
                entries.forEach((entry, key) => {
                    if (entry.expiresAtMs <= nowMs) {
                        entries.delete(key);
                    } else {
                        earliestExpiryAtMs = Math.min(earliestExpiryAtMs, entry.expiresAtMs);
                    }
                });
            }
            const entry = {
                response: load(request),
                expiresAtMs: Infinity,
            };
            entries.set(key, entry);
            try {
                const response = await entry.response;
                if (entries.get(key) === entry) {
                    entry.expiresAtMs = performance.now() + freshnessMs;
                    earliestExpiryAtMs = Math.min(earliestExpiryAtMs, entry.expiresAtMs);
                }
                return response;
            } catch (error) {
                if (entries.get(key) === entry) {
                    entries.delete(key);
                }
                throw error;
            }
        },
        clear() {
            entries.clear();
            earliestExpiryAtMs = Infinity;
        },
    };
}
