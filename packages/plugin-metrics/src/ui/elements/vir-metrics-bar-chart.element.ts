import {destroyChart, drawChart, readChartTheme} from '@agent-storm/core/charts';
import {defineAppElement} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {css, html, onDomRendered} from 'element-vir';
import {type PanelData, type PanelDisplay} from '../../metrics-api.js';
import {metricValueFormatters} from '../../util/metrics-format.js';
import {listLatestValues} from '../../util/series-display.js';

/** A horizontal bar of each series' latest value, on the left axis' range. */
export const VirMetricsBarChart = defineAppElement<{
    /** Undefined keeps whatever is already drawn, so a reload doesn't blank the chart. */
    data: Readonly<PanelData> | undefined;
    display: Readonly<PanelDisplay>;
    isDark: boolean;
}>()({
    tagName: 'vir-metrics-bar-chart',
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
                    const latestValues = listLatestValues({
                        series: data.series,
                        isDark: inputs.isDark,
                        overflowColor: theme.colors.axis,
                    });
                    drawChart(canvas, {
                        type: 'bar',
                        data: {
                            labels: latestValues.map((entry) => entry.label),
                            datasets: [
                                {
                                    data: latestValues.map((entry) => entry.value ?? null),
                                    backgroundColor: latestValues.map((entry) => entry.color),
                                    borderRadius: 4,
                                    maxBarThickness: 24,
                                },
                            ],
                        },
                        options: {
                            ...theme.options,
                            indexAxis: 'y',
                            scales: {
                                x: {
                                    ...theme.scale,
                                    type: 'linear',
                                    beginAtZero: true,
                                    min: inputs.display.leftAxis.min ?? undefined,
                                    max: inputs.display.leftAxis.max ?? undefined,
                                    border: {
                                        display: false,
                                    },
                                    ticks: {
                                        ...theme.scale.ticks,
                                        maxTicksLimit: 5,
                                        callback(value) {
                                            return format(Number(value));
                                        },
                                    },
                                },
                                y: {
                                    ...theme.scale,
                                    grid: {
                                        display: false,
                                    },
                                },
                            },
                            plugins: {
                                legend: {
                                    display: false,
                                },
                                tooltip: {
                                    ...theme.tooltip,
                                    callbacks: {
                                        label(item) {
                                            return format(item.parsed.x ?? 0);
                                        },
                                    },
                                },
                            },
                        },
                    });
                })}
            ></canvas>
        `;
    },
});
