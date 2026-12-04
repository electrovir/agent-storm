import {agentStormService, clientDebugLogEndpoint, pluginCallEndpoint} from '@agent-storm/common';
import {assertWrap} from '@augment-vir/assert';
import {type BivariantFunction, getOrSetFromMap, HttpStatus} from '@augment-vir/common';
import {
    type ClientFetch,
    type DefinableHttpMethod,
    type EndpointDefinition,
    type EndpointFetchOutput,
    type EndpointFetchParams,
    type EndpointResponseType,
    HttpMethod,
    RestVirClient,
} from '@rest-vir/api';
import {csrfHeaderName, ensureLoggedIn, recheckLogin} from './auth.js';
import {notifyBackendFailure, notifyBackendSuccess} from './backend-watchdog.js';
import {logRequestTiming, setDebugLogSender} from './debug-log.js';
import {PerfCategory, recordPerf} from './perf-stats.js';
import {getBackendBaseUrl} from './service-origin.js';

/**
 * Sends the login's CSRF token on every request, beside the login cookie the browser sends itself.
 * Requests wait until someone is logged in. The watchdog sees the HTTP response before rest-vir
 * validates its body.
 */
const authFetch: ClientFetch = async (url, requestInit) => {
    const headers = new Headers(requestInit.headers);
    headers.set(csrfHeaderName, await ensureLoggedIn());
    const pendingResponse = fetch(url, {
        ...requestInit,
        headers,
    });
    let response: Response;
    try {
        response = await pendingResponse;
    } catch (error) {
        notifyBackendFailure();
        throw error;
    }
    notifyBackendSuccess();
    return response;
};

/**
 * Shared rest-vir client. `baseUrl` is the page-derived backend origin; `authFetch` adds the CSRF
 * header to every request. Exposed so the terminal element can open the `/pty` WebSocket through
 * the same client (and thus the same base URL derivation).
 */
export const client = new RestVirClient(agentStormService, getBackendBaseUrl(), authFetch);

/** The client's fetch methods per endpoint definition, so a call does not rebuild them. */
const methodsByEndpoint = new WeakMap<
    EndpointDefinition,
    Partial<ReturnType<typeof client.fetch>>
>();

/** Unwraps the `Ok` response data and starts a fresh login check on `401`. */
export async function fetchApi<
    const Endpoint extends EndpointDefinition & {
        path: keyof (typeof agentStormService)['endpoints'];
    },
    const Method extends Extract<keyof NoInfer<Endpoint>['requests'], DefinableHttpMethod>,
>(
    endpoint: Endpoint,
    method: Method,
    ...params: EndpointFetchParams<NoInfer<Endpoint>, NoInfer<Method>>
): Promise<EndpointResponseType<Endpoint, Method, typeof HttpStatus.Ok>> {
    /**
     * The client's per-method fetch type can't be indexed by a generic method, so the pairing of
     * this endpoint's fetch with its own params is asserted once here. The signature above is what
     * callers are checked against.
     */
    const methods = getOrSetFromMap(methodsByEndpoint, endpoint, () => client.fetch(endpoint));
    const runFetch = assertWrap.isDefined(methods[method]) satisfies BivariantFunction<
        any,
        Promise<unknown>
    > as (...fetchParams: typeof params) => Promise<EndpointFetchOutput<any, any, true>>;
    const startedAt = performance.now();
    const result = await runFetch(...params).finally(() => {
        const name = `${method} ${endpoint.path}`;
        recordPerf({
            category: PerfCategory.Request,
            name,
            milliseconds: performance.now() - startedAt,
        });
        /**
         * Plugin calls are logged by their call's name instead. Logging the debug log's own sends
         * would log a send for every send.
         */
        if (
            endpoint.path !== pluginCallEndpoint.path &&
            endpoint.path !== clientDebugLogEndpoint.path
        ) {
            logRequestTiming({
                name,
                startedAt,
            });
        }
    });
    if (result.Ok) {
        return result.Ok.responseData;
    }
    const errorOutput = result.unexpectedError;
    if (errorOutput?.status === HttpStatus.Unauthorized) {
        void recheckLogin();
    }
    throw new Error(`${method} ${endpoint.path} failed: ${String(errorOutput?.responseData)}`);
}

setDebugLogSender((requestData) => {
    return fetchApi(clientDebugLogEndpoint, HttpMethod.Post, {
        requestData,
    });
});
