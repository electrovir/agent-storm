import {destroyChart, drawChart, readChartTheme} from '@agent-storm/core/charts';
import {defineAppElement} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {type SetRequiredAndNotNull} from '@augment-vir/common';
import {type ChartConfiguration} from 'chart.js';
import {css, html, nothing, onDomRendered} from 'element-vir';
import {type PanelData, type PanelDisplay, PanelView} from '../../metrics-api.js';
import {metricValueFormatters} from '../../util/metrics-format.js';
import {listLatestValues, seriesOverflowCssColor} from '../../util/series-display.js';
import {buildLegendOptions} from './metrics-legend.js';
import {VirMetricsSeriesLabel} from './vir-metrics-series-label.element.js';

/** The views drawn as rings. */
type ArcView = PanelView.Pie | PanelView.Gauge;

const arcCharts: Readonly<
    Record<
        ArcView,
        Readonly<{
            buildConfig: (
                params: Readonly<{
                    latestValues: ReturnType<typeof listLatestValues>;
                    display: Readonly<PanelDisplay>;
                    theme: Readonly<ReturnType<typeof readChartTheme>>;
                    format: (value: number) => string;
                }>,
            ) => SetRequiredAndNotNull<ChartConfiguration<'doughnut'>, 'options'>;
            /** Writes each value under the chart, for charts that don't show them. */
            listsValues: boolean;
        }>
    >
> = {
    [PanelView.Pie]: {
        buildConfig({latestValues, display, theme, format}) {
            return {
                type: 'doughnut',
                data: {
                    labels: latestValues.map((entry) => entry.label),
                    datasets: [
                        {
                            data: latestValues.map((entry) => entry.value ?? 0),
                            backgroundColor: latestValues.map((entry) => entry.color),
                            borderColor: theme.colors.surface,
                            borderWidth: 2,
                        },
                    ],
                },
                options: {
                    ...theme.options,
                    cutout: 0,
                    plugins: {
                        legend: buildLegendOptions({
                            legendPosition: display.legendPosition,
                            isShown: true,
                            theme,
                        }),
                        tooltip: {
                            ...theme.tooltip,
                            callbacks: {
                                label(item) {
                                    return `${item.label}: ${format(item.parsed)}`;
                                },
                            },
                        },
                    },
                },
            };
        },
        listsValues: false,
    },
    [PanelView.Gauge]: {
        buildConfig({latestValues, display, theme}) {
            const min = display.leftAxis.min ?? 0;
            const max =
                display.leftAxis.max ??
                Math.max(min + 1, ...latestValues.map((entry) => entry.value ?? min));
            return {
                type: 'doughnut',
                data: {
                    datasets: latestValues.map((entry) => {
                        const filled = Math.min(Math.max((entry.value ?? min) - min, 0), max - min);
                        return {
                            label: entry.label,
                            data: [
                                filled,
                                max - min - filled,
                            ],
                            backgroundColor: [
                                entry.color,
                                theme.colors.grid,
                            ],
                            borderWidth: 0,
                        };
                    }),
                },
                options: {
                    ...theme.options,
                    circumference: 180,
                    rotation: -90,
                    cutout: '55%',
                    plugins: {
                        legend: {
                            display: false,
                        },
                        tooltip: {
                            enabled: false,
                        },
                    },
                },
            };
        },
        listsValues: true,
    },
};

/** Each series' latest value as a slice of a pie, or as a half ring filled across a range. */
export const VirMetricsArcChart = defineAppElement<{
    /** Undefined keeps whatever is already drawn, so a reload doesn't blank the chart. */
    data: Readonly<PanelData> | undefined;
    display: Readonly<PanelDisplay>;
    view: ArcView;
    isDark: boolean;
}>()({
    tagName: 'vir-metrics-arc-chart',
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .chart {
            position: relative;
            flex-grow: 1;
            min-height: 0;
        }

        .values {
            display: flex;
            flex-wrap: wrap;
            justify-content: center;
            gap: 4px 16px;
        }

        .value {
            display: flex;
            align-items: baseline;
            gap: 6px;
            min-width: 0;

            & strong {
                font-variant-numeric: tabular-nums;
            }
        }
    `,
    cleanup({host}) {
        destroyChart(host);
    },
    render({inputs}) {
        const data = inputs.data;
        const arcChart = arcCharts[inputs.view];
        const format = data && metricValueFormatters[data.format];
        return html`
            <div class="chart">
                <canvas
                    ${onDomRendered((element) => {
                        const canvas = assertWrap.instanceOf(element, HTMLCanvasElement);
                        if (!canvas.isConnected || !data || !format) {
                            return;
                        }
                        const theme = readChartTheme(canvas);
                        drawChart(
                            canvas,
                            arcChart.buildConfig({
                                latestValues: listLatestValues({
                                    series: data.series,
                                    isDark: inputs.isDark,
                                    overflowColor: theme.colors.axis,
                                }),
                                display: inputs.display,
                                theme,
                                format,
                            }),
                        );
                    })}
                ></canvas>
            </div>
            ${arcChart.listsValues && data && format
                ? html`
                      <div class="values">
                          ${listLatestValues({
                              series: data.series,
                              isDark: inputs.isDark,
                              overflowColor: seriesOverflowCssColor,
                          }).map((entry) => {
                              return html`
                                  <span class="value">
                                      <${VirMetricsSeriesLabel.assign({
                                          label: entry.label,
                                          color: entry.color,
                                      })}></${VirMetricsSeriesLabel}>
                                      <strong>
                                          ${entry.value == undefined ? '–' : format(entry.value)}
                                      </strong>
                                  </span>
                              `;
                          })}
                      </div>
                  `
                : nothing}
        `;
    },
});
