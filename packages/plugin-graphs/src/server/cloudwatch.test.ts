import {assert} from '@augment-vir/assert';
import {PromiseTimeoutError} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {CloudWatchClient, type GetMetricDataCommand} from '@aws-sdk/client-cloudwatch';
import {createUtcFullDate, toJsDate} from 'date-vir';
import {mock} from 'node:test';
import {ChartAxis, CloudWatchQueryKind, type CloudWatchQuery} from '../graphs-api.js';
import {
    AwsCredentialTimeoutError,
    AwsSignInError,
    readCloudWatchPanelData,
    toAwsSignInError,
    toCredentialLookupError,
} from './cloudwatch.js';

describe(toAwsSignInError.name, () => {
    it('turns an expired-credential error into an AwsSignInError', () => {
        const expired = new Error('The security token is expired.');
        expired.name = 'ExpiredTokenException';

        const result = toAwsSignInError({
            error: expired,
            profile: 'fake-profile',
        });

        assert.instanceOf(result, AwsSignInError);
        assert.strictEquals((result as AwsSignInError).profile, 'fake-profile');
    });

    it('passes other errors through', () => {
        const other = new Error('Throttled.');

        assert.strictEquals(
            toAwsSignInError({
                error: other,
                profile: 'fake-profile',
            }),
            other,
        );
    });
});

describe(toCredentialLookupError.name, () => {
    it('identifies an expired SSO session in a credential lookup error', () => {
        const result = toCredentialLookupError({
            error: new Error('Token is expired. To refresh this SSO session run aws sso login.'),
            profile: 'fake-profile',
        });

        assert.instanceOf(result, AwsSignInError);
        assert.isTrue(result.isExpiredSsoSession);
    });

    it('reports an unreachable AWS as a plain error', () => {
        const result = toCredentialLookupError({
            error: new Error('Error: getaddrinfo ENOTFOUND portal.sso.us-east-1.amazonaws.com'),
            profile: 'fake-profile',
        });

        assert.isFalse(result instanceof AwsSignInError);
    });

    it('identifies a timed out lookup without marking the profile signed out', () => {
        const result = toCredentialLookupError({
            error: new PromiseTimeoutError({
                seconds: 15,
            }),
            profile: 'fake-profile',
        });

        assert.instanceOf(result, AwsCredentialTimeoutError);
        assert.isFalse(result instanceof AwsSignInError);
    });
});

describe(readCloudWatchPanelData.name, () => {
    it('shares overlapping metric pages and applies each panel’s display settings', async () => {
        const startAt = Date.parse('2026-12-25T00:00:00Z');
        const endAt = Date.parse('2026-12-25T01:00:00Z');
        const query = {
            id: 'metric',
            kind: CloudWatchQueryKind.Expression,
            expression: 'TIME_SERIES(1)',
            isVisible: true,
            axis: ChartAxis.Left,
            color: 'blue',
        } satisfies CloudWatchQuery;
        const panel = {
            access: {
                profile: 'fixture-profile',
                region: 'us-east-1',
                credentials: {
                    accessKeyId: 'fixture-key',
                    secretAccessKey: 'fixture-secret',
                },
            },
            startAt,
            endAt,
            isPeriodWholeRange: false,
            queries: [
                query,
            ],
        };
        const firstTimestamp = toJsDate(createUtcFullDate(startAt));
        const readFirstTimestamp = mock.method(firstTimestamp, 'getTime');
        const conversionsAtContinuation: number[] = [];
        const send = mock.method(
            CloudWatchClient.prototype,
            'send',
            ({input}: GetMetricDataCommand) => {
                if (input.NextToken) {
                    conversionsAtContinuation.push(readFirstTimestamp.mock.callCount());
                }
                return Promise.resolve({
                    NextToken: input.NextToken ? undefined : 'next-page',
                    MetricDataResults: [
                        {
                            Id: query.id,
                            Timestamps: input.NextToken
                                ? [
                                      toJsDate(createUtcFullDate(endAt)),
                                  ]
                                : [
                                      firstTimestamp,
                                      toJsDate(createUtcFullDate((startAt + endAt) / 2)),
                                  ],
                            Values: [
                                input.NextToken ? 1 : 0,
                            ],
                        },
                    ],
                });
            },
        );
        try {
            const rightQuery = {
                ...query,
                color: 'green',
                axis: ChartAxis.Right,
            };
            const data = await Promise.all([
                readCloudWatchPanelData(panel),
                readCloudWatchPanelData({
                    ...panel,
                    queries: [
                        rightQuery,
                    ],
                }),
            ]);
            assert.strictEquals(send.mock.callCount(), 2);
            assert.strictEquals(readFirstTimestamp.mock.callCount(), 1);
            assert.deepEquals(
                data.map(({series}) => series),
                [
                    query,
                    rightQuery,
                ].map(({axis, color}) => {
                    return [
                        {
                            label: query.id,
                            axis,
                            color,
                            points: [
                                {
                                    at: startAt,
                                    value: 0,
                                },
                                {
                                    at: endAt,
                                    value: 1,
                                },
                            ],
                        },
                    ];
                }),
            );
            await readCloudWatchPanelData(panel);
            assert.strictEquals(send.mock.callCount(), 4);
            assert.strictEquals(readFirstTimestamp.mock.callCount(), 2);
            assert.deepEquals(
                conversionsAtContinuation,
                [
                    1,
                    2,
                ],
            );
        } finally {
            readFirstTimestamp.mock.restore();
            send.mock.restore();
        }
    });
});
