import {getObjectTypedEntries, groupArrayBy} from '@augment-vir/common';
import {
    CloudWatchClient,
    GetMetricDataCommand,
    type MetricDataQuery,
    type MetricDataResult,
} from '@aws-sdk/client-cloudwatch';
import {convertDuration, createUtcFullDate, toJsDate} from 'date-vir';
import {
    type CloudWatchQuery,
    CloudWatchQueryKind,
    metricsSourceKinds,
    MetricValueFormat,
} from '../metrics-api.js';
import {selectPeriodSeconds} from '../util/metrics-time.js';
import {type StoredSource} from './metrics-storage.js';
import {readPages} from './read-pages.js';

/** The client config for reading `source`'s metrics in `region`, or in the source's region. */
export function toCloudWatchAccess({
    source,
    region,
}: Readonly<{
    source: Readonly<StoredSource>;
    region: string | null | undefined;
}>) {
    const accessRegion = region || source.region;
    if (
        !metricsSourceKinds[source.kind].usesAwsCredentials ||
        !source.accessKeyId ||
        !accessRegion
    ) {
        throw new Error(`Source '${source.label}' has no AWS access key and region.`);
    }
    return {
        region: accessRegion,
        credentials: {
            accessKeyId: source.accessKeyId,
            secretAccessKey: source.secret,
        },
    };
}

export type CloudWatchAccess = ReturnType<typeof toCloudWatchAccess>;

/** Runs `callback` with a client that is destroyed after, under one deadline for all its calls. */
async function withCloudWatchClient<Result>(
    access: Readonly<CloudWatchAccess>,
    callback: (
        params: Readonly<{
            client: CloudWatchClient;
            signal: AbortSignal;
        }>,
    ) => Promise<Result>,
) {
    const client = new CloudWatchClient(access);
    try {
        return await callback({
            client,
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
    } finally {
        client.destroy();
    }
}

type QueryBuilder<Query extends CloudWatchQuery> = (
    params: Readonly<{
        query: Readonly<Query>;
        periodSeconds: number;
    }>,
) => MetricDataQuery;

const queryBuilders: Readonly<{
    [Kind in CloudWatchQueryKind]: QueryBuilder<
        Extract<
            CloudWatchQuery,
            {
                kind: Kind;
            }
        >
    >;
}> = {
    [CloudWatchQueryKind.Metric]({query, periodSeconds}) {
        return {
            Id: query.id,
            Label: query.label || undefined,
            ReturnData: query.isVisible,
            MetricStat: {
                Metric: {
                    Namespace: query.metric.namespace,
                    MetricName: query.metric.metricName,
                    Dimensions: query.metric.dimensions.map((dimension) => {
                        return {
                            Name: dimension.name,
                            Value: dimension.value,
                        };
                    }),
                },
                /** CloudWatch only accepts multiples of a minute for standard-resolution metrics. */
                Period: Math.ceil(Math.max(periodSeconds, query.periodSeconds ?? 0) / 60) * 60,
                Stat: query.stat,
            },
        };
    },
    [CloudWatchQueryKind.Expression]({query, periodSeconds}) {
        return {
            Id: query.id,
            Label: query.label || undefined,
            ReturnData: query.isVisible,
            Expression: query.expression,
            Period: periodSeconds,
        };
    },
};

function toPoints(result: Readonly<MetricDataResult>) {
    return (result.Timestamps || []).flatMap((timestamp, index) => {
        const value = result.Values?.[index];
        return value == undefined
            ? []
            : [
                  {
                      at: timestamp.getTime(),
                      value,
                  },
              ];
    });
}

/**
 * One series per result of each visible query, in query order. A `SEARCH` expression has a result
 * per metric it finds.
 */
export async function readCloudWatchPanelData({
    access,
    queries,
    isPeriodWholeRange,
    startAt,
    endAt,
}: Readonly<{
    access: Readonly<CloudWatchAccess>;
    queries: ReadonlyArray<Readonly<CloudWatchQuery>>;
    isPeriodWholeRange: boolean;
    startAt: number;
    endAt: number;
}>) {
    const periodSeconds = isPeriodWholeRange
        ? Math.ceil((endAt - startAt) / 1000 / 60) * 60
        : selectPeriodSeconds({
              rangeMs: endAt - startAt,
              minPeriodSeconds: 60,
          });
    const pages = await withCloudWatchClient(access, async ({client, signal}) => {
        return await readPages({
            async readPage(nextToken) {
                return await client.send(
                    new GetMetricDataCommand({
                        MetricDataQueries: queries.map((query) => {
                            return (
                                queryBuilders[
                                    query.kind
                                ] satisfies QueryBuilder<any> as QueryBuilder<CloudWatchQuery>
                            )({
                                query,
                                periodSeconds,
                            });
                        }),
                        StartTime: toJsDate(createUtcFullDate(startAt)),
                        EndTime: toJsDate(createUtcFullDate(endAt)),
                        ScanBy: 'TimestampAscending',
                        NextToken: nextToken,
                    }),
                    {
                        abortSignal: signal,
                    },
                );
            },
            findNextCursor(page) {
                return page.NextToken;
            },
        });
    });
    /** A long result arrives split across pages. */
    const results = pages.flatMap((page) => page.MetricDataResults || []);

    return {
        series: queries
            .filter((query) => query.isVisible)
            .flatMap((query) => {
                const labelGroups = getObjectTypedEntries(
                    groupArrayBy(
                        results.filter((result) => result.Id === query.id),
                        (result) => result.Label || query.id,
                    ),
                );
                return labelGroups.map(
                    ([
                        label,
                        labelResults,
                    ]) => {
                        return {
                            label,
                            /** A `SEARCH` finding several metrics colors each apart. */
                            color: labelGroups.length === 1 ? query.color : undefined,
                            axis: query.axis,
                            points: labelResults.flatMap(toPoints),
                        };
                    },
                );
            }),
        format: MetricValueFormat.Number,
        periodSeconds,
        dataRefreshedAt: undefined,
    };
}

/** Reads one small metric, which needs the same permission panels do. */
export async function testCloudWatchConnection(access: Readonly<CloudWatchAccess>) {
    const endAt = Date.now();
    await withCloudWatchClient(access, async ({client, signal}) => {
        await client.send(
            new GetMetricDataCommand({
                MetricDataQueries: [
                    {
                        Id: 'test',
                        MetricStat: {
                            Metric: {
                                Namespace: 'AWS/EC2',
                                MetricName: 'CPUUtilization',
                            },
                            Period: 300,
                            Stat: 'Average',
                        },
                    },
                ],
                StartTime: toJsDate(
                    createUtcFullDate(
                        endAt -
                            convertDuration(
                                {
                                    minutes: 5,
                                },
                                {
                                    milliseconds: true,
                                },
                            ).milliseconds,
                    ),
                ),
                EndTime: toJsDate(createUtcFullDate(endAt)),
            }),
            {
                abortSignal: signal,
            },
        );
    });
}
