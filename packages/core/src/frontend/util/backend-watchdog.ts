import {authStatusEndpoint} from '@agent-storm/common';
import {convertDuration} from 'date-vir';
import {getBackendBaseUrl} from './service-origin.js';

/**
 * How many consecutive transport-level failures count as "the backend really went away" instead of
 * a transient blip. With the frontend polling /folders every 2 s, a threshold of 2 means we declare
 * the backend "down" after ~4 s of failed connect attempts — short enough to catch a `tsx --watch`
 * restart (typically ~2-3 s) when the timing lines up, generous enough to ignore a one-off poll
 * dropout caused by network noise.
 */
const downThreshold = 2;

/**
 * Interval between explicit recovery probes once we've decided the backend is down. Faster than the
 * regular poll so the user spends less time staring at a stale UI after the backend comes back.
 */
const probeIntervalMs = 1000;

const state: {
    consecutiveFailures: number;
    declaredDown: boolean;
    reloading: boolean;
} = {
    consecutiveFailures: 0,
    declaredDown: false,
    reloading: false,
};

/**
 * Trigger a full page reload exactly once. Guarded by `reloading` so concurrent probes / API calls
 * that all observe the recovery moment don't each call `window.location.reload()` and pile up.
 */
export function reloadOnce(): void {
    if (state.reloading) {
        return;
    }
    state.reloading = true;
    /**
     * The service worker answers a load with the page it cached last, so fetching the page first is
     * what gets the reload the build the server serves now. A fetch that stalls still reloads.
     */
    void globalThis
        .fetch('/', {
            cache: 'no-store',
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        seconds: 10,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        })
        .catch(() => undefined)
        .finally(() => window.location.reload());
}

const chunkErrorReloadKey = 'agent-storm-chunk-error-reload';

/**
 * Reloads the page when a lazily loaded chunk fails to load, which happens once a rebuild deletes
 * the chunks an open page was built with. A page that just reloaded for this doesn't reload again,
 * so a build that is missing a chunk outright doesn't reload forever.
 */
export function installChunkErrorReload() {
    globalThis.addEventListener('vite:preloadError', (event) => {
        const lastReloadAtMs = Number(globalThis.sessionStorage.getItem(chunkErrorReloadKey));
        if (
            Date.now() - lastReloadAtMs <
            convertDuration(
                {
                    seconds: 10,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
        ) {
            return;
        }
        event.preventDefault();
        globalThis.sessionStorage.setItem(chunkErrorReloadKey, String(Date.now()));
        reloadOnce();
    });
}

export function notifyBackendSuccess(): void {
    if (state.declaredDown) {
        /**
         * We previously confirmed the backend was gone and now we got a successful response —
         * that's a restart. Reload the whole window so every in-memory state (auth, route,
         * WebSocket connections, pane attachments, VS Code iframes) is rebuilt against the fresh
         * backend.
         */
        reloadOnce();
        return;
    }
    state.consecutiveFailures = 0;
}

export function notifyBackendFailure(): void {
    if (state.reloading) {
        return;
    }
    state.consecutiveFailures += 1;
    if (!state.declaredDown && state.consecutiveFailures >= downThreshold) {
        state.declaredDown = true;
        scheduleProbe();
    }
}

function scheduleProbe(): void {
    if (state.reloading) {
        return;
    }
    setTimeout(() => {
        void probeAndReload();
    }, probeIntervalMs);
}

async function probeAndReload(): Promise<void> {
    if (state.reloading) {
        return;
    } else if (await isBackendReachable()) {
        reloadOnce();
        return;
    }
    scheduleProbe();
}

/**
 * Any HTTP response means the backend process is alive and serving. We only treat true network
 * failures (DNS/connect refused/timeout, i.e. `fetch` itself throwing) as "still down". The probe
 * asks the one route that answers without a login, so a logged-out page still finds the backend.
 */
async function isBackendReachable(): Promise<boolean> {
    try {
        const response = await fetch(`${getBackendBaseUrl()}${authStatusEndpoint.path}`, {
            method: 'GET',
            cache: 'no-store',
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        seconds: 5,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
        return response.status > 0;
    } catch {
        return false;
    }
}
