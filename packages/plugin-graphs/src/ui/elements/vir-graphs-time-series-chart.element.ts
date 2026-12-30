import {destroyChart, drawChart, readChartTheme} from '@agent-storm/core/charts';
import {defineAppElement, type HourCycle} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {type Chart, type ChartType, type Plugin, type Scale} from 'chart.js';
import {color} from 'chart.js/helpers';
import {css, html, onDomRendered} from 'element-vir';
import {
    AnnotationShade,
    type AxisDisplay,
    ChartAxis,
    type PanelData,
    type PanelDisplay,
    type Threshold,
    type TimeMarker,
} from '../../graphs-api.js';
import {alignSeries, listTimeTicks} from '../../util/graphs-chart.js';
import {formatPointTime, formatTickTime, metricValueFormatters} from '../../util/graphs-format.js';
import {getPanelSeriesColor} from '../../util/series-display.js';
import {buildLegendOptions} from './graphs-legend.js';

type AnnotationOptions = Readonly<{
    thresholds: ReadonlyArray<Readonly<Threshold>>;
    timeMarkers: ReadonlyArray<Readonly<TimeMarker>>;
    /** For annotations the dashboard gave no color. */
    defaultColor: string;
    labelColor: string;
    /** A canvas `font`. */
    labelFont: string;
}>;

declare module 'chart.js' {
    interface PluginOptionsByType<TType extends ChartType> {
        graphsAnnotations?: (TType extends 'line' ? AnnotationOptions | false : never) | undefined;
    }
}

function toTranslucent({cssColor, alpha}: Readonly<{cssColor: string; alpha: number}>) {
    return color(cssColor).alpha(alpha).rgbString() || cssColor;
}

/** A line or shaded span, in pixels along the scale it marks. */
type AnnotationSpan = Readonly<{
    /** Unset for a band, which only shades. */
    line: number | undefined;
    shade:
        | Readonly<
              [
                  number,
                  number,
              ]
          >
        | undefined;
    label: string | undefined;
    color: string;
}>;

function toAnnotationSpan({
    annotation,
    scale,
    higherEdge,
    lowerEdge,
    defaultColor,
}: Readonly<{
    annotation: Readonly<TimeMarker>;
    scale: Readonly<Scale>;
    /** The pixel edge of the chart area that higher values are toward. */
    higherEdge: number;
    lowerEdge: number;
    defaultColor: string;
}>): AnnotationSpan {
    const at = scale.getPixelForValue(annotation.value);
    const shadeEdges: Readonly<Record<AnnotationShade, number | undefined>> = {
        [AnnotationShade.None]: undefined,
        [AnnotationShade.Higher]: higherEdge,
        [AnnotationShade.Lower]: lowerEdge,
    };
    const shadeEdge = shadeEdges[annotation.shade];
    return {
        line: annotation.endValue == undefined ? at : undefined,
        shade:
            annotation.endValue == undefined
                ? shadeEdge == undefined
                    ? undefined
                    : [
                          at,
                          shadeEdge,
                      ]
                : [
                      at,
                      scale.getPixelForValue(annotation.endValue),
                  ],
        label: annotation.label || undefined,
        color: annotation.color || defaultColor,
    };
}

/** Thresholds run across the chart and time markers run up it. */
const annotationOrientations = {
    horizontal: {
        fill(
            chart: Chart<'line'>,
            [
                from,
                to,
            ]: Readonly<
                [
                    number,
                    number,
                ]
            >,
        ) {
            chart.ctx.fillRect(
                chart.chartArea.left,
                Math.min(from, to),
                chart.chartArea.width,
                Math.abs(to - from),
            );
        },
        line(chart: Chart<'line'>, at: number) {
            chart.ctx.moveTo(chart.chartArea.left, at);
            chart.ctx.lineTo(chart.chartArea.right, at);
        },
        findLabelPoint(chart: Chart<'line'>, at: number) {
            return {
                x: chart.chartArea.left + 4,
                y: at - 4,
            };
        },
    },
    vertical: {
        fill(
            chart: Chart<'line'>,
            [
                from,
                to,
            ]: Readonly<
                [
                    number,
                    number,
                ]
            >,
        ) {
            chart.ctx.fillRect(
                Math.min(from, to),
                chart.chartArea.top,
                Math.abs(to - from),
                chart.chartArea.height,
            );
        },
        line(chart: Chart<'line'>, at: number) {
            chart.ctx.moveTo(at, chart.chartArea.top);
            chart.ctx.lineTo(at, chart.chartArea.bottom);
        },
        findLabelPoint(chart: Chart<'line'>, at: number) {
            return {
                x: at + 4,
                y: chart.chartArea.top + 12,
            };
        },
    },
};

function readAnnotationSpans({
    chart,
    options,
}: Readonly<{
    chart: Chart<'line'>;
    options: AnnotationOptions;
}>): Readonly<Record<keyof typeof annotationOrientations, ReadonlyArray<AnnotationSpan>>> {
    return {
        horizontal: options.thresholds.flatMap((threshold) => {
            const scale = chart.scales[threshold.axis];
            return scale
                ? [
                      toAnnotationSpan({
                          annotation: threshold,
                          scale,
                          higherEdge: chart.chartArea.top,
                          lowerEdge: chart.chartArea.bottom,
                          defaultColor: options.defaultColor,
                      }),
                  ]
                : [];
        }),
        vertical: options.timeMarkers.flatMap((timeMarker) => {
            const scale = chart.scales.x;
            return scale
                ? [
                      toAnnotationSpan({
                          annotation: timeMarker,
                          scale,
                          higherEdge: chart.chartArea.right,
                          lowerEdge: chart.chartArea.left,
                          defaultColor: options.defaultColor,
                      }),
                  ]
                : [];
        }),
    };
}

/** Runs `draw` on each annotation, clipped to the chart area so values off an axis stay off it. */
function drawAnnotations({
    chart,
    options,
    draw,
}: Readonly<{
    chart: Chart<'line'>;
    options: AnnotationOptions;
    draw: (
        params: Readonly<{
            span: AnnotationSpan;
            orientation: (typeof annotationOrientations)[keyof typeof annotationOrientations];
        }>,
    ) => void;
}>) {
    chart.ctx.save();
    chart.ctx.beginPath();
    chart.ctx.rect(
        chart.chartArea.left,
        chart.chartArea.top,
        chart.chartArea.width,
        chart.chartArea.height,
    );
    chart.ctx.clip();
    getObjectTypedEntries(
        readAnnotationSpans({
            chart,
            options,
        }),
    ).forEach(
        ([
            orientation,
            spans,
        ]) => {
            spans.forEach((span) => {
                draw({
                    span,
                    orientation: annotationOrientations[orientation],
                });
            });
        },
    );
    chart.ctx.restore();
}

/** Draws the dashboard's thresholds and time markers: shading under the data, lines over it. */
const annotationPlugin: Plugin<'line', AnnotationOptions> = {
    id: 'graphsAnnotations',
    beforeDatasetsDraw(chart, _args, options) {
        drawAnnotations({
            chart,
            options,
            draw({span, orientation}) {
                if (span.shade) {
                    chart.ctx.fillStyle = toTranslucent({
                        cssColor: span.color,
                        alpha: 0.15,
                    });
                    orientation.fill(chart, span.shade);
                }
            },
        });
    },
    afterDatasetsDraw(chart, _args, options) {
        drawAnnotations({
            chart,
            options,
            draw({span, orientation}) {
                if (span.line != undefined) {
                    chart.ctx.strokeStyle = span.color;
                    chart.ctx.lineWidth = 1;
                    chart.ctx.setLineDash([
                        4,
                        4,
                    ]);
                    chart.ctx.beginPath();
                    orientation.line(chart, span.line);
                    chart.ctx.stroke();
                }
                const labelAt = span.line ?? (span.shade && Math.min(...span.shade));
                if (span.label && labelAt != undefined) {
                    const point = orientation.findLabelPoint(chart, labelAt);
                    chart.ctx.fillStyle = options.labelColor;
                    chart.ctx.font = options.labelFont;
                    chart.ctx.fillText(span.label, point.x, point.y);
                }
            },
        });
    },
};

/** A vertical line through the points the tooltip shows, in the tooltip's border color. */
const crosshairPlugin: Plugin<'line'> = {
    id: 'graphs-crosshair',
    afterDatasetsDraw(chart) {
        const crosshairX = chart.tooltip?.getActiveElements()[0]?.element.x;
        const color = chart.options.plugins?.tooltip?.borderColor;
        if (crosshairX == undefined || !check.isString(color)) {
            return;
        }
        chart.ctx.save();
        chart.ctx.strokeStyle = color;
        chart.ctx.lineWidth = 1;
        chart.ctx.beginPath();
        chart.ctx.moveTo(crosshairX, chart.chartArea.top);
        chart.ctx.lineTo(crosshairX, chart.chartArea.bottom);
        chart.ctx.stroke();
        chart.ctx.restore();
    },
};

const valueAxes: Readonly<
    Record<
        ChartAxis,
        Readonly<{
            position: 'left' | 'right';
            /** Only one axis draws grid lines, so they don't cross. */
            drawsGrid: boolean;
            readDisplay: (display: Readonly<PanelDisplay>) => Readonly<AxisDisplay>;
        }>
    >
> = {
    [ChartAxis.Left]: {
        position: 'left',
        drawsGrid: true,
        readDisplay(display) {
            return display.leftAxis;
        },
    },
    [ChartAxis.Right]: {
        position: 'right',
        drawsGrid: false,
        readDisplay(display) {
            return display.rightAxis;
        },
    },
};

/** A value scale that hides when no series is on it and widens to show its axis' thresholds. */
function buildValueScale({
    axis,
    display,
    theme,
    format,
}: Readonly<{
    axis: ChartAxis;
    display: Readonly<PanelDisplay>;
    theme: Readonly<ReturnType<typeof readChartTheme>>;
    format: (value: number) => string;
}>) {
    const axisDisplay = valueAxes[axis].readDisplay(display);
    const thresholdValues = display.thresholds
        .filter((threshold) => threshold.axis === axis)
        .flatMap((threshold) => {
            return [
                threshold.value,
                threshold.endValue ?? threshold.value,
            ];
        });
    return {
        ...theme.scale,
        type: 'linear',
        position: valueAxes[axis].position,
        display: 'auto',
        stacked: display.isStacked,
        beginAtZero: true,
        min: axisDisplay.min ?? undefined,
        max: axisDisplay.max ?? undefined,
        suggestedMin: thresholdValues.length ? Math.min(...thresholdValues) : undefined,
        suggestedMax: thresholdValues.length ? Math.max(...thresholdValues) : undefined,
        grid: {
            ...theme.scale.grid,
            drawOnChartArea: valueAxes[axis].drawsGrid,
        },
        border: {
            display: false,
        },
        title: {
            display: Boolean(axisDisplay.label),
            text: axisDisplay.label || '',
            color: theme.colors.axis,
            font: theme.scale.ticks.font,
        },
        ticks: {
            ...theme.scale.ticks,
            maxTicksLimit: 5,
            callback(value: string | number) {
                return format(Number(value));
            },
        },
    } as const;
}

export const VirGraphsTimeSeriesChart = defineAppElement<{
    /** Undefined keeps whatever is already drawn, so a reload doesn't blank the chart. */
    data: Readonly<PanelData> | undefined;
    display: Readonly<PanelDisplay>;
    /** Epoch milliseconds of the chart's left edge. */
    startAt: number;
    /** Epoch milliseconds of the chart's right edge. */
    endAt: number;
    isDark: boolean;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-graphs-time-series-chart',
    styles: css`
        :host {
            display: block;
            position: relative;
        }
    `,
    cleanup({host}) {
        destroyChart(host);
    },
    render({inputs}) {
        const data = inputs.data;
        return html`
            <canvas
                ${onDomRendered((element) => {
                    const canvas = assertWrap.instanceOf(element, HTMLCanvasElement);
                    if (!canvas.isConnected || !data) {
                        return;
                    }
                    const theme = readChartTheme(canvas);
                    const format = metricValueFormatters[data.format];
                    drawChart(canvas, {
                        type: 'line',
                        data: {
                            datasets: alignSeries(data.series).map((series, index) => {
                                const seriesColor = getPanelSeriesColor({
                                    color: series.color,
                                    index,
                                    isDark: inputs.isDark,
                                    overflowColor: theme.colors.axis,
                                });
                                return {
                                    label: series.label,
                                    yAxisID: series.axis,
                                    data: series.points,
                                    borderColor: seriesColor,
                                    backgroundColor: inputs.display.isStacked
                                        ? toTranslucent({
                                              cssColor: seriesColor,
                                              alpha: 0.3,
                                          })
                                        : seriesColor,
                                    fill: inputs.display.isStacked ? 'stack' : false,
                                    borderWidth: 2,
                                    borderJoinStyle: 'round',
                                    spanGaps: true,
                                    /** A lone point draws no line, so it needs a dot. */
                                    pointRadius: series.hasMultiplePoints ? 0 : 4,
                                    pointHoverRadius: 4,
                                    pointHoverBorderColor: theme.colors.surface,
                                    pointHoverBorderWidth: 2,
                                };
                            }),
                        },
                        options: {
                            ...theme.options,
                            /** Chart.js can use the sorted coordinates from `alignSeries` as-is. */
                            parsing: false,
                            interaction: {
                                mode: 'index',
                                axis: 'x',
                                intersect: false,
                            },
                            scales: {
                                x: {
                                    ...theme.scale,
                                    type: 'linear',
                                    min: inputs.startAt,
                                    max: inputs.endAt,
                                    grid: {
                                        display: false,
                                    },
                                    afterBuildTicks(scale) {
                                        scale.ticks = listTimeTicks({
                                            startAt: inputs.startAt,
                                            endAt: inputs.endAt,
                                        }).map((value) => {
                                            return {
                                                value,
                                            };
                                        });
                                    },
                                    ticks: {
                                        ...theme.scale.ticks,
                                        maxRotation: 0,
                                        callback(value) {
                                            return formatTickTime({
                                                at: Number(value),
                                                rangeMs: inputs.endAt - inputs.startAt,
                                                hourCycle: inputs.hourCycle,
                                            });
                                        },
                                    },
                                },
                                [ChartAxis.Left]: buildValueScale({
                                    axis: ChartAxis.Left,
                                    display: inputs.display,
                                    theme,
                                    format,
                                }),
                                [ChartAxis.Right]: buildValueScale({
                                    axis: ChartAxis.Right,
                                    display: inputs.display,
                                    theme,
                                    format,
                                }),
                            },
                            plugins: {
                                legend: buildLegendOptions({
                                    legendPosition: inputs.display.legendPosition,
                                    isShown: data.series.length > 1,
                                    theme,
                                }),
                                tooltip: {
                                    ...theme.tooltip,
                                    callbacks: {
                                        title(items) {
                                            return items.slice(0, 1).map((item) => {
                                                return formatPointTime({
                                                    at: item.parsed.x ?? 0,
                                                    periodSeconds: data.periodSeconds,
                                                    hourCycle: inputs.hourCycle,
                                                });
                                            });
                                        },
                                        label(item) {
                                            return `${item.dataset.label || ''}: ${format(item.parsed.y ?? 0)}`;
                                        },
                                    },
                                },
                                graphsAnnotations:
                                    inputs.display.thresholds.length ||
                                    inputs.display.timeMarkers.length
                                        ? {
                                              thresholds: inputs.display.thresholds,
                                              timeMarkers: inputs.display.timeMarkers,
                                              defaultColor: theme.colors.axis,
                                              labelColor: theme.colors.axis,
                                              labelFont: `${theme.scale.ticks.font.size}px ${theme.scale.ticks.font.family}`,
                                          }
                                        : false,
                            },
                        },
                        plugins: [
                            annotationPlugin,
                            crosshairPlugin,
                        ],
                    });
                })}
            ></canvas>
        `;
    },
});
