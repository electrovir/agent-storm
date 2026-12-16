import {type PluginCallRequest} from '@agent-storm/common';
import {defineAppElement, type HourCycle} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {createFullDateInUserTimezone} from 'date-vir';
import {
    asyncProp,
    css,
    defineElementEvent,
    html,
    type HtmlInterpolation,
    listen,
    nothing,
} from 'element-vir';
import {
    LucidePencilIcon,
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraRelativeTime,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    type DataPanel,
    type metricsApi,
    type PanelData,
    type PanelDisplay,
    PanelView,
} from '../../metrics-api.js';
import {metricsClient} from '../../util/metrics-client.js';
import {VirMetricsArcChart} from './vir-metrics-arc-chart.element.js';
import {VirMetricsBarChart} from './vir-metrics-bar-chart.element.js';
import {VirMetricsSeriesTable} from './vir-metrics-series-table.element.js';
import {VirMetricsSingleValue} from './vir-metrics-single-value.element.js';
import {VirMetricsTimeSeriesChart} from './vir-metrics-time-series-chart.element.js';

const panelViews: Readonly<
    Record<
        PanelView,
        (
            params: Readonly<{
                /** Undefined while the first data loads. */
                data: Readonly<PanelData> | undefined;
                display: Readonly<PanelDisplay>;
                startAt: number;
                endAt: number;
                isDark: boolean;
                hourCycle: HourCycle | undefined;
            }>,
        ) => HtmlInterpolation
    >
> = {
    [PanelView.TimeSeries]({data, display, startAt, endAt, isDark, hourCycle}) {
        return html`
            <${VirMetricsTimeSeriesChart.assign({
                data,
                display,
                startAt,
                endAt,
                isDark,
                hourCycle,
            })}></${VirMetricsTimeSeriesChart}>
        `;
    },
    [PanelView.Bar]({data, display, isDark}) {
        return html`
            <${VirMetricsBarChart.assign({
                data,
                display,
                isDark,
            })}></${VirMetricsBarChart}>
        `;
    },
    [PanelView.Pie]({data, display, isDark}) {
        return html`
            <${VirMetricsArcChart.assign({
                data,
                display,
                view: PanelView.Pie,
                isDark,
            })}></${VirMetricsArcChart}>
        `;
    },
    [PanelView.Gauge]({data, display, isDark}) {
        return html`
            <${VirMetricsArcChart.assign({
                data,
                display,
                view: PanelView.Gauge,
                isDark,
            })}></${VirMetricsArcChart}>
        `;
    },
    [PanelView.SingleValue]({data, isDark}) {
        return html`
            <${VirMetricsSingleValue.assign({
                data,
                isDark,
            })}></${VirMetricsSingleValue}>
        `;
    },
    [PanelView.Table]({data, display, isDark}) {
        return html`
            <${VirMetricsSeriesTable.assign({
                data,
                display,
                isDark,
            })}></${VirMetricsSeriesTable}>
        `;
    },
};

/**
 * A titled panel that reads its data and draws it in the panel's view, filling its grid cell. It
 * doesn't show its own load errors: it reports them through `loadResult` for its dashboard to
 * show.
 */
export const VirMetricsPanel = defineAppElement<{
    panel: Readonly<DataPanel>;
    /** Epoch milliseconds. */
    startAt: number;
    /** Epoch milliseconds. Changing it reloads the panel's data. */
    endAt: number;
    isDark: boolean;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-metrics-panel',
    events: {
        editClick: defineElementEvent<void>(),
        removeClick: defineElementEvent<void>(),
        /** Fires after each data load: the error's message, or undefined once a load works. */
        loadResult: defineElementEvent<string | undefined>(),
    },
    state({dispatch, events}) {
        return {
            data: asyncProp({
                async updateCallback(
                    request: PluginCallRequest<typeof metricsApi, 'readPanelData'>,
                ) {
                    try {
                        const data = await metricsClient.call('readPanelData', request);
                        dispatch(
                            new events.loadResult({
                                detail: undefined,
                            }),
                        );
                        return data;
                    } catch (error) {
                        dispatch(
                            new events.loadResult({
                                detail: extractErrorMessage(error),
                            }),
                        );
                        throw error;
                    }
                },
            }),
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 4px;
            min-width: 0;
            min-height: 0;
            box-sizing: border-box;
            overflow: hidden;
            padding: 8px 12px 12px;
            border-radius: 8px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
        }

        .header {
            display: flex;
            align-items: center;
            gap: 4px;
            min-height: 28px;

            & h3 {
                flex-grow: 1;
                margin: 0;
                font-size: 14px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
        }

        @media (hover: hover) {
            .header ${ViraButton} {
                opacity: 0;
            }

            :host(:hover) .header ${ViraButton}, .header ${ViraButton}:focus-within {
                opacity: 1;
            }
        }

        .chart {
            position: relative;
            flex-grow: 1;
            min-height: 0;

            & > * {
                position: absolute;
                inset: 0;
            }
        }

        .overlay {
            display: flex;
            align-items: center;
            justify-content: center;
            pointer-events: none;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .muted {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    render({inputs, state, dispatch, events}) {
        state.data.update({
            panel: inputs.panel,
            startAt: inputs.startAt,
            endAt: inputs.endAt,
        });
        const data = state.data.isResolved() ? state.data.value : state.data.lastResolvedValue;
        const overlayText = data
            ? data.series.some((entry) => entry.points.length)
                ? undefined
                : 'No data in this range.'
            : 'Loading…';

        return html`
            <div class="header">
                <h3>${inputs.panel.title}</h3>
                <${ViraButton.assign({
                    icon: LucidePencilIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    ${tooltip('Edit chart')}
                    ${listen('click', () => {
                        dispatch(
                            new events.editClick({
                                detail: undefined,
                            }),
                        );
                    })}
                ></${ViraButton}>
                <${ViraButton.assign({
                    icon: LucideTrashIcon,
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    ${tooltip('Remove chart')}
                    ${listen('click', () => {
                        dispatch(
                            new events.removeClick({
                                detail: undefined,
                            }),
                        );
                    })}
                ></${ViraButton}>
            </div>
            <div class="chart">
                ${panelViews[inputs.panel.display.view]({
                    data,
                    display: inputs.panel.display,
                    startAt: inputs.startAt,
                    endAt: inputs.endAt,
                    isDark: inputs.isDark,
                    hourCycle: inputs.hourCycle,
                })}
                ${overlayText
                    ? html`
                          <span class="overlay">${overlayText}</span>
                      `
                    : nothing}
            </div>
            ${data?.dataRefreshedAt
                ? html`
                      <span class="muted">
                          Reported up to
                          <${ViraRelativeTime.assign({
                              time: createFullDateInUserTimezone(data.dataRefreshedAt),
                          })}></${ViraRelativeTime}>
                      </span>
                  `
                : nothing}
        `;
    },
});
