import {type PluginCallRequest} from '@agent-storm/common';
import {defineAppElement, type HourCycle} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, omitObjectKeys} from '@augment-vir/common';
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
    type graphsApi,
    type PanelData,
    type PanelDisplay,
    PanelView,
} from '../../graphs-api.js';
import {graphsClient} from '../../util/graphs-client.js';
import {VirGraphsArcChart} from './vir-graphs-arc-chart.element.js';
import {VirGraphsBarChart} from './vir-graphs-bar-chart.element.js';
import {VirGraphsSeriesTable} from './vir-graphs-series-table.element.js';
import {VirGraphsSingleValue} from './vir-graphs-single-value.element.js';
import {VirGraphsTimeSeriesChart} from './vir-graphs-time-series-chart.element.js';

const panelPresentationFields = [
    'title',
    'layout',
    'display',
] as const satisfies ReadonlyArray<keyof DataPanel>;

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
            <${VirGraphsTimeSeriesChart.assign({
                data,
                display,
                startAt,
                endAt,
                isDark,
                hourCycle,
            })}></${VirGraphsTimeSeriesChart}>
        `;
    },
    [PanelView.Bar]({data, display, isDark}) {
        return html`
            <${VirGraphsBarChart.assign({
                data,
                display,
                isDark,
            })}></${VirGraphsBarChart}>
        `;
    },
    [PanelView.Pie]({data, display, isDark}) {
        return html`
            <${VirGraphsArcChart.assign({
                data,
                display,
                view: PanelView.Pie,
                isDark,
            })}></${VirGraphsArcChart}>
        `;
    },
    [PanelView.Gauge]({data, display, isDark}) {
        return html`
            <${VirGraphsArcChart.assign({
                data,
                display,
                view: PanelView.Gauge,
                isDark,
            })}></${VirGraphsArcChart}>
        `;
    },
    [PanelView.SingleValue]({data, isDark}) {
        return html`
            <${VirGraphsSingleValue.assign({
                data,
                isDark,
            })}></${VirGraphsSingleValue}>
        `;
    },
    [PanelView.Table]({data, display, isDark}) {
        return html`
            <${VirGraphsSeriesTable.assign({
                data,
                display,
                isDark,
            })}></${VirGraphsSeriesTable}>
        `;
    },
};

/**
 * A titled panel that reads its data and draws it in the panel's view, filling its grid cell. It
 * doesn't show its own load errors: it reports them through `loadResult` for its dashboard to
 * show.
 */
export const VirGraphsPanel = defineAppElement<{
    panel: Readonly<DataPanel>;
    /** Epoch milliseconds. */
    startAt: number;
    /** Epoch milliseconds. Changing it reloads the panel's data. */
    endAt: number;
    isDark: boolean;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-graphs-panel',
    events: {
        editClick: defineElementEvent<void>(),
        removeClick: defineElementEvent<void>(),
        /** Reports the current load's error message, or undefined once it succeeds. */
        loadResult: defineElementEvent<string | undefined>(),
    },
    state({dispatch, events, host}) {
        const data = asyncProp<PanelData, PluginCallRequest<typeof graphsApi, 'readPanelData'>>({
            equalityCheck(first, second) {
                if ('panel' in first && 'panel' in second) {
                    return (
                        first.startAt === second.startAt &&
                        first.endAt === second.endAt &&
                        (first.panel === second.panel ||
                            check.deepEquals(
                                omitObjectKeys<DataPanel, (typeof panelPresentationFields)[number]>(
                                    first.panel,
                                    panelPresentationFields,
                                ),
                                omitObjectKeys<DataPanel, (typeof panelPresentationFields)[number]>(
                                    second.panel,
                                    panelPresentationFields,
                                ),
                            ))
                    );
                }
                return check.deepEquals(first, second);
            },
            async updateCallback(request) {
                function reportLoadResult(errorMessage?: string | undefined) {
                    if (
                        host.isConnected &&
                        host.instanceState.data === data &&
                        data.lastParams === request
                    ) {
                        dispatch(
                            new events.loadResult({
                                detail: errorMessage,
                            }),
                        );
                    }
                }

                try {
                    const result = await graphsClient.call('readPanelData', request);
                    reportLoadResult();
                    return result;
                } catch (error) {
                    reportLoadResult(extractErrorMessage(error));
                    throw error;
                }
            },
        });
        return {
            data,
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
