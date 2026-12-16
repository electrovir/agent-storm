import {
    extractErrorMessage,
    getObjectTypedEntries,
    groupArrayBy,
    PromiseTimeoutError,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {
    CloudWatchClient,
    GetMetricDataCommand,
    type MetricDataQuery,
    type MetricDataResult,
    ScanBy,
} from '@aws-sdk/client-cloudwatch';
import {convertDuration, createUtcFullDate, toJsDate} from 'date-vir';
import {type CloudWatchQuery, CloudWatchQueryKind, MetricValueFormat} from '../metrics-api.js';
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
    if (!source.awsProfile || !accessRegion) {
        throw new Error(`Source '${source.label}' has no AWS profile and region.`);
    }
    return {
        region: accessRegion,
        profile: source.awsProfile,
    };
}

export type CloudWatchAccess = ReturnType<typeof toCloudWatchAccess>;

/** Thrown when an AWS profile's credentials are missing or expired, so its user must sign in again. */
export class AwsSignInError extends Error {
    public override readonly name = 'AwsSignInError';

    constructor(
        public readonly profile: string,
        reason: string,
    ) {
        super(
            `AWS profile '${profile}' needs you to sign in again. Run \`aws sso login --profile ${profile}\`, then refresh. (${reason})`,
        );
    }
}

/** What AWS calls a rejected request whose credentials were read but no longer work. */
const expiredCredentialErrorNames = [
    'ExpiredToken',
    'ExpiredTokenException',
    'InvalidClientTokenId',
    'UnrecognizedClientException',
];

/** Turns an expired-credential error from AWS into an {@link AwsSignInError}; passes others through. */
export function toAwsSignInError({error, profile}: Readonly<{error: unknown; profile: string}>) {
    return error instanceof Error && expiredCredentialErrorNames.includes(error.name)
        ? new AwsSignInError(profile, error.message)
        : error;
}

/**
 * Node's codes for a request that never reached its host. AWS's credential providers rebuild their
 * errors from the original's message and drop its code, so these are matched in the message.
 */
const networkFailureCodes = [
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENETUNREACH',
    'EHOSTUNREACH',
];

/**
 * Turns a failed credential lookup into an {@link AwsSignInError}, except when AWS couldn't be
 * reached, which signing in again wouldn't fix.
 */
export function toCredentialLookupError({
    error,
    profile,
}: Readonly<{error: unknown; profile: string}>) {
    const message = extractErrorMessage(error);
    if (error instanceof PromiseTimeoutError) {
        return new Error(`Reading AWS profile '${profile}' credentials timed out.`);
    } else if (networkFailureCodes.some((code) => message.includes(code))) {
        return new Error(`Couldn't reach AWS to read profile '${profile}' credentials: ${message}`);
    } else {
        return new AwsSignInError(profile, message);
    }
}

/**
 * Runs `callback` with a client that is destroyed after, under one deadline for all its calls.
 * Throws an {@link AwsSignInError} when the profile's credentials need a new sign-in.
 */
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
        try {
            /**
             * The abort signal below doesn't reach the credential lookup before the request, so a
             * lookup that never settles would hang the call without this.
             */
            await wrapPromiseInTimeout(
                {
                    seconds: 15,
                },
                client.config.credentials(),
            );
        } catch (error) {
            throw toCredentialLookupError({
                error,
                profile: access.profile,
            });
        }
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
    } catch (error) {
        throw toAwsSignInError({
            error,
            profile: access.profile,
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
        const request = {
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
            ScanBy: ScanBy.TIMESTAMP_ASCENDING,
        };
        return await readPages({
            async readPage(nextToken) {
                return await client.send(
                    new GetMetricDataCommand({
                        ...request,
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
    const resultsById = Map.groupBy(
        pages.flatMap((page) => page.MetricDataResults || []),
        (result) => result.Id,
    );

    return {
        series: queries
            .filter((query) => query.isVisible)
            .flatMap((query) => {
                const labelGroups = getObjectTypedEntries(
                    groupArrayBy(
                        resultsById.get(query.id) || [],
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
