import {destroyChart, drawChart, readChartTheme} from '@agent-storm/core/charts';
import {defineAppElement, formatLocalTime, type HourCycle} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {css, html, nothing, onDomRendered} from 'element-vir';
import {viraThemeByKeys} from 'vira';

/** Plan windows' used percents over time, one line each, from 0 to 100. */
export const VirAiChatPlanUsageChart = defineAppElement<{
    lines: ReadonlyArray<
        Readonly<{
            label: string;
            /** Any color a canvas draws, so not a CSS variable. */
            color: string;
            points: ReadonlyArray<
                Readonly<{
                    /** Epoch milliseconds. */
                    at: number;
                    percent: number;
                }>
            >;
        }>
    >;
    /** Epoch milliseconds of the chart's left edge. */
    startAt: number;
    /** Epoch milliseconds of the chart's right edge. */
    endAt: number;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-ai-chat-plan-usage-chart',
    styles: css`
        :host {
            display: block;
            position: relative;
            height: 96px;
        }

        .empty {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            pointer-events: none;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    cleanup({host}) {
        destroyChart(host);
    },
    render({inputs}) {
        return html`
            <canvas
                ${onDomRendered((element) => {
                    const canvas = assertWrap.instanceOf(element, HTMLCanvasElement);
                    if (!canvas.isConnected) {
                        return;
                    }
                    const theme = readChartTheme(canvas);
                    drawChart(canvas, {
                        type: 'line',
                        data: {
                            datasets: inputs.lines.map((line) => {
                                return {
                                    label: line.label,
                                    data: line.points.slice(),
                                    borderColor: line.color,
                                    borderWidth: 2,
                                    borderJoinStyle: 'round',
                                    pointRadius: 0,
                                    pointHoverRadius: 4,
                                    pointHoverBackgroundColor: line.color,
                                    pointHoverBorderColor: theme.colors.surface,
                                    pointHoverBorderWidth: 2,
                                };
                            }),
                        },
                        options: {
                            ...theme.options,
                            parsing: {
                                xAxisKey:
                                    'at' satisfies keyof (typeof inputs.lines)[number]['points'][number],
                                yAxisKey:
                                    'percent' satisfies keyof (typeof inputs.lines)[number]['points'][number],
                            },
                            interaction: {
                                mode: 'nearest',
                                axis: 'xy',
                                intersect: false,
                            },
                            scales: {
                                x: {
                                    type: 'linear',
                                    display: false,
                                    min: inputs.startAt,
                                    max: inputs.endAt,
                                },
                                y: {
                                    ...theme.scale,
                                    min: 0,
                                    max: 100,
                                    border: {
                                        display: false,
                                    },
                                    ticks: {
                                        ...theme.scale.ticks,
                                        stepSize: 50,
                                        callback(value) {
                                            return `${value}%`;
                                        },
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
                                        title(items) {
                                            return items.map((item) => {
                                                return formatLocalTime(item.parsed.x ?? 0, {
                                                    weekday: 'short',
                                                    hour: 'numeric',
                                                    minute: '2-digit',
                                                    hourCycle: inputs.hourCycle,
                                                });
                                            });
                                        },
                                        label(item) {
                                            return `${item.dataset.label || ''} ${Math.round(item.parsed.y ?? 0)}% used`;
                                        },
                                    },
                                },
                            },
                        },
                    });
                })}
            ></canvas>
            ${inputs.lines.some((line) => line.points.length)
                ? nothing
                : html`
                      <span class="empty">No readings in this range yet.</span>
                  `}
        `;
    },
});
