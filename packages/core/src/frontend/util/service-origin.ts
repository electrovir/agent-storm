import {check} from '@augment-vir/assert';

/**
 * The origin the backend is reachable at, which is the page's own origin, since the backend serves
 * the frontend. `RestVirClient` (in `api-client.ts`) is constructed with this as its `baseUrl`, and
 * the VS Code proxy helpers concatenate their paths onto it.
 */
export function getBackendBaseUrl() {
    return check.isUndefined(globalThis.location)
        ? 'https://localhost:41880'
        : globalThis.location.origin;
}
