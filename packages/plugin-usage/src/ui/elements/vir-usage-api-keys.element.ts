import {defineAppElement} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {css, html} from 'element-vir';
import {type AuthMethodInfo, type DailyUsage} from '../../usage-api.js';
import {
    findAuthMethodChartColor,
    formatDays,
    formatUsd,
    groupDailyByAuthMethod,
    sumTotals,
    toAuthMethodDailyValues,
    UsageMeasure,
} from '../../util/usage-chart.js';
import {VirUsageBarChart} from './vir-usage-bar-chart.element.js';
import {renderCost} from './vir-usage-breakdown.element.js';
import {renderUsageCardHeader, usageCardStyles} from './vir-usage-plan-limits.element.js';

/**
 * Each API key's total and daily cost over `days`, its charts all on one scale so they compare at a
 * glance. Its cards are laid out by the parent's grid.
 */
export const VirUsageApiKeys = defineAppElement<{
    apiKeys: ReadonlyArray<Readonly<AuthMethodInfo>>;
    /** Every auth method, so each key's color matches its color in the other charts. */
    authMethods: ReadonlyArray<Readonly<AuthMethodInfo>>;
    daily: ReadonlyArray<Readonly<DailyUsage>>;
    /** Local days as YYYY-MM-DD, oldest first. */
    days: ReadonlyArray<string>;
    isDark: boolean;
}>()({
    tagName: 'vir-usage-api-keys',
    styles: css`
        :host {
            display: contents;
        }

        ${usageCardStyles}

        .total {
            display: flex;
            align-items: baseline;
            justify-content: space-between;
            gap: 8px;
            font-size: 12px;

            & .cost {
                font-size: 14px;
                font-weight: bold;
                font-variant-numeric: tabular-nums;
            }
        }
    `,
    render({inputs}) {
        if (!inputs.apiKeys.length) {
            return [];
        }
        const dailyByAuthMethod = groupDailyByAuthMethod(inputs.daily);
        const columnLabels = formatDays(inputs.days);
        const dailyCosts = toAuthMethodDailyValues({
            daily: inputs.daily,
            days: inputs.days,
            measure: UsageMeasure.RealCost,
            authMethodKeys: inputs.apiKeys.map((apiKey) => apiKey.key),
        });
        /** Scans each series in place instead of flattening every key's days into one array first. */
        const valueAxisMax = dailyCosts.reduce((maximum, {values}) => {
            return values.reduce((seriesMaximum, value) => Math.max(seriesMaximum, value), maximum);
        }, 0);
        return inputs.apiKeys.map((apiKey, index) => {
            return html`
                <section class="provider">
                    ${renderUsageCardHeader({
                        provider: apiKey.provider,
                        logoDataUrl: apiKey.customProviderLogoDataUrl,
                        name: apiKey.label,
                        color: apiKey.color,
                        details: html`
                            <span class="muted">API key</span>
                        `,
                    })}
                    <div class="total">
                        <span>Last ${inputs.days.length} days</span>
                        <span class="cost">
                            ${renderCost(
                                sumTotals(dailyByAuthMethod.get(apiKey.key) ?? []),
                                UsageMeasure.RealCost,
                            )}
                        </span>
                    </div>
                    <${VirUsageBarChart.assign({
                        columnLabels,
                        series: [
                            {
                                label: apiKey.label,
                                color: findAuthMethodChartColor({
                                    authMethod: apiKey,
                                    authMethods: inputs.authMethods,
                                    isDark: inputs.isDark,
                                }),
                                values: assertWrap.isDefined(dailyCosts[index]).values,
                            },
                        ],
                        formatValue: formatUsd,
                        plotHeight: 80,
                        valueAxisMax,
                    })}></${VirUsageBarChart}>
                </section>
            `;
        });
    },
});
