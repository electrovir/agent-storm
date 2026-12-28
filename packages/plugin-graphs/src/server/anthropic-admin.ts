import {createUtcIsoString} from 'date-vir';
import {defineShape, nullableShape} from 'object-shape-tester';
import {buildUrl} from 'url-vir';
import {fetchVendorJson} from './fetch-vendor-json.js';
import {type KeyUsageProvider} from './key-usage-provider.js';
import {findNextPageCursor, readPages} from './read-pages.js';

const anthropicApiUrl = 'https://api.anthropic.com';

enum AnthropicReport {
    Usage = 'usage',
    Cost = 'cost',
}

const analyticsRowBase = {
    starting_at: '',
    ending_at: '',
    group: {
        /** Null for usage without an API key, such as from the Claude Console. */
        api_key_id: nullableShape(''),
    },
};

const analyticsPageBase = {
    has_more: false,
    next_page: nullableShape(''),
    /** Identical on every page of one query. */
    data_refreshed_at: nullableShape(''),
};

const anthropicUsagePageShape = defineShape({
    ...analyticsPageBase,
    data: [
        {
            ...analyticsRowBase,
            usage: {
                uncached_input_tokens: nullableShape(0),
                cache_creation: nullableShape({
                    ephemeral_1h_input_tokens: nullableShape(0),
                    ephemeral_5m_input_tokens: nullableShape(0),
                }),
                cache_read_input_tokens: nullableShape(0),
                output_tokens: nullableShape(0),
                requests: nullableShape(0),
            },
        },
    ],
});

export type AnthropicUsageRow = (typeof anthropicUsagePageShape.runtimeType)['data'][number];

const anthropicCostPageShape = defineShape({
    ...analyticsPageBase,
    data: [
        {
            ...analyticsRowBase,
            cost: {
                /** USD cents as a decimal string, such as `"41280.000000"` for $412.80. */
                amount: '',
            },
        },
    ],
});

export type AnthropicCostRow = (typeof anthropicCostPageShape.runtimeType)['data'][number];

const anthropicApiKeysPageShape = defineShape({
    data: [
        {
            id: '',
            name: '',
            partial_key_hint: nullableShape(''),
            status: '',
        },
    ],
    has_more: false,
    last_id: nullableShape(''),
});

export type AnthropicApiKey = (typeof anthropicApiKeysPageShape.runtimeType)['data'][number];

export function mapAnthropicUsage(rows: ReadonlyArray<Readonly<AnthropicUsageRow>>) {
    return rows.flatMap((row) => {
        return row.group.api_key_id
            ? [
                  {
                      apiKeyId: row.group.api_key_id,
                      startAt: Date.parse(row.starting_at),
                      endAt: Date.parse(row.ending_at),
                      inputTokens: row.usage.uncached_input_tokens ?? 0,
                      outputTokens: row.usage.output_tokens ?? 0,
                      cacheReadTokens: row.usage.cache_read_input_tokens ?? 0,
                      cacheWriteTokens:
                          (row.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) +
                          (row.usage.cache_creation?.ephemeral_5m_input_tokens ?? 0),
                      requests: row.usage.requests ?? 0,
                  },
              ]
            : [];
    });
}

export function mapAnthropicCosts(rows: ReadonlyArray<Readonly<AnthropicCostRow>>) {
    return rows.flatMap((row) => {
        return row.group.api_key_id
            ? [
                  {
                      apiKeyId: row.group.api_key_id,
                      startAt: Date.parse(row.starting_at),
                      endAt: Date.parse(row.ending_at),
                      costUsd: Number(row.cost.amount) / 100,
                  },
              ]
            : [];
    });
}

export function mapAnthropicApiKey(apiKey: Readonly<AnthropicApiKey>) {
    return {
        apiKeyId: apiKey.id,
        name: apiKey.name,
        hint: apiKey.partial_key_hint || null,
        isActive: apiKey.status === 'active',
    };
}

function buildAnthropicHeaders(secret: string) {
    return {
        'x-api-key': secret,
        'anthropic-version': '2026-10-21',
    };
}

/** Whole seconds, the format the API's docs use. */
function toAnthropicTimestamp(at: number) {
    return createUtcIsoString(Math.floor(at / 1000) * 1000).replace('.000Z', 'Z');
}

function buildAnalyticsRequest({
    report,
    secret,
    startAt,
    endAt,
    page,
}: Readonly<{
    report: AnthropicReport;
    secret: string;
    startAt: number;
    endAt: number;
    page: string | undefined;
}>) {
    return {
        url: buildUrl(anthropicApiUrl, {
            paths: [
                'v1',
                'organizations',
                'analytics',
                report,
            ],
            search: {
                'group_by[]': 'api_key_id',
                starting_at: toAnthropicTimestamp(startAt),
                ending_at: toAnthropicTimestamp(endAt),
                time_bucket_width: '1h',
                order_by: 'time',
                order: 'asc',
                limit: 1000,
                page,
            },
        }).href,
        headers: {
            ...buildAnthropicHeaders(secret),
            'anthropic-beta': 'analytics-usage-cost-2026-08-24',
        },
    };
}

/** Per-key usage from the Claude Console's Usage and Cost Analytics API. */
export const anthropicAdminProvider: KeyUsageProvider = {
    earliestStartAt: Date.UTC(2026, 0, 1),
    maxWindow: {
        days: 31,
    },
    async readApiKeys({secret, signal}) {
        const pages = await readPages({
            async readPage(afterId) {
                return await fetchVendorJson({
                    url: buildUrl(anthropicApiUrl, {
                        paths: [
                            'v1',
                            'organizations',
                            'api_keys',
                        ],
                        search: {
                            limit: 1000,
                            after_id: afterId,
                        },
                    }).href,
                    headers: buildAnthropicHeaders(secret),
                    shape: anthropicApiKeysPageShape,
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
        return pages.flatMap((page) => page.data).map(mapAnthropicApiKey);
    },
    async readUsage({secret, startAt, endAt, signal}) {
        const [
            usagePages,
            costPages,
        ] = await Promise.all([
            readPages({
                async readPage(page) {
                    return await fetchVendorJson({
                        ...buildAnalyticsRequest({
                            report: AnthropicReport.Usage,
                            secret,
                            startAt,
                            endAt,
                            page,
                        }),
                        shape: anthropicUsagePageShape,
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
                        ...buildAnalyticsRequest({
                            report: AnthropicReport.Cost,
                            secret,
                            startAt,
                            endAt,
                            page,
                        }),
                        shape: anthropicCostPageShape,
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
        const dataRefreshedAt = usagePages[0]?.data_refreshed_at;
        return {
            usage: mapAnthropicUsage(usagePages.flatMap((page) => page.data)),
            costs: mapAnthropicCosts(costPages.flatMap((page) => page.data)),
            dataRefreshedAt: dataRefreshedAt ? Date.parse(dataRefreshedAt) : undefined,
        };
    },
};
