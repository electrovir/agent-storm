import {assert} from '@augment-vir/assert';
import {awaitedBlockingMap} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buffer} from 'node:stream/consumers';
import {type CustomProvider} from '../build-api.js';
import {startCustomProviderRelay} from './custom-provider-relay.js';

/**
 * Starts a local server standing in for a custom provider, recording each request it gets. It
 * answers the first `rateLimitedCount` requests with a 429, with `retryAfter` as its header.
 */
async function startUpstream({
    rateLimitedCount,
    retryAfter,
}: Readonly<{rateLimitedCount: number; retryAfter?: string | undefined}>) {
    const requests: {url: string; authorization: string | undefined; body: unknown}[] = [];
    const httpServer = createServer(async (request, response) => {
        requests.push({
            url: request.url || '',
            authorization: request.headers.authorization,
            body: JSON.parse((await buffer(request)).toString('utf8')),
        });
        if (requests.length <= rateLimitedCount) {
            response
                .writeHead(
                    429,
                    retryAfter
                        ? {
                              'retry-after': retryAfter,
                          }
                        : undefined,
                )
                .end('busy');
            return;
        }
        response
            .writeHead(201, {
                'content-type': 'application/json',
            })
            .end('{"id":"response-1"}');
    });
    await new Promise<void>((resolve) => {
        httpServer.listen(0, '127.0.0.1', resolve);
    });
    const address = httpServer.address();
    assert.isDefined(address);
    assert.isNotString(address);
    return {
        requests,
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        async close() {
            await new Promise<void>((resolve) => {
                httpServer.close(() => resolve());
            });
        },
    };
}

/** Runs `callback` with a relay to `customProviders` that keeps its port in a new temp directory. */
async function withRelay({
    customProviders,
    callback,
}: Readonly<{
    customProviders: ReadonlyArray<CustomProvider>;
    callback: (
        params: Readonly<{
            relay: Awaited<ReturnType<typeof startCustomProviderRelay>>;
            startRelay: () => ReturnType<typeof startCustomProviderRelay>;
        }>,
    ) => Promise<void>;
}>) {
    const dir = await mkdtemp(join(tmpdir(), 'custom-provider-relay-test-'));
    function startRelay() {
        return startCustomProviderRelay({
            findCustomProvider(id) {
                return Promise.resolve(customProviders.find((candidate) => candidate.id === id));
            },
            portFilePath: join(dir, 'relay-port'),
        });
    }
    const relay = await startRelay();
    try {
        await callback({
            relay,
            startRelay,
        });
    } finally {
        await relay.stop();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

const baseProvider: CustomProvider = {
    id: 'together',
    name: 'Together',
    baseUrl: '',
    modelIds: [
        'gpt-oss-120b',
    ],
    extraBodyJson: '',
};

describe(startCustomProviderRelay.name, () => {
    it('passes a request on with its key, its query, and the extra body fields winning', async () => {
        const upstream = await startUpstream({
            rateLimitedCount: 0,
        });
        try {
            await withRelay({
                customProviders: [
                    {
                        ...baseProvider,
                        baseUrl: upstream.baseUrl,
                        extraBodyJson: '{"temperature": 0.5, "reasoning": {"enabled": true}}',
                    },
                ],
                async callback({relay}) {
                    const response = await fetch(
                        `${relay.buildBaseUrl(baseProvider.id)}/responses?stream=true`,
                        {
                            method: 'POST',
                            headers: {
                                authorization: 'Bearer test-key',
                                'content-type': 'application/json',
                            },
                            body: JSON.stringify({
                                model: 'gpt-oss-120b',
                                temperature: 1,
                            }),
                        },
                    );

                    assert.deepEquals(
                        {
                            status: response.status,
                            body: await response.text(),
                            requests: upstream.requests,
                        },
                        {
                            status: 201,
                            body: '{"id":"response-1"}',
                            requests: [
                                {
                                    url: '/v1/responses?stream=true',
                                    authorization: 'Bearer test-key',
                                    body: {
                                        model: 'gpt-oss-120b',
                                        temperature: 0.5,
                                        reasoning: {
                                            enabled: true,
                                        },
                                    },
                                },
                            ],
                        },
                    );
                },
            });
        } finally {
            await upstream.close();
        }
    });

    it('answers 404 for an unknown provider and 502 with the reason when the provider is down', async () => {
        const upstream = await startUpstream({
            rateLimitedCount: 0,
        });
        await upstream.close();
        await withRelay({
            customProviders: [
                {
                    ...baseProvider,
                    baseUrl: upstream.baseUrl,
                },
            ],
            async callback({relay}) {
                const responses = await Promise.all(
                    [
                        'missing',
                        baseProvider.id,
                    ].map(async (customProviderId) => {
                        const response = await fetch(
                            `${relay.buildBaseUrl(customProviderId)}/models`,
                        );
                        return {
                            status: response.status,
                            body: await response.text(),
                        };
                    }),
                );

                assert.deepEquals(responses, [
                    {
                        status: 404,
                        body: 'No custom provider has that id.',
                    },
                    {
                        status: 502,
                        body: `connect ECONNREFUSED 127.0.0.1:${upstream.port}`,
                    },
                ]);
            },
        });
    });

    it('sends a request again after a 429', async () => {
        const upstream = await startUpstream({
            rateLimitedCount: 1,
        });
        try {
            await withRelay({
                customProviders: [
                    {
                        ...baseProvider,
                        baseUrl: upstream.baseUrl,
                    },
                ],
                async callback({relay}) {
                    const response = await fetch(
                        `${relay.buildBaseUrl(baseProvider.id)}/responses`,
                        {
                            method: 'POST',
                            body: '{"model": "gpt-oss-120b"}',
                        },
                    );

                    assert.deepEquals(
                        {
                            status: response.status,
                            body: await response.text(),
                            requestCount: upstream.requests.length,
                        },
                        {
                            status: 201,
                            body: '{"id":"response-1"}',
                            requestCount: 2,
                        },
                    );
                },
            });
        } finally {
            await upstream.close();
        }
    });

    it('passes a long rate limit on and holds only the key it applies to', async () => {
        const upstream = await startUpstream({
            rateLimitedCount: 1,
            retryAfter: '3600',
        });
        try {
            await withRelay({
                customProviders: [
                    {
                        ...baseProvider,
                        baseUrl: upstream.baseUrl,
                    },
                ],
                async callback({relay}) {
                    const responses = await awaitedBlockingMap(
                        [
                            'first-key',
                            'first-key',
                            'second-key',
                        ],
                        async (key) => {
                            const response = await fetch(
                                `${relay.buildBaseUrl(baseProvider.id)}/responses`,
                                {
                                    method: 'POST',
                                    headers: {
                                        authorization: `Bearer ${key}`,
                                    },
                                    body: '{"model": "gpt-oss-120b"}',
                                },
                            );
                            return {
                                status: response.status,
                                isRetryLater:
                                    Number(response.headers.get('retry-after')) >
                                    convertDuration(
                                        {
                                            minutes: 30,
                                        },
                                        {
                                            seconds: true,
                                        },
                                    ).seconds,
                            };
                        },
                    );

                    assert.deepEquals(
                        {
                            responses,
                            requestKeys: upstream.requests.map(({authorization}) => authorization),
                        },
                        {
                            responses: [
                                {
                                    status: 429,
                                    isRetryLater: true,
                                },
                                {
                                    status: 429,
                                    isRetryLater: true,
                                },
                                {
                                    status: 201,
                                    isRetryLater: false,
                                },
                            ],
                            requestKeys: [
                                'Bearer first-key',
                                'Bearer second-key',
                            ],
                        },
                    );
                },
            });
        } finally {
            await upstream.close();
        }
    });

    it('takes its saved port again on its next start', async () => {
        await withRelay({
            customProviders: [],
            async callback({relay, startRelay}) {
                const baseUrl = relay.buildBaseUrl(baseProvider.id);
                await relay.stop();
                const restarted = await startRelay();
                try {
                    assert.strictEquals(restarted.buildBaseUrl(baseProvider.id), baseUrl);
                } finally {
                    await restarted.stop();
                }
            },
        });
    });
});
