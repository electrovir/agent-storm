import {assert, assertWrap} from '@augment-vir/assert';
import {omitObjectKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    AnnotationShade,
    ChartAxis,
    type CloudWatchPanel,
    type CloudWatchQuery,
    CloudWatchQueryKind,
    LegendPosition,
    MetricsPanelKind,
    type PanelDisplay,
    PanelView,
    SeriesSummary,
} from '../metrics-api.js';
import {parseCloudWatchDashboard, parseCloudWatchGraph} from './cloudwatch-dashboard.js';

const dashboardBody = {
    widgets: [
        {
            type: 'metric',
            x: 12,
            y: 0,
            width: 12,
            height: 6,
            properties: {
                view: 'timeSeries',
                stacked: true,
                region: 'eu-west-1',
                title: 'Lambda errors',
                legend: {
                    position: 'right',
                },
                yAxis: {
                    left: {
                        min: 0,
                        label: 'Count',
                    },
                },
                annotations: {
                    horizontal: [
                        {
                            value: 10,
                            label: 'Limit',
                            color: '#d62728',
                            fill: 'above',
                            yAxis: 'right',
                        },
                        [
                            {
                                value: 2,
                                label: 'Normal',
                            },
                            {
                                value: 5,
                            },
                        ],
                        {
                            value: 1,
                            visible: false,
                        },
                    ],
                    vertical: [
                        {
                            value: '2026-01-02T03:04:05.000Z',
                            label: 'Deploy',
                            fill: 'after',
                        },
                    ],
                },
                metrics: [
                    [
                        'AWS/Lambda',
                        'Errors',
                        'FunctionName',
                        'worker',
                        {
                            color: '#1f77b4',
                            yAxis: 'right',
                        },
                    ],
                    [
                        '.',
                        '.',
                        '.',
                        'api',
                        {
                            region: 'us-east-1',
                        },
                    ],
                ],
            },
        },
        {
            type: 'text',
            x: 0,
            y: 6,
            width: 24,
            height: 2,
            properties: {
                markdown: '# Notes',
                background: 'transparent',
            },
        },
        {
            type: 'metric',
            x: 0,
            y: 0,
            properties: {
                view: 'singleValue',
                setPeriodToTimeRange: true,
                region: 'us-east-1',
                stat: 'Average',
                period: 60,
                metrics: [
                    [
                        'AWS/EC2',
                        'CPUUtilization',
                        'InstanceId',
                        'i-0aaa',
                        {
                            id: 'm2',
                        },
                    ],
                    [
                        '.',
                        '.',
                        '.',
                        'i-0bbb',
                        {
                            stat: 'Maximum',
                            visible: false,
                        },
                    ],
                    [
                        '...',
                        'i-0ccc',
                    ],
                    [
                        {
                            expression: 'SUM(METRICS())',
                            label: 'Total',
                        },
                    ],
                    [
                        '.',
                        '.',
                        '.',
                        'i-0ddd',
                        {
                            accountId: '123456789012',
                        },
                    ],
                ],
            },
        },
        {
            type: 'log',
            properties: {
                query: 'fields @message',
            },
        },
        {
            type: 'metric',
            width: 6,
            height: 3,
            properties: {
                view: 'table',
                table: {
                    summaryColumns: [
                        'MAX',
                        'AVG',
                    ],
                },
                metrics: [
                    [
                        'AWS/SQS',
                        'NumberOfMessagesSent',
                        'QueueName',
                        'jobs',
                    ],
                ],
            },
        },
        {
            type: 'metric',
            x: 0,
            y: 20,
            properties: {
                accountId: '123456789012',
                metrics: [
                    [
                        'AWS/SQS',
                        'NumberOfMessagesSent',
                        'QueueName',
                        'jobs',
                    ],
                ],
            },
        },
    ],
};

const defaultDisplay = {
    view: PanelView.TimeSeries,
    isStacked: false,
    legendPosition: LegendPosition.Bottom,
    leftAxis: {
        label: undefined,
        min: undefined,
        max: undefined,
    },
    rightAxis: {
        label: undefined,
        min: undefined,
        max: undefined,
    },
    thresholds: [],
    timeMarkers: [],
    summaries: [
        SeriesSummary.Min,
        SeriesSummary.Max,
        SeriesSummary.Sum,
        SeriesSummary.Average,
    ],
} satisfies PanelDisplay;

function buildMetricQuery({
    id,
    namespace,
    metricName,
    dimension,
}: Readonly<{
    id: string;
    namespace: string;
    metricName: string;
    dimension: Readonly<{
        name: string;
        value: string;
    }>;
}>) {
    return {
        kind: CloudWatchQueryKind.Metric,
        id,
        label: undefined,
        color: undefined,
        axis: ChartAxis.Left,
        isVisible: true,
        metric: {
            namespace,
            metricName,
            dimensions: [
                dimension,
            ],
        },
        stat: 'Average',
        periodSeconds: 300,
    } satisfies CloudWatchQuery;
}

function buildInstanceQuery({id, instanceId}: Readonly<{id: string; instanceId: string}>) {
    return {
        ...buildMetricQuery({
            id,
            namespace: 'AWS/EC2',
            metricName: 'CPUUtilization',
            dimension: {
                name: 'InstanceId',
                value: instanceId,
            },
        }),
        periodSeconds: 60,
    };
}

const cloudWatchPanelBase = {
    kind: MetricsPanelKind.CloudWatch,
    id: '',
    sourceId: 'source-1',
    region: undefined,
    isPeriodWholeRange: false,
} satisfies Partial<CloudWatchPanel>;

function parseFixture(json: string) {
    return parseCloudWatchDashboard({
        json,
        name: undefined,
        sourceId: 'source-1',
        sourceRegion: 'us-east-1',
    });
}

describe(parseCloudWatchDashboard.name, () => {
    it("keeps each widget's place and styling, and counts what it leaves out", () => {
        const imported = parseFixture(
            JSON.stringify({
                DashboardName: 'Production',
                DashboardBody: JSON.stringify(dashboardBody),
            }),
        );
        assert.deepEquals(
            {
                ...omitObjectKeys(imported, [
                    'dashboard',
                ]),
                name: imported.dashboard.name,
                /** Panel ids are random. */
                panels: imported.dashboard.panels.map((panel) => {
                    return {
                        ...panel,
                        id: '',
                    };
                }),
            },
            {
                skippedWidgets: [
                    {
                        type: 'log',
                        count: 1,
                    },
                    {
                        type: 'metric',
                        count: 1,
                    },
                ],
                skippedMetricCount: 3,
                name: 'Production',
                panels: [
                    {
                        ...cloudWatchPanelBase,
                        title: 'CPUUtilization',
                        layout: {
                            x: 0,
                            y: 0,
                            width: 6,
                            height: 6,
                        },
                        display: {
                            ...defaultDisplay,
                            view: PanelView.SingleValue,
                        },
                        isPeriodWholeRange: true,
                        queries: [
                            buildInstanceQuery({
                                id: 'm2',
                                instanceId: 'i-0aaa',
                            }),
                            {
                                ...buildInstanceQuery({
                                    id: 'm1',
                                    instanceId: 'i-0bbb',
                                }),
                                stat: 'Maximum',
                                isVisible: false,
                            },
                            buildInstanceQuery({
                                id: 'm3',
                                instanceId: 'i-0ccc',
                            }),
                            {
                                kind: CloudWatchQueryKind.Expression,
                                id: 'e1',
                                label: 'Total',
                                color: undefined,
                                axis: ChartAxis.Left,
                                isVisible: true,
                                expression: 'SUM(METRICS())',
                            },
                        ],
                    },
                    {
                        ...cloudWatchPanelBase,
                        title: 'Lambda errors',
                        layout: {
                            x: 12,
                            y: 0,
                            width: 12,
                            height: 6,
                        },
                        display: {
                            ...defaultDisplay,
                            isStacked: true,
                            legendPosition: LegendPosition.Right,
                            leftAxis: {
                                label: 'Count',
                                min: 0,
                                max: undefined,
                            },
                            thresholds: [
                                {
                                    value: 10,
                                    endValue: undefined,
                                    label: 'Limit',
                                    color: '#d62728',
                                    shade: AnnotationShade.Higher,
                                    axis: ChartAxis.Right,
                                },
                                {
                                    value: 2,
                                    endValue: 5,
                                    label: 'Normal',
                                    color: undefined,
                                    shade: AnnotationShade.None,
                                    axis: ChartAxis.Left,
                                },
                            ],
                            timeMarkers: [
                                {
                                    value: Date.UTC(2026, 0, 2, 3, 4, 5),
                                    endValue: undefined,
                                    label: 'Deploy',
                                    color: undefined,
                                    shade: AnnotationShade.Higher,
                                },
                            ],
                        },
                        region: 'eu-west-1',
                        queries: [
                            {
                                ...buildMetricQuery({
                                    id: 'm1',
                                    namespace: 'AWS/Lambda',
                                    metricName: 'Errors',
                                    dimension: {
                                        name: 'FunctionName',
                                        value: 'worker',
                                    },
                                }),
                                color: '#1f77b4',
                                axis: ChartAxis.Right,
                            },
                        ],
                    },
                    {
                        kind: MetricsPanelKind.Text,
                        id: '',
                        layout: {
                            x: 0,
                            y: 6,
                            width: 24,
                            height: 2,
                        },
                        markdown: '# Notes',
                        isTransparent: true,
                    },
                    {
                        ...cloudWatchPanelBase,
                        title: 'NumberOfMessagesSent',
                        layout: {
                            x: 0,
                            y: 8,
                            width: 6,
                            height: 3,
                        },
                        display: {
                            ...defaultDisplay,
                            view: PanelView.Table,
                            summaries: [
                                SeriesSummary.Max,
                                SeriesSummary.Average,
                            ],
                        },
                        queries: [
                            buildMetricQuery({
                                id: 'm1',
                                namespace: 'AWS/SQS',
                                metricName: 'NumberOfMessagesSent',
                                dimension: {
                                    name: 'QueueName',
                                    value: 'jobs',
                                },
                            }),
                        ],
                    },
                ],
            },
        );
    });
    it('names the dashboard from the request first', () => {
        assert.strictEquals(
            parseCloudWatchDashboard({
                json: JSON.stringify({
                    DashboardName: 'Production',
                    DashboardBody: '{"widgets": []}',
                }),
                name: 'Prod copy',
                sourceId: 'source-1',
                sourceRegion: 'us-east-1',
            }).dashboard.name,
            'Prod copy',
        );
    });
    it('rejects JSON that is not a dashboard', () => {
        assert.throws(
            () => {
                parseFixture('{"widgets": 5}');
            },
            {
                matchMessage: "isn't a CloudWatch dashboard",
            },
        );
    });
    it('rejects text that is not JSON', () => {
        assert.throws(
            () => {
                parseFixture('{"widgets": [');
            },
            {
                matchMessage: "isn't valid JSON",
            },
        );
    });
});

describe(parseCloudWatchGraph.name, () => {
    it('converts a graph the same way a dashboard import converts its widget', () => {
        const graph = parseCloudWatchGraph({
            json: JSON.stringify(assertWrap.isDefined(dashboardBody.widgets[0]).properties),
            layout: {
                x: 12,
                y: 0,
                width: 12,
                height: 6,
            },
            sourceId: 'source-1',
            sourceRegion: 'us-east-1',
        });
        const imported = parseFixture(JSON.stringify(dashboardBody)).dashboard.panels.find(
            (panel): panel is CloudWatchPanel => {
                return (
                    panel.kind === MetricsPanelKind.CloudWatch && panel.title === 'Lambda errors'
                );
            },
        );
        assert.deepEquals(
            {
                ...graph.panel,
                /** Panel ids are random. */
                id: '',
            },
            {
                ...assertWrap.isDefined(imported),
                id: '',
            },
        );
    });
    it('rejects JSON that is not a metric graph', () => {
        assert.throws(
            () => {
                parseCloudWatchGraph({
                    json: '{"markdown": "# Notes"}',
                    layout: {
                        x: 0,
                        y: 0,
                        width: 6,
                        height: 6,
                    },
                    sourceId: 'source-1',
                    sourceRegion: 'us-east-1',
                });
            },
            {
                matchMessage: "isn't a metric graph's source",
            },
        );
    });
});
