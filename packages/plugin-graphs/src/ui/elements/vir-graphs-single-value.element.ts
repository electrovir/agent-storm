import {defineAppElement} from '@agent-storm/core/frontend';
import {css, html, nothing} from 'element-vir';
import {type PanelData} from '../../graphs-api.js';
import {metricValueFormatters} from '../../util/graphs-format.js';
import {listLatestValues, seriesOverflowCssColor} from '../../util/series-display.js';
import {VirGraphsSeriesLabel} from './vir-graphs-series-label.element.js';

/** Each series' latest value, written large under its name. */
export const VirGraphsSingleValue = defineAppElement<{
    data: Readonly<PanelData> | undefined;
    isDark: boolean;
}>()({
    tagName: 'vir-graphs-single-value',
    styles: css`
        :host {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
            align-content: center;
            gap: 12px 24px;
            overflow: auto;
        }

        .entry {
            display: flex;
            flex-direction: column;
            gap: 4px;
            min-width: 0;
        }

        .value {
            font-size: 28px;
            font-weight: 600;
            font-variant-numeric: tabular-nums;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
    `,
    render({inputs}) {
        if (!inputs.data) {
            return nothing;
        }
        const format = metricValueFormatters[inputs.data.format];
        return listLatestValues({
            series: inputs.data.series,
            isDark: inputs.isDark,
            overflowColor: seriesOverflowCssColor,
        }).map((entry) => {
            return html`
                <div class="entry">
                    <${VirGraphsSeriesLabel.assign({
                        label: entry.label,
                        color: entry.color,
                    })}></${VirGraphsSeriesLabel}>
                    <span class="value">
                        ${entry.value == undefined ? '–' : format(entry.value)}
                    </span>
                </div>
            `;
        });
    },
});
