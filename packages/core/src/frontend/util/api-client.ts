import {agentStormService, clientDebugLogEndpoint, pluginCallEndpoint} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {type BivariantFunction, HttpStatus, mapObjectValuesSync} from '@augment-vir/common';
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
import {checkValidShape} from 'object-shape-tester';
import {csrfHeaderName, readLoginCsrfToken, recheckLogin} from './auth.js';
import {notifyBackendFailure, notifyBackendSuccess} from './backend-watchdog.js';
import {isDebugLogEnabled, logRequestTiming, setDebugLogSender} from './debug-log.js';
import {PerfCategory, recordPerf} from './perf-stats.js';
import {getBackendBaseUrl} from './service-origin.js';

/**
 * Sends the login's CSRF token on every request, beside the login cookie the browser sends itself.
 * Requests wait until someone is logged in. The watchdog sees the HTTP response before rest-vir
 * validates its body.
 */
const authFetch: ClientFetch = async (url, requestInit) => {
    const headers = new Headers(requestInit.headers);
    const csrfToken = readLoginCsrfToken();
    headers.set(csrfHeaderName, check.isString(csrfToken) ? csrfToken : await csrfToken);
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
const requestsByEndpoint = new WeakMap<
    EndpointDefinition,
    Readonly<{
        methods: Partial<
            Record<
                DefinableHttpMethod,
                Readonly<{
                    fetch: ReturnType<typeof client.fetch>[DefinableHttpMethod];
                    category: PerfCategory.Request;
                    name: string;
                }>
            >
        >;
        isTimingLogged: boolean;
    }>
>();

function cacheEndpointRequests(endpoint: Parameters<typeof client.fetch>[0]) {
    const path = endpoint.path;
    const requests = {
        methods: mapObjectValuesSync(client.fetch(endpoint), (method, fetch) => {
            return {
                fetch,
                category: PerfCategory.Request,
                name: `${method} ${path}`,
            } as const;
        }),
        /** Logging the debug log's own sends would log a send for every send. */
        isTimingLogged: path !== clientDebugLogEndpoint.path,
    };
    requestsByEndpoint.set(endpoint, requests);
    return requests;
}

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
    /**
     * Runs on every request, so the lookup skips the factory closure `getOrSetFromMap` would
     * allocate.
     */
    const {methods, isTimingLogged} =
        requestsByEndpoint.get(endpoint) || cacheEndpointRequests(endpoint);
    const request = assertWrap.isDefined(methods[method]);
    const runFetch = request.fetch satisfies BivariantFunction<any, Promise<unknown>> as (
        ...fetchParams: typeof params
    ) => Promise<EndpointFetchOutput<any, any, true>>;
    const startedAt = performance.now();
    const pendingResult = runFetch(...params);
    /** Try/finally on the awaited call avoids the promise `.finally` creates. */
    let result: Awaited<typeof pendingResult>;
    try {
        result = await pendingResult;
    } finally {
        const respondedAt = performance.now();
        recordPerf(request, respondedAt - startedAt);
        if (isTimingLogged && isDebugLogEnabled()) {
            const fetchParams = params[0];
            const pluginCall =
                endpoint.path === pluginCallEndpoint.path &&
                fetchParams &&
                'requestData' in fetchParams
                    ? fetchParams.requestData
                    : undefined;
            logRequestTiming({
                name: checkValidShape(
                    pluginCall,
                    pluginCallEndpoint.requests[HttpMethod.Post].requestData,
                )
                    ? `${pluginCall.pluginId}.${pluginCall.call}`
                    : request.name,
                startedAt,
                respondedAt,
            });
        }
    }
    if (result.Ok) {
        return result.Ok.responseData;
    }
    const errorOutput = result.unexpectedError;
    if (errorOutput?.status === HttpStatus.Unauthorized) {
        void recheckLogin();
    }
    throw new Error(`${request.name} failed: ${String(errorOutput?.responseData)}`);
}

setDebugLogSender((requestData) => {
    return fetchApi(clientDebugLogEndpoint, HttpMethod.Post, {
        requestData,
    });
});
