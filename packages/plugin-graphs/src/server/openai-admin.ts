import {awaitedBlockingMap} from '@augment-vir/common';
import {defineShape, nullableShape} from 'object-shape-tester';
import {buildUrl} from 'url-vir';
import {fetchVendorJson} from './fetch-vendor-json.js';
import {type KeyUsageProvider} from './key-usage-provider.js';
import {findNextPageCursor, readPages} from './read-pages.js';

const openAiApiUrl = 'https://api.openai.com';

const bucketPageBase = {
    has_more: false,
    next_page: nullableShape(''),
};

const openAiUsagePageShape = defineShape({
    ...bucketPageBase,
    data: [
        {
            /** Epoch seconds. */
            start_time: 0,
            /** Epoch seconds. */
            end_time: 0,
            results: [
                {
                    api_key_id: nullableShape(''),
                    /** Includes cached tokens. */
                    input_tokens: nullableShape(0),
                    input_cached_tokens: nullableShape(0),
                    output_tokens: nullableShape(0),
                    num_model_requests: nullableShape(0),
                },
            ],
        },
    ],
});

export type OpenAiUsageBucket = (typeof openAiUsagePageShape.runtimeType)['data'][number];

const openAiCostPageShape = defineShape({
    ...bucketPageBase,
    data: [
        {
            start_time: 0,
            end_time: 0,
            results: [
                {
                    api_key_id: nullableShape(''),
                    amount: nullableShape({
                        /** USD. */
                        value: nullableShape(0),
                    }),
                },
            ],
        },
    ],
});

export type OpenAiCostBucket = (typeof openAiCostPageShape.runtimeType)['data'][number];

const listPageBase = {
    has_more: false,
    last_id: nullableShape(''),
};

const openAiProjectsPageShape = defineShape({
    ...listPageBase,
    data: [
        {
            id: '',
        },
    ],
});

const openAiProjectKeysPageShape = defineShape({
    ...listPageBase,
    data: [
        {
            id: '',
            name: nullableShape(''),
            redacted_value: nullableShape(''),
            status: '',
        },
    ],
});

export type OpenAiProjectKey = (typeof openAiProjectKeysPageShape.runtimeType)['data'][number];

export function mapOpenAiUsage(buckets: ReadonlyArray<Readonly<OpenAiUsageBucket>>) {
    return buckets.flatMap((bucket) => {
        return bucket.results.flatMap((result) => {
            return result.api_key_id
                ? [
                      {
                          apiKeyId: result.api_key_id,
                          startAt: bucket.start_time * 1000,
                          endAt: bucket.end_time * 1000,
                          inputTokens:
                              (result.input_tokens ?? 0) - (result.input_cached_tokens ?? 0),
                          outputTokens: result.output_tokens ?? 0,
                          cacheReadTokens: result.input_cached_tokens ?? 0,
                          cacheWriteTokens: 0,
                          requests: result.num_model_requests ?? 0,
                      },
                  ]
                : [];
        });
    });
}

export function mapOpenAiCosts(buckets: ReadonlyArray<Readonly<OpenAiCostBucket>>) {
    return buckets.flatMap((bucket) => {
        return bucket.results.flatMap((result) => {
            return result.api_key_id
                ? [
                      {
                          apiKeyId: result.api_key_id,
                          startAt: bucket.start_time * 1000,
                          endAt: bucket.end_time * 1000,
                          costUsd: result.amount?.value ?? 0,
                      },
                  ]
                : [];
        });
    });
}

export function mapOpenAiProjectKey(apiKey: Readonly<OpenAiProjectKey>) {
    return {
        apiKeyId: apiKey.id,
        name: apiKey.name || '',
        hint: apiKey.redacted_value || null,
        isActive: apiKey.status === 'active',
    };
}

function buildOpenAiHeaders(secret: string) {
    return {
        authorization: `Bearer ${secret}`,
    };
}

/** Per-key completions usage and cost from the OpenAI organization's admin API. */
export const openAiAdminProvider: KeyUsageProvider = {
    earliestStartAt: 0,
    maxWindow: {
        days: 31,
    },
    /** Lists only active projects' keys. Archived projects' keys keep the names synced earlier. */
    async readApiKeys({secret, signal}) {
        const projectPages = await readPages({
            async readPage(after) {
                return await fetchVendorJson({
                    url: buildUrl(openAiApiUrl, {
                        paths: [
                            'v1',
                            'organization',
                            'projects',
                        ],
                        search: {
                            limit: 100,
                            after,
                        },
                    }).href,
                    headers: buildOpenAiHeaders(secret),
                    shape: openAiProjectsPageShape,
                    signal,
                });
            },
            findNextCursor(page) {
                return findNextPageCursor({
                    hasMore: page.has_more,
                    cursor: page.last_id,
                });
            },
        });
        const keyPages = await awaitedBlockingMap(
            projectPages.flatMap((page) => page.data),
            async (project) => {
                return await readPages({
                    async readPage(after) {
                        return await fetchVendorJson({
                            url: buildUrl(openAiApiUrl, {
                                paths: [
                                    'v1',
                                    'organization',
                                    'projects',
                                    project.id,
                                    'api_keys',
                                ],
                                search: {
                                    limit: 100,
                                    after,
                                },
                            }).href,
                            headers: buildOpenAiHeaders(secret),
                            shape: openAiProjectKeysPageShape,
                            signal,
                        });
                    },
                    findNextCursor(page) {
                        return findNextPageCursor({
                            hasMore: page.has_more,
                            cursor: page.last_id,
                        });
                    },
                });
            },
        );
        return keyPages
            .flat()
            .flatMap((page) => page.data)
            .map(mapOpenAiProjectKey);
    },
    async readUsage({secret, startAt, endAt, signal}) {
        const timeRange = {
            start_time: Math.floor(startAt / 1000),
            end_time: Math.ceil(endAt / 1000),
            group_by: 'api_key_id',
        };
        const [
            usagePages,
            costPages,
        ] = await Promise.all([
            readPages({
                async readPage(page) {
                    return await fetchVendorJson({
                        url: buildUrl(openAiApiUrl, {
                            paths: [
                                'v1',
                                'organization',
                                'usage',
                                'completions',
                            ],
                            search: {
                                ...timeRange,
                                bucket_width: '1h',
                                limit: 168,
                                page,
                            },
                        }).href,
                        headers: buildOpenAiHeaders(secret),
                        shape: openAiUsagePageShape,
                        signal,
                    });
                },
                findNextCursor(page) {
                    return findNextPageCursor({
                        hasMore: page.has_more,
                        cursor: page.next_page,
                    });
                },
            }),
            readPages({
                async readPage(page) {
                    return await fetchVendorJson({
                        url: buildUrl(openAiApiUrl, {
                            paths: [
                                'v1',
                                'organization',
                                'costs',
                            ],
                            search: {
                                ...timeRange,
                                bucket_width: '1d',
                                limit: 180,
                                page,
                            },
                        }).href,
                        headers: buildOpenAiHeaders(secret),
                        shape: openAiCostPageShape,
                        signal,
                    });
                },
                findNextCursor(page) {
                    return findNextPageCursor({
                        hasMore: page.has_more,
                        cursor: page.next_page,
                    });
                },
            }),
        ]);
        return {
            usage: mapOpenAiUsage(usagePages.flatMap((page) => page.data)),
            costs: mapOpenAiCosts(costPages.flatMap((page) => page.data)),
            dataRefreshedAt: undefined,
        };
    },
};
