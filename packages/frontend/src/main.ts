import {installChunkErrorReload} from '@agent-storm/core/frontend';
import {serviceWorkerPath} from './util/service-worker.js';

/** Installed before the app's own chunk loads, so the app failing to load also reloads it. */
installChunkErrorReload();

/**
 * Without a certificate, Agent Storm serves only its HTTPS setup over plain http, so that is all a
 * plain http page loads.
 */
if (globalThis.location.protocol === 'https:') {
    if ('serviceWorker' in navigator) {
        /** Registered on every load: the worker is what serves the app from its cache. */
        void navigator.serviceWorker.register(serviceWorkerPath, {
            scope: '/',
        });
    }
    await import('./ui/elements/vir-app.element.js');
} else {
    const {VirHttpsSetup} = await import('./ui/elements/vir-https-setup.element.js');
    document.body.replaceChildren(document.createElement(VirHttpsSetup.tagName));
}
