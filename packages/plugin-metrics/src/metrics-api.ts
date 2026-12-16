import {definePluginApi} from '@agent-storm/common';
import {defineShape, enumShape, exactShape, nullableShape, unionShape} from 'object-shape-tester';

export const metricsPluginId = 'metrics';

/** What a dashboard panel shows. */
export enum MetricsPanelKind {
    KeyUsage = 'key-usage',
    CloudWatch = 'cloudwatch',
    Text = 'text',
}

/** A service metrics come from, reached with a pasted secret or a local AWS profile. */
export enum MetricsSourceKind {
    AnthropicAdmin = 'anthropic-admin',
    OpenAiAdmin = 'openai-admin',
    CloudWatch = 'cloudwatch',
}

export const metricsSourceKinds = {
    [MetricsSourceKind.AnthropicAdmin]: {
        label: 'Claude API keys',
        secretLabel: 'Admin API key',
        help: 'An Admin API key from the Claude Console, starting with sk-ant-admin. It reads the usage and cost of every API key in the organization.',
        panelKind: MetricsPanelKind.KeyUsage,
        isSynced: true,
    },
    [MetricsSourceKind.OpenAiAdmin]: {
        label: 'OpenAI API keys',
        secretLabel: 'Admin API key',
        help: "An admin key from the OpenAI platform's organization settings. It reads the usage and cost of every API key in the organization.",
        panelKind: MetricsPanelKind.KeyUsage,
        isSynced: true,
    },
    [MetricsSourceKind.CloudWatch]: {
        label: 'AWS CloudWatch',
        secretLabel: undefined,
        help: 'A profile from your AWS config whose credentials are allowed cloudwatch:GetMetricData.',
        panelKind: MetricsPanelKind.CloudWatch,
        isSynced: false,
    },
} as const satisfies Readonly<
    Record<
        MetricsSourceKind,
        Readonly<{
            label: string;
            /** Unset for a source that reads an AWS profile and region instead of a secret. */
            secretLabel: string | undefined;
            /** Where to get the credential, and what it needs to be allowed. */
            help: string;
            /** The panels that chart this source. */
            panelKind: MetricsPanelKind;
            /** Its data is copied in on a schedule instead of read live, so it can be synced now. */
            isSynced: boolean;
        }>
    >
>;

/** What a key-usage panel charts for each key. */
export enum KeyUsageMeasure {
    Tokens = 'tokens',
    Cost = 'cost',
    Requests = 'requests',
}

/** How a panel writes its values. */
export enum MetricValueFormat {
    Number = 'number',
    Usd = 'usd',
}

export const keyUsageMeasures = {
    [KeyUsageMeasure.Tokens]: {
        label: 'Tokens',
        format: MetricValueFormat.Number,
    },
    [KeyUsageMeasure.Cost]: {
        label: 'Cost',
        format: MetricValueFormat.Usd,
    },
    [KeyUsageMeasure.Requests]: {
        label: 'Requests',
        format: MetricValueFormat.Number,
    },
} as const satisfies Readonly<
    Record<
        KeyUsageMeasure,
        Readonly<{
            label: string;
            format: MetricValueFormat;
        }>
    >
>;

export const metricsSourceShape = defineShape({
    id: '',
    kind: enumShape(MetricsSourceKind),
    label: '',
    /** The end of the saved secret, so the user can tell which one is saved. */
    secretHint: '',
    /** The name of a profile in the server user's AWS config. */
    awsProfile: nullableShape(''),
    region: nullableShape(''),
    /** Epoch milliseconds of the latest successful sync. Unset for sources that don't sync. */
    syncedAt: nullableShape(0),
    /**
     * Epoch milliseconds the service's usage data was last brought up to date, when it says. Usage
     * after this isn't reported yet, so it isn't zero.
     */
    dataRefreshedAt: nullableShape(0),
    /** Why the latest sync failed. */
    problem: nullableShape(''),
    /** The source's AWS profile stopped working, so the user must sign in to it again. */
    isSignedOut: false,
});

export type MetricsSource = typeof metricsSourceShape.runtimeType;

export const apiKeyShape = defineShape({
    sourceId: '',
    /** The service's id for the key, not the key itself. */
    apiKeyId: '',
    name: '',
    /** The service's redacted form of the key, such as `sk-ant-api03-R2D...igAA`. */
    hint: nullableShape(''),
    isActive: false,
});

export type ApiKey = typeof apiKeyShape.runtimeType;

export const keyRefShape = defineShape({
    sourceId: '',
    apiKeyId: '',
});

export type KeyRef = typeof keyRefShape.runtimeType;

/** How a data panel draws its series. */
export enum PanelView {
    TimeSeries = 'time-series',
    /** A horizontal bar of each series' latest value. */
    Bar = 'bar',
    /** A slice of each series' latest value. */
    Pie = 'pie',
    /** Each series' latest value, written large. */
    SingleValue = 'single-value',
    /** A half ring of each series' latest value between the left axis's min and max. */
    Gauge = 'gauge',
    /** A row of summaries for each series. */
    Table = 'table',
}

export enum LegendPosition {
    Bottom = 'bottom',
    Right = 'right',
    Hidden = 'hidden',
}

/** The y axis a time series' series or threshold is measured on. */
export enum ChartAxis {
    Left = 'left',
    Right = 'right',
}

/** A number a table view sums up each series' points with. */
export enum SeriesSummary {
    Min = 'min',
    Max = 'max',
    Sum = 'sum',
    Average = 'average',
}

/** The side of an annotation's line that is shaded. */
export enum AnnotationShade {
    None = 'none',
    /** Above a threshold, or after a time marker. */
    Higher = 'higher',
    /** Below a threshold, or before a time marker. */
    Lower = 'lower',
}

const annotationBase = {
    /** A y axis value for a threshold, epoch milliseconds for a time marker. */
    value: 0,
    /** Makes the annotation a band from `value` to here instead of a line. */
    endValue: nullableShape(0),
    label: nullableShape(''),
    /** A CSS color. Unset for the theme's. */
    color: nullableShape(''),
    /** Ignored for a band, which is always shaded. */
    shade: enumShape(AnnotationShade),
};

export const thresholdShape = defineShape({
    ...annotationBase,
    axis: enumShape(ChartAxis),
});

export type Threshold = typeof thresholdShape.runtimeType;

export const timeMarkerShape = defineShape(annotationBase);

export type TimeMarker = typeof timeMarkerShape.runtimeType;

export const axisDisplayShape = defineShape({
    label: nullableShape(''),
    /** Unset to fit the data. */
    min: nullableShape(0),
    /** Unset to fit the data. */
    max: nullableShape(0),
});

export type AxisDisplay = typeof axisDisplayShape.runtimeType;

export const panelDisplayShape = defineShape({
    view: enumShape(PanelView),
    /** Stacks a time series' series as areas. */
    isStacked: false,
    legendPosition: enumShape(LegendPosition),
    /** Also the value axis of bars and the range of gauges. */
    leftAxis: axisDisplayShape,
    rightAxis: axisDisplayShape,
    /** Horizontal lines or bands across a time series. */
    thresholds: [
        thresholdShape,
    ],
    /** Vertical lines or bands across a time series. */
    timeMarkers: [
        timeMarkerShape,
    ],
    /** A table view's columns, in order. */
    summaries: [
        enumShape(SeriesSummary),
    ],
});

export type PanelDisplay = typeof panelDisplayShape.runtimeType;

/** How many columns wide a dashboard's grid is. */
export const dashboardColumnCount = 24;

/** Where a panel sits on its dashboard's grid, in columns and rows. */
export const panelLayoutShape = defineShape({
    /** The first column, counting from zero. */
    x: 0,
    /** The first row, counting from zero. */
    y: 0,
    width: 0,
    height: 0,
});

export type PanelLayout = typeof panelLayoutShape.runtimeType;

export const keyUsagePanelShape = defineShape({
    kind: exactShape(MetricsPanelKind.KeyUsage),
    id: '',
    title: '',
    layout: panelLayoutShape,
    display: panelDisplayShape,
    /** One series each, in this order. */
    keys: [
        keyRefShape,
    ],
    measure: enumShape(KeyUsageMeasure),
});

export type KeyUsagePanel = typeof keyUsagePanelShape.runtimeType;

export const cloudWatchMetricShape = defineShape({
    namespace: '',
    metricName: '',
    dimensions: [
        {
            name: '',
            value: '',
        },
    ],
});

export type CloudWatchMetric = typeof cloudWatchMetricShape.runtimeType;

/** What a CloudWatch query reads. */
export enum CloudWatchQueryKind {
    Metric = 'metric',
    /** Metric math over the panel's other queries, or a `SEARCH`. */
    Expression = 'expression',
}

const cloudWatchQueryBase = {
    /**
     * CloudWatch's id for the query, which expressions refer to it by. A lowercase letter, then
     * letters, digits, and underscores.
     */
    id: '',
    label: nullableShape(''),
    /** A CSS color for the query's series. Unset to take the next series color. */
    color: nullableShape(''),
    axis: enumShape(ChartAxis),
    /** A hidden query isn't charted but still feeds the expressions that use it. */
    isVisible: true,
};

export const cloudWatchQueryShape = unionShape(
    defineShape({
        ...cloudWatchQueryBase,
        kind: exactShape(CloudWatchQueryKind.Metric),
        metric: cloudWatchMetricShape,
        /** Such as `Average`, `Sum`, or `p99`. */
        stat: '',
        /** The shortest period to read at, in seconds. Longer ranges read longer periods. */
        periodSeconds: nullableShape(0),
    }),
    defineShape({
        ...cloudWatchQueryBase,
        kind: exactShape(CloudWatchQueryKind.Expression),
        expression: '',
    }),
);

export type CloudWatchQuery = typeof cloudWatchQueryShape.runtimeType;

export const cloudWatchPanelShape = defineShape({
    kind: exactShape(MetricsPanelKind.CloudWatch),
    id: '',
    title: '',
    layout: panelLayoutShape,
    display: panelDisplayShape,
    sourceId: '',
    /** Overrides the source's region. */
    region: nullableShape(''),
    /** Reads one period as long as the whole time range, so each series has a single point. */
    isPeriodWholeRange: false,
    queries: [
        cloudWatchQueryShape,
    ],
});

export type CloudWatchPanel = typeof cloudWatchPanelShape.runtimeType;

export const textPanelShape = defineShape({
    kind: exactShape(MetricsPanelKind.Text),
    id: '',
    layout: panelLayoutShape,
    markdown: '',
    /** Drops the panel's border so the text sits on the dashboard. */
    isTransparent: false,
});

export type TextPanel = typeof textPanelShape.runtimeType;

/** A panel that charts series read from a source. */
export const dataPanelShape = unionShape(keyUsagePanelShape, cloudWatchPanelShape);

export type DataPanel = typeof dataPanelShape.runtimeType;

export const metricsPanelShape = unionShape(
    keyUsagePanelShape,
    cloudWatchPanelShape,
    textPanelShape,
);

export type MetricsPanel = typeof metricsPanelShape.runtimeType;

export const metricsDashboardShape = defineShape({
    id: '',
    name: '',
    panels: [
        metricsPanelShape,
    ],
});

export type MetricsDashboard = typeof metricsDashboardShape.runtimeType;

export const panelDataShape = defineShape({
    series: [
        {
            label: '',
            /** A CSS color. Unset to take the next series color. */
            color: nullableShape(''),
            axis: enumShape(ChartAxis),
            points: [
                {
                    /** Epoch milliseconds of the start of the point's period. */
                    at: 0,
                    value: 0,
                },
            ],
        },
    ],
    format: enumShape(MetricValueFormat),
    periodSeconds: 0,
    /**
     * Epoch milliseconds the oldest of the panel's sources last brought its data up to date, when
     * they say.
     */
    dataRefreshedAt: nullableShape(0),
});

export type PanelData = typeof panelDataShape.runtimeType;

/** How the user approves an `aws sso login`. */
export const awsApprovalShape = defineShape({
    /** The approval page, with the code already filled in. */
    url: '',
    /** The code AWS asks the user to check against the one on the approval page. */
    code: '',
});

export type AwsApproval = typeof awsApprovalShape.runtimeType;

const sourceIdShape = defineShape({
    sourceId: '',
});

const sourceResponseShape = defineShape({
    source: metricsSourceShape,
});

const dashboardsShape = defineShape({
    dashboards: [
        metricsDashboardShape,
    ],
});

export const metricsApi = definePluginApi({
    pluginId: metricsPluginId,
    calls: {
        readSources: {
            requestShape: defineShape({}),
            responseShape: defineShape({
                sources: [
                    metricsSourceShape,
                ],
            }),
        },
        /** Checks the credentials work before saving them. */
        saveSource: {
            isAdminOnly: true,
            requestShape: defineShape({
                /** Unset to add a source. */
                id: nullableShape(''),
                kind: enumShape(MetricsSourceKind),
                label: '',
                /** Unset to keep the saved secret. Required for a new source. */
                secret: nullableShape(''),
                awsProfile: nullableShape(''),
                region: nullableShape(''),
            }),
            responseShape: sourceResponseShape,
        },
        /** The profile names in the server user's AWS config and credentials files. */
        readAwsProfiles: {
            isAdminOnly: true,
            requestShape: defineShape({}),
            responseShape: defineShape({
                awsProfiles: [
                    '',
                ],
            }),
        },
        /** Also deletes everything synced from the source. */
        removeSource: {
            isAdminOnly: true,
            requestShape: sourceIdShape,
            responseShape: defineShape({}),
        },
        /**
         * Starts `aws sso login` for a CloudWatch source's profile, resolving with how the user
         * approves it. `awsSignInEnded` fires once they do or the sign-in expires.
         */
        startAwsSignIn: {
            isAdminOnly: true,
            requestShape: sourceIdShape,
            responseShape: awsApprovalShape,
        },
        /** Syncs a key-usage source now, resolving once its recent usage is in. */
        syncSource: {
            isAdminOnly: true,
            requestShape: sourceIdShape,
            responseShape: sourceResponseShape,
        },
        readApiKeys: {
            requestShape: defineShape({}),
            responseShape: defineShape({
                apiKeys: [
                    apiKeyShape,
                ],
            }),
        },
        readDashboards: {
            requestShape: defineShape({}),
            responseShape: dashboardsShape,
        },
        /** Replaces every dashboard. */
        saveDashboards: {
            requestShape: dashboardsShape,
            responseShape: dashboardsShape,
        },
        readPanelData: {
            requestShape: defineShape({
                panel: dataPanelShape,
                /** Epoch milliseconds. */
                startAt: 0,
                /** Epoch milliseconds. */
                endAt: 0,
            }),
            responseShape: panelDataShape,
        },
        /**
         * Adds a dashboard converted from a CloudWatch dashboard's source, keeping each widget's
         * place, view, and styling.
         */
        importCloudWatchDashboard: {
            requestShape: defineShape({
                /** The source the dashboard's metrics are read with. */
                sourceId: '',
                /** Unset to use the name in `json`, if it has one. */
                name: nullableShape(''),
                /** The dashboard's source, or the output of `aws cloudwatch get-dashboard`. */
                json: '',
            }),
            responseShape: defineShape({
                dashboard: metricsDashboardShape,
                /** Widgets with nothing to show here, such as logs or alarms, by widget type. */
                skippedWidgets: [
                    {
                        type: '',
                        count: 0,
                    },
                ],
                /**
                 * Metrics a panel can't read: from another region or account than their widget's,
                 * or malformed.
                 */
                skippedMetricCount: 0,
            }),
        },
    },
    events: {
        /** A source was added, changed, or removed, or its sync state changed. */
        sourcesChanged: defineShape({}),
        /** New key usage was synced. */
        keyUsageSynced: defineShape({}),
        dashboardsChanged: defineShape({}),
        /** An `aws sso login` from `startAwsSignIn` finished, signed in or not. */
        awsSignInEnded: defineShape({}),
    },
});
