import {
    ClaudeLogoIcon,
    defineAppElement,
    formatLocalTime,
    type HourCycle,
    OpenAiLogoIcon,
} from '@agent-storm/core/frontend';
import {createFullDateInUserTimezone} from 'date-vir';
import {css, html, nothing, unsafeCSS} from 'element-vir';
import {createSizedIcon, ViraIcon, type ViraIconSvg, ViraRelativeTime, viraThemeByKeys} from 'vira';
import {
    type AuthMethodInfo,
    type PlanLimitPoint,
    type PlanLimits,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
} from '../../usage-api.js';
import {providerColors} from '../../util/usage-chart.js';
import {VirUsageLineChart} from './vir-usage-line-chart.element.js';

const providerLogos: Readonly<Record<UsageProvider, ViraIconSvg>> = {
    [UsageProvider.Claude]: createSizedIcon(ClaudeLogoIcon, 20),
    [UsageProvider.Codex]: createSizedIcon(OpenAiLogoIcon, 20),
};

/** Each plan's limit windows: how much is used, when it resets, and its history. */
export const VirUsagePlanLimits = defineAppElement<{
    planLimits: ReadonlyArray<Readonly<PlanLimits>>;
    /** Names the plans. */
    authMethods: ReadonlyArray<Readonly<AuthMethodInfo>>;
    history: ReadonlyArray<Readonly<PlanLimitPoint>>;
    /** Epoch milliseconds the history charts start at. */
    historyStartAt: number;
    isDark: boolean;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-usage-plan-limits',
    styles: css`
        :host {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
            gap: 16px;
        }

        .provider {
            display: flex;
            flex-direction: column;
            gap: 16px;
            padding: 16px;
            border-radius: 8px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
        }

        .provider-header {
            display: flex;
            align-items: center;
            gap: 8px;

            & h3 {
                margin: 0;
                font-size: 16px;
            }
        }

        .muted {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .problem {
            font-size: 13px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .window {
            display: flex;
            flex-direction: column;
            gap: 6px;
        }

        .window-header {
            display: flex;
            align-items: baseline;
            justify-content: space-between;
            gap: 8px;
            font-size: 13px;

            & .percent {
                font-size: 16px;
                font-weight: bold;
                font-variant-numeric: tabular-nums;
            }
        }

        .meter {
            height: 8px;
            border-radius: 4px;
            overflow: hidden;
            background-color: ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};

            & .meter-fill {
                height: 100%;
                border-radius: 4px;
            }
        }
    `,
    render({inputs}) {
        if (!inputs.planLimits.length) {
            return [];
        }
        const now = Date.now();
        const historyByAuthMethod = Map.groupBy(inputs.history, ({authMethodKey}) => authMethodKey);
        return inputs.planLimits.map((limits) => {
            const historyByWindow = Map.groupBy(
                historyByAuthMethod.get(limits.authMethodKey) ?? [],
                ({windowId}) => windowId,
            );
            const color =
                providerColors[limits.provider][UsageSpeed.Standard][
                    inputs.isDark ? 'dark' : 'light'
                ];
            return html`
                <section class="provider">
                    <div class="provider-header">
                        <${ViraIcon.assign({
                            icon: providerLogos[limits.provider],
                        })}></${ViraIcon}>
                        <h3>
                            ${inputs.authMethods.find((authMethod) => {
                                return authMethod.key === limits.authMethodKey;
                            })?.label || usageProviderLabels[limits.provider]}
                        </h3>
                        ${limits.planName
                            ? html`
                                  <span class="muted">${limits.planName} plan</span>
                              `
                            : nothing}
                        ${limits.checkedAt
                            ? html`
                                  <span class="muted">
                                      checked
                                      <${ViraRelativeTime.assign({
                                          time: createFullDateInUserTimezone(limits.checkedAt),
                                      })}></${ViraRelativeTime}>
                                  </span>
                              `
                            : html`
                                  <span class="muted">checking…</span>
                              `}
                    </div>
                    ${limits.problem
                        ? html`
                              <span class="problem">
                                  ${limits.windows.length
                                      ? 'The latest check failed, so these are older numbers: '
                                      : 'Plan limits are unavailable: '}
                                  ${limits.problem}
                              </span>
                          `
                        : nothing}
                    ${limits.windows.map((window) => {
                        return html`
                            <div class="window">
                                <div class="window-header">
                                    <span>${window.label}</span>
                                    <span class="percent">${Math.round(window.usedPercent)}%</span>
                                </div>
                                <div class="meter">
                                    <div
                                        class="meter-fill"
                                        style=${css`
                                            width: ${Math.min(
                                                100,
                                                Math.max(0, window.usedPercent),
                                            )}%;
                                            background-color: ${unsafeCSS(color)};
                                        `}
                                    ></div>
                                </div>
                                ${window.resetsAt
                                    ? html`
                                          <span class="muted">
                                              Resets
                                              <${ViraRelativeTime.assign({
                                                  time: createFullDateInUserTimezone(
                                                      window.resetsAt,
                                                  ),
                                              })}></${ViraRelativeTime}>
                                          </span>
                                      `
                                    : nothing}
                                <${VirUsageLineChart.assign({
                                    points: (historyByWindow.get(window.windowId) ?? []).map(
                                        (point) => {
                                            return {
                                                at: point.recordedAt,
                                                percent: point.usedPercent,
                                            };
                                        },
                                    ),
                                    startAt: inputs.historyStartAt,
                                    endAt: now,
                                    color,
                                    formatTime(at) {
                                        return formatLocalTime(at, {
                                            month: 'short',
                                            day: 'numeric',
                                            hour: 'numeric',
                                            minute: '2-digit',
                                            hourCycle: inputs.hourCycle,
                                        });
                                    },
                                })}></${VirUsageLineChart}>
                            </div>
                        `;
                    })}
                </section>
            `;
        });
    },
});
