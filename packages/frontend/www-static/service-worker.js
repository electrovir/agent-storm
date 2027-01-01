/**
 * Serves the app's page and build files from a cache, so the app opens without waiting on the
 * network, shows the server's push notifications, and opens the app at a notification's route when
 * one is clicked. Plain JavaScript so it's served as is, from the same path, by vite and by a
 * release.
 */

/** Served as is, with no bundler, so it can't import `url-vir`. */
/* eslint-disable @virmator/prefer-parse-url */

const cacheName = 'agent-storm-app';
/** Every route is the same page, so it's cached once, under the root. */
const pageKey = '/';
/** The list `assetListPlugin` in `packages/frontend/configs/vite.config.ts` puts in the page. */
const assetListPattern = /<meta name="agent-storm-assets" content="([^"]*)"/;

self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== self.location.origin) {
        return;
    } else if (request.mode === 'navigate') {
        /** Frames and sandboxed files are the server's own pages, not the app's. */
        if (request.destination === 'document' && !url.pathname.startsWith('/sandboxed-files/')) {
            event.respondWith(servePage(event));
        }
    } else if (url.pathname === pageKey) {
        /** The app fetches the page itself to update the cached one before reloading. */
        event.respondWith(fetchPage(request));
    } else if (url.pathname.startsWith('/assets/')) {
        event.respondWith(serveAsset(request));
    }
});

/**
 * Answers from the cache when it has the page, and updates the cache in the background, so a build
 * the server switched to shows from the next load on.
 */
async function servePage(event) {
    try {
        const cached = await (await caches.open(cacheName)).match(pageKey);
        if (cached) {
            event.waitUntil(fetchPage(pageKey).catch(() => {}));
            return cached;
        }
    } catch {
        /** A broken cache must not keep the app from loading. */
    }
    const response = await fetch(event.request);
    event.waitUntil(cachePage(response.clone()).catch(() => {}));
    return response;
}

/** Resolves once the page is cached, so a reload right after gets it from the cache. */
async function fetchPage(request) {
    const response = await fetch(request);
    await cachePage(response.clone()).catch(() => {});
    return response;
}

/**
 * Caches a page only once every build file it lists is cached, so a cached page never loads a file
 * that neither the cache nor the server has. Then drops the files it doesn't list, which are
 * earlier builds'. Skips responses that aren't a built page, such as the server's placeholder while
 * it's building.
 */
async function cachePage(response) {
    const assetList = response.ok && assetListPattern.exec(await response.clone().text())?.[1];
    if (!assetList) {
        return;
    }
    const assetPaths = assetList.split(' ');
    const cache = await caches.open(cacheName);
    await Promise.all(
        assetPaths.map(async (assetPath) => {
            if (!(await cache.match(assetPath))) {
                await cache.add(assetPath);
            }
        }),
    );
    await cache.put(pageKey, response);
    const cachedRequests = await cache.keys();
    await Promise.all(
        cachedRequests
            .filter((cachedRequest) => {
                const cachedPath = new URL(cachedRequest.url).pathname;
                return cachedPath !== pageKey && !assetPaths.includes(cachedPath);
            })
            .map((cachedRequest) => cache.delete(cachedRequest)),
    );
}

/** A build file's name changes with its contents, so a cached one is never outdated. */
async function serveAsset(request) {
    const cached = await caches
        .open(cacheName)
        .then((cache) => cache.match(new URL(request.url).pathname))
        .catch(() => undefined);
    return cached || (await fetch(request));
}

self.addEventListener('push', (event) => {
    const notification = event.data ? event.data.json() : {};
    const paths = Array.isArray(notification.paths) ? notification.paths : [];
    event.waitUntil(
        self.registration.showNotification(notification.title || 'agent-storm', {
            body: [
                notification.reason,
                notification.body,
                notification.folderName,
            ]
                .filter(Boolean)
                .join('\n'),
            icon: '/web-app-manifest-192x192.png',
            /** One notification per route: a newer one about the same thread replaces the older. */
            tag: paths.length ? JSON.stringify(paths) : notification.id,
            renotify: true,
            requireInteraction: !!notification.isPersistent,
            data: {
                id: notification.id,
                paths,
            },
        }),
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(openApp(event.notification.data?.paths || []));
});

/** Navigates an open window when there is one, since a second window would load the app again. */
async function openApp(paths) {
    const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
    });
    const existing = windows.find((client) => client.focused) || windows[0];
    const target =
        existing || (await self.clients.openWindow(`/${paths.map(encodeURIComponent).join('/')}`));
    target?.postMessage({
        paths,
    });
    if (existing) {
        /**
         * `focus` rejects when the browser won't or can't raise the window, which must not lose the
         * route.
         */
        await existing.focus().catch(() => {});
    }
}
