import {defineAppElement} from '@agent-storm/core/frontend';
import {css, html, nothing} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {type PanelData, type PanelDisplay} from '../../metrics-api.js';
import {metricValueFormatters} from '../../util/metrics-format.js';
import {getPanelSeriesColor, seriesOverflowCssColor} from '../../util/series-display.js';
import {seriesSummaries} from '../../util/series-values.js';
import {VirMetricsSeriesLabel} from './vir-metrics-series-label.element.js';

/** A row for each series with the display's summaries of its points as columns. */
export const VirMetricsSeriesTable = defineAppElement<{
    data: Readonly<PanelData> | undefined;
    display: Readonly<PanelDisplay>;
    isDark: boolean;
}>()({
    tagName: 'vir-metrics-series-table',
    styles: css`
        :host {
            display: block;
            overflow: auto;
        }

        table {
            width: 100%;
            border-collapse: collapse;
            font-size: 13px;
        }

        th,
        td {
            padding: 4px 8px;
            text-align: right;
            white-space: nowrap;
            font-variant-numeric: tabular-nums;
            border-bottom: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

            &:first-child {
                width: 100%;
                max-width: 0;
                text-align: left;
            }
        }

        th {
            position: sticky;
            top: 0;
            font-size: 12px;
            font-weight: 600;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            background-color: ${viraThemeByKeys.grey.foreground.body.background.value};
        }
    `,
    render({inputs}) {
        if (!inputs.data) {
            return nothing;
        }
        const format = metricValueFormatters[inputs.data.format];
        return html`
            <table>
                <thead>
                    <tr>
                        <th>Series</th>
                        ${inputs.display.summaries.map((summary) => {
                            return html`
                                <th>${seriesSummaries[summary].label}</th>
                            `;
                        })}
                    </tr>
                </thead>
                <tbody>
                    ${inputs.data.series.map((entry, index) => {
                        const values = entry.points.map((point) => point.value);
                        return html`
                            <tr>
                                <td>
                                    <${VirMetricsSeriesLabel.assign({
                                        label: entry.label,
                                        color: getPanelSeriesColor({
                                            color: entry.color,
                                            index,
                                            isDark: inputs.isDark,
                                            overflowColor: seriesOverflowCssColor,
                                        }),
                                    })}></${VirMetricsSeriesLabel}>
                                </td>
                                ${inputs.display.summaries.map((summary) => {
                                    const value = seriesSummaries[summary].calculate(values);
                                    return html`
                                        <td>${value == undefined ? '–' : format(value)}</td>
                                    `;
                                })}
                            </tr>
                        `;
                    })}
                </tbody>
            </table>
        `;
    },
});
