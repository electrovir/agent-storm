import {defineAppElement} from '@agent-storm/core/frontend';
import {css, html, unsafeCSS} from 'element-vir';
import {viraThemeByKeys} from 'vira';

/** A series' name beside a dot of the color it's drawn in, cut short to fit. */
export const VirMetricsSeriesLabel = defineAppElement<{
    label: string;
    /** A CSS color. */
    color: string;
}>()({
    tagName: 'vir-metrics-series-label',
    styles: css`
        :host {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .dot {
            flex-shrink: 0;
            width: 8px;
            height: 8px;
            border-radius: 50%;
        }

        .label {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
    `,
    render({inputs}) {
        return html`
            <span
                class="dot"
                style=${css`
                    background-color: ${unsafeCSS(inputs.color)};
                `}
            ></span>
            <span class="label">${inputs.label}</span>
        `;
    },
});
