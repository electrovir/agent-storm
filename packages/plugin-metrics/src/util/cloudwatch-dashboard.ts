import {assertWrap, check} from '@augment-vir/assert';
import {
    chunkArray,
    clamp,
    createCuid2,
    getEnumValues,
    getObjectTypedEntries,
    getObjectTypedKeys,
    groupArrayBy,
    wrapInTry,
} from '@augment-vir/common';
import {createUtcFullDate, toTimestamp} from 'date-vir';
import {checkValidShape, defineShape, nullableShape, unknownShape} from 'object-shape-tester';
import {
    AnnotationShade,
    ChartAxis,
    type CloudWatchPanel,
    type CloudWatchQuery,
    CloudWatchQueryKind,
    dashboardColumnCount,
    LegendPosition,
    type MetricsPanel,
    MetricsPanelKind,
    type PanelDisplay,
    type PanelLayout,
    PanelView,
    SeriesSummary,
    type TextPanel,
} from '../metrics-api.js';
import {getFreeQueryId} from './cloudwatch-query.js';
import {findOpenLayout} from './dashboard-layout.js';

/** What `aws cloudwatch get-dashboard` prints, which holds the dashboard's source as a string. */
const getDashboardOutputShape = defineShape({
    DashboardName: nullableShape(''),
    DashboardBody: '',
});

const dashboardBodyShape = defineShape({
    widgets: [
        {
            type: '',
            x: nullableShape(0),
            y: nullableShape(0),
            width: nullableShape(0),
            height: nullableShape(0),
            properties: unknownShape(),
        },
    ],
});

type Widget = (typeof dashboardBodyShape.runtimeType)['widgets'][number];

const cloudWatchAxisShape = defineShape({
    label: nullableShape(''),
    min: nullableShape(0),
    max: nullableShape(0),
});

const metricWidgetPropertiesShape = defineShape({
    metrics: [
        unknownShape(),
    ],
    region: nullableShape(''),
    accountId: nullableShape(''),
    stat: nullableShape(''),
    period: nullableShape(0),
    title: nullableShape(''),
    view: nullableShape(''),
    stacked: nullableShape(false),
    setPeriodToTimeRange: nullableShape(false),
    legend: nullableShape({
        position: nullableShape(''),
    }),
    yAxis: nullableShape({
        left: nullableShape(cloudWatchAxisShape),
        right: nullableShape(cloudWatchAxisShape),
    }),
    annotations: nullableShape({
        horizontal: nullableShape([
            unknownShape(),
        ]),
        vertical: nullableShape([
            unknownShape(),
        ]),
    }),
    table: nullableShape({
        summaryColumns: nullableShape([
            '',
        ]),
    }),
});

type MetricWidgetProperties = typeof metricWidgetPropertiesShape.runtimeType;

const textWidgetPropertiesShape = defineShape({
    markdown: '',
    background: nullableShape(''),
});

/** One end of an annotation. A band is an array of two. */
const annotationPropertiesShape = defineShape({
    /** A number for a horizontal annotation, an ISO time for a vertical one. */
    value: unknownShape(),
    label: nullableShape(''),
    color: nullableShape(''),
    fill: nullableShape(''),
    yAxis: nullableShape(''),
    visible: nullableShape(false),
});

const metricEntryOptionsShape = defineShape({});

/** The object that can end an entry in a metric widget's `metrics`. */
const metricOptionsShape = defineShape({
    expression: nullableShape(''),
    id: nullableShape(''),
    label: nullableShape(''),
    color: nullableShape(''),
    yAxis: nullableShape(''),
    stat: nullableShape(''),
    period: nullableShape(0),
    visible: nullableShape(false),
    region: nullableShape(''),
    accountId: nullableShape(''),
});

const cloudWatchViewNames: Readonly<Record<PanelView, string>> = {
    [PanelView.TimeSeries]: 'timeSeries',
    [PanelView.Bar]: 'bar',
    [PanelView.Pie]: 'pie',
    [PanelView.SingleValue]: 'singleValue',
    [PanelView.Gauge]: 'gauge',
    [PanelView.Table]: 'table',
};

const cloudWatchLegendNames: Readonly<Record<LegendPosition, string>> = {
    [LegendPosition.Bottom]: 'bottom',
    [LegendPosition.Right]: 'right',
    [LegendPosition.Hidden]: 'hidden',
};

const cloudWatchAxisNames: Readonly<Record<ChartAxis, string>> = {
    [ChartAxis.Left]: 'left',
    [ChartAxis.Right]: 'right',
};

const cloudWatchSummaryNames: Readonly<Record<SeriesSummary, string>> = {
    [SeriesSummary.Min]: 'MIN',
    [SeriesSummary.Max]: 'MAX',
    [SeriesSummary.Sum]: 'SUM',
    [SeriesSummary.Average]: 'AVG',
};

/** How each direction of annotation writes its value and the sides its `fill` can shade. */
const annotationDirections = {
    horizontal: {
        readValue(value: unknown) {
            return check.isNumber(value) ? value : undefined;
        },
        shadeNames: {
            [AnnotationShade.None]: undefined,
            [AnnotationShade.Higher]: 'above',
            [AnnotationShade.Lower]: 'below',
        },
    },
    vertical: {
        readValue(value: unknown) {
            return check.isString(value)
                ? wrapInTry(() => toTimestamp(createUtcFullDate(value)), {
                      fallbackValue: undefined,
                  })
                : undefined;
        },
        shadeNames: {
            [AnnotationShade.None]: undefined,
            [AnnotationShade.Higher]: 'after',
            [AnnotationShade.Lower]: 'before',
        },
    },
} satisfies Readonly<
    Record<
        string,
        Readonly<{
            readValue: (value: unknown) => number | undefined;
            shadeNames: Readonly<Record<AnnotationShade, string | undefined>>;
        }>
    >
>;

/** The member of `names` that CloudWatch calls `name`. */
function findByCloudWatchName<const Member extends string>(
    names: Readonly<Record<Member, string | undefined>>,
    name: unknown,
) {
    return getObjectTypedKeys(names).find((member) => names[member] === name);
}

function toAnnotations({
    entries,
    direction,
}: Readonly<{
    entries: ReadonlyArray<unknown> | null | undefined;
    direction: (typeof annotationDirections)[keyof typeof annotationDirections];
}>) {
    return (entries || []).flatMap((entry) => {
        const [
            start,
            end,
        ] = check.isArray(entry)
            ? entry
            : [
                  entry,
              ];
        if (!checkValidShape(start, annotationPropertiesShape) || start.visible === false) {
            return [];
        }
        const value = direction.readValue(start.value);
        return value == undefined
            ? []
            : [
                  {
                      annotation: {
                          value,
                          endValue: checkValidShape(end, annotationPropertiesShape)
                              ? direction.readValue(end.value)
                              : undefined,
                          label: start.label || undefined,
                          color: start.color || undefined,
                          shade:
                              findByCloudWatchName(direction.shadeNames, start.fill) ||
                              AnnotationShade.None,
                      },
                      axis:
                          findByCloudWatchName(cloudWatchAxisNames, start.yAxis) || ChartAxis.Left,
                  },
              ];
    });
}

function toAxisDisplay(
    axis:
        | Readonly<{
              label?: string | null | undefined;
              min?: number | null | undefined;
              max?: number | null | undefined;
          }>
        | null
        | undefined,
) {
    return {
        label: axis?.label || undefined,
        min: axis?.min ?? undefined,
        max: axis?.max ?? undefined,
    };
}

function toDisplay(properties: Readonly<MetricWidgetProperties>) {
    return {
        /** CloudWatch's own defaults for a metric widget. */
        view: findByCloudWatchName(cloudWatchViewNames, properties.view) || PanelView.TimeSeries,
        isStacked: properties.stacked ?? false,
        legendPosition:
            findByCloudWatchName(cloudWatchLegendNames, properties.legend?.position) ||
            LegendPosition.Bottom,
        leftAxis: toAxisDisplay(properties.yAxis?.left),
        rightAxis: toAxisDisplay(properties.yAxis?.right),
        thresholds: toAnnotations({
            entries: properties.annotations?.horizontal,
            direction: annotationDirections.horizontal,
        }).map(({annotation, axis}) => {
            return {
                ...annotation,
                axis,
            };
        }),
        timeMarkers: toAnnotations({
            entries: properties.annotations?.vertical,
            direction: annotationDirections.vertical,
        }).map(({annotation}) => annotation),
        summaries: properties.table?.summaryColumns
            ? properties.table.summaryColumns
                  .map((name) => findByCloudWatchName(cloudWatchSummaryNames, name))
                  .filter(check.isDefined)
            : getEnumValues(SeriesSummary),
    } satisfies PanelDisplay;
}

type ResolvedEntry = Readonly<{
    /** The namespace, metric name, then dimension name and value pairs. Empty for an expression. */
    names: string[];
    options: typeof metricOptionsShape.runtimeType;
}>;

/**
 * Resolves an entry's `.` shorthand from `previousNames`. Undefined when the entry isn't a metric
 * or expression entry.
 */
function resolveEntry({
    entry,
    previousNames,
}: Readonly<{
    entry: unknown;
    previousNames: ReadonlyArray<string>;
}>): ResolvedEntry | undefined {
    if (!check.isArray(entry)) {
        return undefined;
    }
    const lastValue: unknown = entry.at(-1);
    const options = checkValidShape(lastValue, metricEntryOptionsShape) ? lastValue : {};
    if (!checkValidShape(options, metricOptionsShape)) {
        return undefined;
    }
    const strings = entry.filter((value) => check.isString(value));
    return {
        /**
         * The console also writes a leading `...`, which AWS doesn't document, for the previous
         * metric's values before the ones that follow it.
         */
        names:
            strings[0] === '...'
                ? [
                      ...previousNames.slice(
                          0,
                          Math.max(0, previousNames.length - (strings.length - 1)),
                      ),
                      ...strings.slice(1),
                  ]
                : strings.map((name, index) => (name === '.' && previousNames[index]) || name),
        options,
    };
}

/** Undefined for a metric this plugin can't read: from another region or account, or malformed. */
function toQuery({
    entry,
    properties,
    region,
    takenIds,
}: Readonly<{
    entry: ResolvedEntry;
    properties: Readonly<MetricWidgetProperties>;
    region: string;
    takenIds: ReadonlyArray<string>;
}>): CloudWatchQuery | undefined {
    if (
        entry.options.accountId ||
        properties.accountId ||
        (entry.options.region && entry.options.region !== region)
    ) {
        return undefined;
    }
    const base = {
        label: entry.options.label || undefined,
        color: entry.options.color || undefined,
        axis: findByCloudWatchName(cloudWatchAxisNames, entry.options.yAxis) || ChartAxis.Left,
        isVisible: entry.options.visible !== false,
    };
    if (entry.options.expression) {
        return {
            ...base,
            kind: CloudWatchQueryKind.Expression,
            id:
                entry.options.id ||
                getFreeQueryId({
                    takenIds,
                    kind: CloudWatchQueryKind.Expression,
                }),
            expression: entry.options.expression,
        };
    }
    const [
        namespace,
        metricName,
        ...dimensionValues
    ] = entry.names;
    if (!namespace || !metricName || dimensionValues.length % 2) {
        return undefined;
    }
    return {
        ...base,
        kind: CloudWatchQueryKind.Metric,
        id:
            entry.options.id ||
            getFreeQueryId({
                takenIds,
                kind: CloudWatchQueryKind.Metric,
            }),
        metric: {
            namespace,
            metricName,
            dimensions: chunkArray(dimensionValues, {
                chunkSize: 2,
            }).map((pair) => {
                const [
                    name,
                    value,
                ] = assertWrap.isLengthExactly(pair, 2);
                return {
                    name,
                    value,
                };
            }),
        },
        /** CloudWatch's own defaults for a metric widget. */
        stat: entry.options.stat || properties.stat || 'Average',
        periodSeconds: entry.options.period || properties.period || 300,
    };
}

type WidgetConverter = (
    params: Readonly<{
        properties: unknown;
        layout: Readonly<PanelLayout>;
        sourceId: string;
        sourceRegion: string;
    }>,
) => {
    /** Undefined when the widget has nothing to show here. */
    panel: MetricsPanel | undefined;
    skippedMetricCount: number;
};

function toCloudWatchPanel({
    properties,
    layout,
    sourceId,
    sourceRegion,
}: Parameters<WidgetConverter>[0]): ReturnType<WidgetConverter> & {
    panel: CloudWatchPanel | undefined;
} {
    if (!checkValidShape(properties, metricWidgetPropertiesShape)) {
        return {
            panel: undefined,
            skippedMetricCount: 0,
        };
    }
    const region = properties.region || sourceRegion;
    const entries = properties.metrics.reduce<ReadonlyArray<ResolvedEntry | undefined>>(
        (resolved, entry) => {
            return [
                ...resolved,
                resolveEntry({
                    entry,
                    previousNames:
                        resolved.findLast((previous) => previous && !previous.options.expression)
                            ?.names || [],
                }),
            ];
        },
        [],
    );
    const {queries, skippedMetricCount} = entries.reduce<{
        queries: CloudWatchQuery[];
        takenIds: string[];
        skippedMetricCount: number;
    }>(
        (result, entry) => {
            const query =
                entry &&
                toQuery({
                    entry,
                    properties,
                    region,
                    takenIds: result.takenIds,
                });
            return query
                ? {
                      ...result,
                      queries: [
                          ...result.queries,
                          query,
                      ],
                      takenIds: [
                          ...result.takenIds,
                          query.id,
                      ],
                  }
                : {
                      ...result,
                      skippedMetricCount: result.skippedMetricCount + 1,
                  };
        },
        {
            queries: [],
            /** Explicit ids go first so that no generated id takes one a later entry uses. */
            takenIds: entries.flatMap((entry) => {
                return entry?.options.id
                    ? [
                          entry.options.id,
                      ]
                    : [];
            }),
            skippedMetricCount: 0,
        },
    );
    const firstMetric = queries.find((query) => query.kind === CloudWatchQueryKind.Metric);

    return {
        panel: queries.length
            ? ({
                  kind: MetricsPanelKind.CloudWatch,
                  id: createCuid2(),
                  title:
                      properties.title ||
                      (firstMetric?.kind === CloudWatchQueryKind.Metric
                          ? firstMetric.metric.metricName
                          : '') ||
                      'CloudWatch metrics',
                  layout,
                  display: toDisplay(properties),
                  sourceId,
                  region: region === sourceRegion ? undefined : region,
                  isPeriodWholeRange: properties.setPeriodToTimeRange ?? false,
                  queries,
              } satisfies CloudWatchPanel)
            : undefined,
        skippedMetricCount,
    };
}

function toTextPanel({properties, layout}: Parameters<WidgetConverter>[0]) {
    return {
        panel: checkValidShape(properties, textWidgetPropertiesShape)
            ? ({
                  kind: MetricsPanelKind.Text,
                  id: createCuid2(),
                  layout,
                  markdown: properties.markdown,
                  isTransparent: properties.background === 'transparent',
              } satisfies TextPanel)
            : undefined,
        skippedMetricCount: 0,
    };
}

/** By widget type, which is an open set: types missing here are left out. */
const widgetConverters = new Map<string, WidgetConverter>([
    [
        'metric',
        toCloudWatchPanel,
    ],
    [
        'text',
        toTextPanel,
    ],
]);

function toLayout({
    widget,
    placed,
}: Readonly<{
    widget: Readonly<Widget>;
    placed: ReadonlyArray<Readonly<PanelLayout>>;
}>) {
    /** CloudWatch's own default size. */
    const width = clamp(Math.round(widget.width ?? 6), {
        min: 1,
        max: dashboardColumnCount,
    });
    const height = Math.max(1, Math.round(widget.height ?? 6));
    /** CloudWatch flows widgets without a place after the ones before them. */
    return widget.y == undefined
        ? findOpenLayout({
              layouts: placed,
              width,
              height,
          })
        : {
              x: clamp(Math.round(widget.x ?? 0), {
                  min: 0,
                  max: dashboardColumnCount - width,
              }),
              y: Math.max(0, Math.round(widget.y)),
              width,
              height,
          };
}

function parseJson({
    json,
    whereToCopy,
}: Readonly<{
    json: string;
    whereToCopy: string;
}>): unknown {
    try {
        return JSON.parse(json);
    } catch (error) {
        throw new Error(`This isn't valid JSON. Copy all of ${whereToCopy}.`, {
            cause: error,
        });
    }
}

const dashboardSourceLocation = "the dashboard's source from Actions, then View/edit source";

/**
 * Converts the source of one CloudWatch metric graph, from the Source tab of the graph's editor in
 * the CloudWatch console, into a chart.
 */
export function parseCloudWatchGraph({
    json,
    layout,
    sourceId,
    sourceRegion,
}: Readonly<{
    json: string;
    layout: Readonly<PanelLayout>;
    sourceId: string;
    sourceRegion: string;
}>) {
    const converted = toCloudWatchPanel({
        properties: parseJson({
            json,
            whereToCopy: "the Source tab of the graph's editor",
        }),
        layout,
        sourceId,
        sourceRegion,
    });
    return {
        panel: assertWrap.isDefined(
            converted.panel,
            "This JSON isn't a metric graph's source, which lists the graph's metrics.",
        ),
        skippedMetricCount: converted.skippedMetricCount,
    };
}

/**
 * Converts a CloudWatch dashboard's source, or the output of `aws cloudwatch get-dashboard`, into a
 * dashboard with a panel for each metric and text widget.
 */
export function parseCloudWatchDashboard({
    json,
    name,
    sourceId,
    sourceRegion,
}: Readonly<{
    json: string;
    /** Unset to use the name in `json`, if it has one. */
    name: string | undefined;
    sourceId: string;
    sourceRegion: string;
}>) {
    const parsed = parseJson({
        json,
        whereToCopy: dashboardSourceLocation,
    });
    const getDashboardOutput = checkValidShape(parsed, getDashboardOutputShape)
        ? parsed
        : undefined;
    const body = getDashboardOutput
        ? parseJson({
              json: getDashboardOutput.DashboardBody,
              whereToCopy: dashboardSourceLocation,
          })
        : parsed;
    if (!checkValidShape(body, dashboardBodyShape)) {
        throw new Error(
            "This JSON isn't a CloudWatch dashboard's source, which lists its widgets.",
        );
    }
    const converted = body.widgets
        .reduce<ReadonlyArray<Readonly<{widget: Widget; layout: PanelLayout}>>>(
            (placed, widget) => {
                return [
                    ...placed,
                    {
                        widget,
                        layout: toLayout({
                            widget,
                            placed: placed.map((entry) => entry.layout),
                        }),
                    },
                ];
            },
            [],
        )
        .map(({widget, layout}) => {
            const convert = widgetConverters.get(widget.type);
            return {
                type: widget.type,
                ...(convert
                    ? convert({
                          properties: widget.properties,
                          layout,
                          sourceId,
                          sourceRegion,
                      })
                    : {
                          panel: undefined,
                          skippedMetricCount: 0,
                      }),
            };
        });

    return {
        dashboard: {
            id: createCuid2(),
            name: name || getDashboardOutput?.DashboardName || 'Imported dashboard',
            panels: converted
                .flatMap((entry) => {
                    return entry.panel
                        ? [
                              entry.panel,
                          ]
                        : [];
                })
                .toSorted((first, second) => {
                    return first.layout.y - second.layout.y || first.layout.x - second.layout.x;
                }),
        },
        skippedWidgets: getObjectTypedEntries(
            groupArrayBy(
                converted.filter((entry) => !entry.panel),
                (entry) => entry.type,
            ),
        ).map(
            ([
                type,
                entries,
            ]) => {
                return {
                    type,
                    count: entries.length,
                };
            },
        ),
        skippedMetricCount: converted.reduce((sum, entry) => sum + entry.skippedMetricCount, 0),
    };
}
