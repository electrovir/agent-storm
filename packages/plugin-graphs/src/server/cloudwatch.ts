import {createKeyedSingleFlight} from '@agent-storm/common';
import {
    extractErrorMessage,
    getObjectTypedEntries,
    getOrSet,
    getOrSetFromMap,
    PromiseTimeoutError,
    wrapPromiseInTimeout,
} from '@augment-vir/common';
import {
    CloudWatchClient,
    GetMetricDataCommand,
    type GetMetricDataCommandInput,
    type MetricDataQuery,
    ScanBy,
} from '@aws-sdk/client-cloudwatch';
import {convertDuration, createUtcFullDate, toJsDate} from 'date-vir';
import {
    type CloudWatchQuery,
    CloudWatchQueryKind,
    MetricValueFormat,
    type PanelData,
} from '../graphs-api.js';
import {selectPeriodSeconds} from '../util/graphs-time.js';
import {type StoredSource} from './graphs-storage.js';
import {followPageCursors} from './read-pages.js';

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

/** The credential lookup passed its deadline before CloudWatch received a request. */
export class AwsCredentialTimeoutError extends Error {
    public override readonly name = 'AwsCredentialTimeoutError';

    constructor(profile: string) {
        super(`Reading AWS profile '${profile}' credentials timed out.`);
    }
}

/** Thrown when an AWS profile's credentials are missing or expired, so its user must sign in again. */
export class AwsSignInError extends Error {
    public override readonly name = 'AwsSignInError';
    public readonly isExpiredSsoSession: boolean;

    constructor(
        public readonly profile: string,
        reason: string,
    ) {
        super(
            `AWS profile '${profile}' needs you to sign in again. Run \`aws sso login --profile ${profile}\`, then refresh. (${reason})`,
        );
        /**
         * `@aws-sdk/token-providers`' message for an expired session. Its error class also covers
         * other token problems.
         */
        this.isExpiredSsoSession = reason.includes('Token is expired. To refresh this SSO session');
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
        return new AwsCredentialTimeoutError(profile);
    } else if (networkFailureCodes.some((code) => message.includes(code))) {
        return new Error(`Couldn't reach AWS to read profile '${profile}' credentials: ${message}`);
    } else {
        return new AwsSignInError(profile, message);
    }
}

function createCloudWatchReadClient(access: Readonly<CloudWatchAccess>) {
    return {
        client: new CloudWatchClient(access),
        activeReads: 0,
    };
}

/** The SDK memoizes credential lookups within each client. */
const pendingPanelClients = new Map<string, ReturnType<typeof createCloudWatchReadClient>>();

/** Runs a read under one deadline for its requests after resolving the profile's credentials. */
async function withCloudWatchClient<Result>(
    {
        access,
        sharePendingClient,
    }: Readonly<{
        access: Readonly<CloudWatchAccess>;
        sharePendingClient?: boolean | undefined;
    }>,
    callback: (
        params: Readonly<{
            client: CloudWatchClient;
            signal: AbortSignal;
        }>,
    ) => Promise<Result>,
) {
    const key = sharePendingClient
        ? JSON.stringify([
              access.profile,
              access.region,
          ])
        : undefined;
    const readClient = key
        ? getOrSetFromMap(pendingPanelClients, key, () => createCloudWatchReadClient(access))
        : createCloudWatchReadClient(access);
    readClient.activeReads++;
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
                readClient.client.config.credentials(),
            );
        } catch (error) {
            throw toCredentialLookupError({
                error,
                profile: access.profile,
            });
        } finally {
            if (key && pendingPanelClients.get(key) === readClient) {
                pendingPanelClients.delete(key);
            }
        }
        return await callback({
            client: readClient.client,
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
        readClient.activeReads--;
        if (!readClient.activeReads) {
            readClient.client.destroy();
        }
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

type SeriesPoints = PanelData['series'][number]['points'];
type MetricLabelPoints = ReadonlyArray<
    readonly [
        label: string,
        points: SeriesPoints,
    ]
>;

const metricReads = createKeyedSingleFlight<string, ReadonlyMap<string, MetricLabelPoints>>();

function readPointsByMetricLabel({
    access,
    request,
}: Readonly<{
    access: Readonly<CloudWatchAccess>;
    request: Readonly<GetMetricDataCommandInput>;
}>) {
    const key = JSON.stringify([
        access.profile,
        access.region,
        request,
    ]);
    return metricReads.run(key, () => {
        return withCloudWatchClient(
            {
                access,
                sharePendingClient: true,
            },
            async ({client, signal}) => {
                const visibleQueryIds = new Set<string>();
                request.MetricDataQueries?.forEach(({Id: id, ReturnData: returnData}) => {
                    if (id != undefined && returnData !== false) {
                        visibleQueryIds.add(id);
                    }
                });
                /** A long result arrives split across pages. */
                const pointsByQuery = new Map<string, Record<string, SeriesPoints>>();
                await followPageCursors({
                    async readNextCursor(nextToken) {
                        const page = await client.send(
                            new GetMetricDataCommand({
                                ...request,
                                NextToken: nextToken,
                            }),
                            {
                                abortSignal: signal,
                            },
                        );
                        page.MetricDataResults?.forEach(
                            ({Id: id, Label: label, Timestamps: timestamps, Values: values}) => {
                                if (id == undefined || !visibleQueryIds.has(id)) {
                                    return;
                                }
                                const pointsByLabel = getOrSetFromMap(pointsByQuery, id, () => {
                                    return {};
                                });
                                const points = getOrSet(pointsByLabel, label || id, () => []);
                                if (!timestamps || !values?.length) {
                                    return;
                                }
                                timestamps.forEach((timestamp, index) => {
                                    const value = values[index];
                                    if (value != undefined) {
                                        points.push({
                                            at: timestamp.getTime(),
                                            value,
                                        });
                                    }
                                });
                            },
                        );
                        return page.NextToken;
                    },
                });
                const labeledPointsByQuery = new Map<string, MetricLabelPoints>();
                pointsByQuery.forEach((pointsByLabel, id) => {
                    labeledPointsByQuery.set(id, getObjectTypedEntries(pointsByLabel));
                });
                return labeledPointsByQuery;
            },
        );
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
    const pointsByQuery = await readPointsByMetricLabel({
        access,
        request: {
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
        },
    });

    return {
        series: queries
            .filter((query) => query.isVisible)
            .flatMap((query) => {
                const labelPoints = pointsByQuery.get(query.id);
                if (!labelPoints) {
                    return [];
                }
                return labelPoints.map(
                    ([
                        label,
                        points,
                    ]) => {
                        return {
                            label,
                            /** A `SEARCH` finding several metrics colors each apart. */
                            color: labelPoints.length === 1 ? query.color : undefined,
                            axis: query.axis,
                            points,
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
    await withCloudWatchClient(
        {
            access,
        },
        async ({client, signal}) => {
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
        },
    );
}
