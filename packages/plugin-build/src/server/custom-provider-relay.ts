import {check} from '@augment-vir/assert';
import {
    getObjectTypedKeys,
    HttpStatus,
    log,
    typedObjectFromEntries,
    wait,
} from '@augment-vir/common';
import {writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {createServer, type IncomingHttpHeaders, type Server} from 'node:http';
import {Readable} from 'node:stream';
import {buffer} from 'node:stream/consumers';
import {pipeline} from 'node:stream/promises';
import {checkValidShape} from 'object-shape-tester';
import {type CustomProvider} from '../build-api.js';
import {extractFetchErrorMessage} from './custom-provider-models.js';
import {jsonObjectShape, parseExtraBody} from './custom-provider-store.js';

/**
 * Hop-by-hop headers, and the ones `fetch` sets itself. `fetch` decompresses the response, so its
 * `content-encoding` and `content-length` no longer describe the body passed on.
 */
const skippedHeaders = [
    'connection',
    'keep-alive',
    'transfer-encoding',
    'host',
    'content-length',
    'content-encoding',
    'accept-encoding',
];

function toForwardedHeaders(headers: Readonly<IncomingHttpHeaders> | Readonly<Headers>) {
    return (headers instanceof Headers ? [...headers.entries()] : Object.entries(headers)).flatMap(
        ([
            name,
            value,
        ]): [
            string,
            string,
        ][] => {
            return value == undefined || skippedHeaders.includes(name.toLowerCase())
                ? []
                : [
                      [
                          name,
                          check.isArray(value) ? value.join(', ') : value,
                      ],
                  ];
        },
    );
}

/**
 * The request body with the custom provider's extra fields added.
 *
 * @throws When there are fields to add and the body isn't a JSON object, so a request that must
 *   carry them never goes out without them.
 */
function addExtraBody({body, extraBodyJson}: Readonly<{body: Buffer; extraBodyJson: string}>) {
    const extraBody = parseExtraBody(extraBodyJson);
    if (!getObjectTypedKeys(extraBody).length || !body.length) {
        return body;
    }
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (!checkValidShape(parsed, jsonObjectShape)) {
        throw new TypeError(
            'The request body is not a JSON object, so extra fields cannot be added.',
        );
    }
    return Buffer.from(
        JSON.stringify({
            ...parsed,
            ...extraBody,
        }),
    );
}

/** How many times the relay sends a request again after the provider answers it with a 429. */
const maxRateLimitRetries = 6;

/**
 * `fetch`, sending the request again after a 429, with a wait that doubles each time. Serverless
 * hosts answer 429 while they're busy, and Codex never retries a 429 from a custom provider. The
 * return type is annotated because the function is recursive.
 */
async function fetchRetryingRateLimits({
    url,
    init,
    retryCount,
}: Readonly<{
    url: string;
    init: Readonly<RequestInit>;
    retryCount: number;
}>): Promise<Response> {
    const response = await fetch(url, init);
    if (response.status !== HttpStatus.TooManyRequests) {
        return response;
    }
    const reason = await response.text();
    log.warning(`${url} answered 429 (attempt ${retryCount + 1}): ${reason}`);
    if (retryCount >= maxRateLimitRetries) {
        return new Response(reason, response);
    }
    await wait({
        seconds: 2 ** retryCount,
    });
    return await fetchRetryingRateLimits({
        url,
        init,
        retryCount: retryCount + 1,
    });
}

async function listenOnLocalhost({httpServer, port}: Readonly<{httpServer: Server; port: number}>) {
    await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', () => {
            httpServer.off('error', reject);
            resolve();
        });
    });
}

/**
 * Serves on localhost a relay Codex uses as a custom provider's base URL. It passes each request on
 * to the provider's `baseUrl`, with the provider's extra body fields added, since Codex can't add
 * fields to a request body itself. The caller's `Authorization` header goes along, so only a caller
 * holding the provider's API key can use it.
 */
export async function startCustomProviderRelay({
    findCustomProvider,
    portFilePath,
}: Readonly<{
    findCustomProvider: (id: string) => Promise<Readonly<CustomProvider> | undefined>;
    /**
     * Keeps the relay's port, which it takes again on its next start while that port is free. A
     * Codex process that outlives a restart keeps the base URL it started with.
     */
    portFilePath: string;
}>) {
    const httpServer = createServer(async (request, response) => {
        const abortController = new AbortController();
        response.on('close', () => abortController.abort());
        try {
            const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
            const [
                ,
                customProviderId,
                ...pathParts
            ] = requestUrl.pathname.split('/');
            const customProvider = customProviderId
                ? await findCustomProvider(decodeURIComponent(customProviderId))
                : undefined;
            if (!customProvider) {
                response.writeHead(404).end('No custom provider has that id.');
                return;
            }
            const body = await buffer(request);
            const upstream = await fetchRetryingRateLimits({
                url: `${customProvider.baseUrl}/${pathParts.join('/')}${requestUrl.search}`,
                init: {
                    method: request.method || 'GET',
                    headers: toForwardedHeaders(request.headers),
                    body: body.length
                        ? new Uint8Array(
                              addExtraBody({
                                  body,
                                  extraBodyJson: customProvider.extraBodyJson,
                              }),
                          )
                        : null,
                    signal: abortController.signal,
                },
                retryCount: 0,
            });
            response.writeHead(
                upstream.status,
                typedObjectFromEntries(toForwardedHeaders(upstream.headers)),
            );
            if (upstream.body) {
                await pipeline(Readable.from(upstream.body), response);
            } else {
                response.end();
            }
        } catch (error) {
            if (abortController.signal.aborted) {
                return;
            }
            log.warning(`A custom provider request failed: ${extractFetchErrorMessage(error)}`);
            if (response.headersSent) {
                response.destroy();
            } else {
                response.writeHead(502).end(extractFetchErrorMessage(error));
            }
        }
    });

    const savedPort = Number(await readFile(portFilePath, 'utf8').catch(() => '')) || 0;
    try {
        await listenOnLocalhost({
            httpServer,
            port: savedPort,
        });
    } catch (error) {
        if (!savedPort) {
            throw error;
        }
        await listenOnLocalhost({
            httpServer,
            port: 0,
        });
    }
    const address = httpServer.address();
    if (!address || check.isString(address)) {
        throw new Error('The custom provider relay did not get a port.');
    }
    if (address.port !== savedPort) {
        await writeFileAtomically({
            path: portFilePath,
            contents: String(address.port),
        });
    }

    return {
        /** The base URL Codex uses for the custom provider. */
        buildBaseUrl(customProviderId: string) {
            return `http://127.0.0.1:${address.port}/${encodeURIComponent(customProviderId)}`;
        },
        async stop() {
            httpServer.closeAllConnections();
            await new Promise<void>((resolve) => {
                httpServer.close(() => resolve());
            });
        },
    };
}
