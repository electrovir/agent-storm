import {destroyChart, drawChart, readChartTheme} from '@agent-storm/core/charts';
import {defineAppElement} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {Chart} from 'chart.js';
import {css, html, onDomRendered} from 'element-vir';

/** One stacked layer of a bar chart: a value for each column. */
export type BarChartSeries = Readonly<{
    label: string;
    color: string;
    values: ReadonlyArray<number>;
    /**
     * A second layer stacked right on top of `values`, filled with diagonal dashes of `color`. It
     * shares the series' legend entry instead of getting its own.
     */
    stripedPart?:
        | Readonly<{
              label: string;
              values: ReadonlyArray<number>;
          }>
        | undefined;
}>;

/** A fill of diagonal dashed stripes in `color`, drawn at the screen's resolution. */
function createStripePattern({
    canvas,
    color,
    pixelRatio,
}: Readonly<{
    canvas: HTMLCanvasElement;
    color: string;
    pixelRatio: number;
}>) {
    const tileSize = 8;
    const tile = globalThis.document.createElement('canvas');
    tile.width = tileSize * pixelRatio;
    tile.height = tileSize * pixelRatio;
    const tileContext = assertWrap.isDefined(tile.getContext('2d'));
    tileContext.scale(pixelRatio, pixelRatio);
    tileContext.strokeStyle = color;
    tileContext.lineWidth = 1.5;
    tileContext.lineCap = 'round';
    tileContext.beginPath();
    /** Centered in the tile, so neighboring tiles' dashes line up into stripes with even gaps. */
    tileContext.moveTo(tileSize / 4, (tileSize * 3) / 4);
    tileContext.lineTo((tileSize * 3) / 4, tileSize / 4);
    tileContext.stroke();
    const pattern = assertWrap.isDefined(canvas.getContext('2d')?.createPattern(tile, 'repeat'));
    pattern.setTransform(new DOMMatrix().scale(1 / pixelRatio));
    return pattern;
}

/** Height of the bars' area alone, the same in every bar chart however tall its legend wraps. */
const defaultPlotHeight = 200;

/**
 * About what the axes take below the bars, so a chart starts near its final height instead of
 * jumping once it measures itself.
 */
const initialAxesHeight = 20;

/**
 * Stacked bars, one column per label, with a tooltip listing each series' value in the hovered
 * column. Series stack bottom to top in their given order.
 */
export const VirUsageBarChart = defineAppElement<{
    columnLabels: ReadonlyArray<string>;
    series: ReadonlyArray<BarChartSeries>;
    formatValue: (value: number) => string;
    /** A legend entry, with a striped swatch, standing for every series' `stripedPart`. */
    stripedLabel?: string | undefined;
    /** Pixel height of the bars' area alone. Defaults to the height every other bar chart uses. */
    plotHeight?: number | undefined;
    /**
     * The value axis reaches at least this high, so charts given the same value share one scale.
     * Defaults to fitting this chart's own bars.
     */
    valueAxisMax?: number | undefined;
}>()({
    tagName: 'vir-usage-bar-chart',
    styles: css`
        :host {
            display: block;
            position: relative;
        }
    `,
    cleanup({host}) {
        destroyChart(host);
    },
    render({inputs, host}) {
        if (!host.style.height) {
            host.style.height = `${(inputs.plotHeight ?? defaultPlotHeight) + initialAxesHeight}px`;
        }
        return html`
            <canvas
                ${onDomRendered((element) => {
                    const canvas = assertWrap.instanceOf(element, HTMLCanvasElement);
                    if (!canvas.isConnected) {
                        return;
                    }
                    const theme = readChartTheme(canvas);
                    const stripePatterns = new Map<
                        string,
                        Readonly<{pixelRatio: number; pattern: CanvasPattern}>
                    >();
                    function getStripePattern(color: string) {
                        const pixelRatio = globalThis.devicePixelRatio || 1;
                        const cached = stripePatterns.get(color);
                        if (cached?.pixelRatio === pixelRatio) {
                            return cached.pattern;
                        }
                        const pattern = createStripePattern({
                            canvas,
                            color,
                            pixelRatio,
                        });
                        stripePatterns.set(color, {
                            pixelRatio,
                            pattern,
                        });
                        return pattern;
                    }
                    const layers = inputs.series.flatMap((series, seriesIndex) => {
                        return [
                            {
                                seriesIndex,
                                series,
                                striped: undefined,
                            },
                            ...(series.stripedPart
                                ? [
                                      {
                                          seriesIndex,
                                          series,
                                          striped: series.stripedPart,
                                      },
                                  ]
                                : []),
                        ];
                    });
                    drawChart(canvas, {
                        type: 'bar',
                        data: {
                            labels: [...inputs.columnLabels],
                            datasets: layers.map(({series, striped}) => {
                                return {
                                    label: striped?.label || series.label,
                                    data: [...(striped?.values ?? series.values)],
                                    backgroundColor: striped
                                        ? getStripePattern(series.color)
                                        : series.color,
                                    borderColor: series.color,
                                    borderWidth: striped ? 1 : 0,
                                    borderRadius: 4,
                                    maxBarThickness: 24,
                                };
                            }),
                        },
                        options: {
                            ...theme.options,
                            interaction: {
                                mode: 'index',
                                intersect: false,
                            },
                            scales: {
                                x: {
                                    ...theme.scale,
                                    stacked: true,
                                    grid: {
                                        display: false,
                                    },
                                    ticks: {
                                        ...theme.scale.ticks,
                                        maxRotation: 0,
                                        autoSkipPadding: 16,
                                    },
                                },
                                y: {
                                    ...theme.scale,
                                    stacked: true,
                                    beginAtZero: true,
                                    suggestedMax: inputs.valueAxisMax,
                                    border: {
                                        display: false,
                                    },
                                    ticks: {
                                        ...theme.scale.ticks,
                                        maxTicksLimit: 5,
                                        callback(value) {
                                            return inputs.formatValue(Number(value));
                                        },
                                    },
                                },
                            },
                            plugins: {
                                legend: {
                                    display: inputs.series.length > 1 || !!inputs.stripedLabel,
                                    position: 'bottom',
                                    align: 'start',
                                    labels: {
                                        color: theme.colors.legend,
                                        font: theme.scale.ticks.font,
                                        boxWidth: 10,
                                        boxHeight: 10,
                                        generateLabels(chart) {
                                            return [
                                                ...Chart.defaults.plugins.legend.labels
                                                    .generateLabels(chart)
                                                    .filter((item) => {
                                                        return (
                                                            item.datasetIndex == undefined ||
                                                            !layers[item.datasetIndex]?.striped
                                                        );
                                                    }),
                                                ...(inputs.stripedLabel
                                                    ? [
                                                          {
                                                              text: inputs.stripedLabel,
                                                              fillStyle: getStripePattern(
                                                                  theme.colors.legend,
                                                              ),
                                                              strokeStyle: theme.colors.legend,
                                                              fontColor: theme.colors.legend,
                                                              lineWidth: 1,
                                                              hidden: !layers.some(
                                                                  (layer, layerIndex) => {
                                                                      return (
                                                                          !!layer.striped &&
                                                                          chart.isDatasetVisible(
                                                                              layerIndex,
                                                                          )
                                                                      );
                                                                  },
                                                              ),
                                                          },
                                                      ]
                                                    : []),
                                            ];
                                        },
                                    },
                                    /**
                                     * Shows only the clicked entry's layers, or every layer again
                                     * when they were already the only ones shown.
                                     */
                                    onClick(event, item, legend) {
                                        /** The striped entry picks every series' striped layer. */
                                        function isPicked(layer: (typeof layers)[number]) {
                                            return item.datasetIndex == undefined
                                                ? !!layer.striped
                                                : layer.seriesIndex ===
                                                      layers[item.datasetIndex]?.seriesIndex;
                                        }
                                        const isFocused = layers.every((layer, layerIndex) => {
                                            return (
                                                legend.chart.isDatasetVisible(layerIndex) ===
                                                isPicked(layer)
                                            );
                                        });
                                        layers.forEach((layer, layerIndex) => {
                                            legend.chart.setDatasetVisibility(
                                                layerIndex,
                                                isFocused || isPicked(layer),
                                            );
                                        });
                                        legend.chart.update();
                                    },
                                },
                                tooltip: {
                                    ...theme.tooltip,
                                    /** Also hides values too small to show as anything but zero. */
                                    filter(item) {
                                        return (
                                            inputs.formatValue(item.parsed.y ?? 0) !==
                                            inputs.formatValue(0)
                                        );
                                    },
                                    callbacks: {
                                        label(item) {
                                            return `${item.dataset.label || ''}: ${inputs.formatValue(item.parsed.y ?? 0)}`;
                                        },
                                        footer(items) {
                                            return inputs.series.length > 1
                                                ? `Total: ${inputs.formatValue(
                                                      items.reduce(
                                                          (sum, item) => sum + (item.parsed.y ?? 0),
                                                          0,
                                                      ),
                                                  )}`
                                                : '';
                                        },
                                    },
                                },
                            },
                        },
                        plugins: [
                            {
                                id: 'fixedPlotHeight',
                                /**
                                 * The legend draws inside the canvas, so the host grows by whatever
                                 * the legend and axes take to keep the bars at `plotHeight`.
                                 */
                                afterLayout(chart) {
                                    const height = `${(inputs.plotHeight ?? defaultPlotHeight) + chart.height - chart.chartArea.height}px`;
                                    if (host.style.height !== height) {
                                        host.style.height = height;
                                    }
                                },
                            },
                        ],
                    });
                })}
            ></canvas>
        `;
    },
});
