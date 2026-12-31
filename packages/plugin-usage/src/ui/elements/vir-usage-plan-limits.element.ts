import {
    AntigravityLogoIcon,
    ClaudeLogoIcon,
    defineAppElement,
    formatLocalTime,
    type HourCycle,
    OpenAiLogoIcon,
} from '@agent-storm/core/frontend';
import {assertWrap} from '@augment-vir/assert';
import {getOrSetFromMap} from '@augment-vir/common';
import {createFullDateInUserTimezone} from 'date-vir';
import {css, html, type HtmlInterpolation, listen, nothing, unsafeCSS} from 'element-vir';
import {
    createSizedIcon,
    LucideServerIcon,
    viraColorPalette,
    ViraIcon,
    type ViraIconSvg,
    ViraRelativeTime,
    viraThemeByKeys,
} from 'vira';
import {
    type AuthMethodColor,
    type AuthMethodInfo,
    type DailyUsage,
    type PlanLimitPoint,
    type PlanLimits,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
} from '../../usage-api.js';
import {
    findAuthMethodChartColor,
    formatDays,
    formatUsd,
    groupDailyByAuthMethod,
    providerColors,
    sumTotals,
    toAuthMethodDailyValues,
    UsageMeasure,
} from '../../util/usage-chart.js';
import {VirUsageBarChart} from './vir-usage-bar-chart.element.js';
import {renderCost} from './vir-usage-breakdown.element.js';
import {VirUsageLineChart} from './vir-usage-line-chart.element.js';

type PlanHistory = ReadonlyArray<Readonly<PlanLimitPoint>>;

const authMethodsBySnapshot = new WeakMap<
    ReadonlyArray<Readonly<AuthMethodInfo>>,
    ReadonlyMap<AuthMethodInfo['key'], Readonly<AuthMethodInfo>>
>();
const planHistoriesBySnapshot = new WeakMap<
    PlanHistory,
    ReadonlyMap<PlanLimitPoint['authMethodKey'], PlanHistory>
>();
const windowHistoriesByPlan = new WeakMap<
    PlanHistory,
    ReadonlyMap<PlanLimitPoint['windowId'], PlanHistory>
>();

const providerLogos: Readonly<Record<UsageProvider, ViraIconSvg>> = {
    [UsageProvider.Claude]: createSizedIcon(ClaudeLogoIcon, 16),
    [UsageProvider.Codex]: createSizedIcon(OpenAiLogoIcon, 16),
    [UsageProvider.Antigravity]: createSizedIcon(AntigravityLogoIcon, 16),
    [UsageProvider.Custom]: createSizedIcon(LucideServerIcon, 16),
};

/** A bordered card per plan or API key, headed by its provider's logo and its name. */
export const usageCardStyles = css`
    .provider {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px;
        border-radius: 8px;
        border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
    }

    .provider-header {
        display: flex;
        align-items: center;
        gap: 8px;

        & ${ViraIcon} {
            flex-shrink: 0;
        }

        & h3 {
            margin: 0;
            font-size: 14px;
        }
    }

    .provider-details {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        column-gap: 8px;
    }

    .muted {
        font-size: 12px;
        color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
    }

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
`;

/** The auth method's provider logo, or its custom provider's logo when it has one. */
export function renderProviderLogo({
    provider,
    logoDataUrl,
}: Readonly<{
    provider: UsageProvider;
    logoDataUrl: string | null | undefined;
}>) {
    return logoDataUrl
        ? html`
              <img
                  src=${logoDataUrl}
                  alt=""
                  style=${css`
                      flex-shrink: 0;
                      width: 16px;
                      height: 16px;
                  `}
              />
          `
        : html`
              <${ViraIcon.assign({
                  icon: providerLogos[provider],
              })}></${ViraIcon}>
          `;
}

/** The inline style that colors text in the auth method's color. Unset leaves the text color. */
export function toAuthMethodColorStyle(color: AuthMethodColor | null | undefined) {
    return color
        ? css`
              color: ${viraColorPalette[`vira-${color}-500`].value};
          `
        : nothing;
}

/** A card's provider logo and name, in the auth method's color, with `details` under the name. */
export function renderUsageCardHeader({
    provider,
    logoDataUrl,
    name,
    color,
    details,
}: Readonly<{
    provider: UsageProvider;
    /** A custom provider's logo, shown instead of the provider's. */
    logoDataUrl: string | null | undefined;
    name: string;
    /** The color the user picked for the auth method in Agent Storm. Unset leaves the text color. */
    color: AuthMethodColor | null | undefined;
    details: HtmlInterpolation;
}>) {
    return html`
        <div class="provider-header">
            ${renderProviderLogo({
                provider,
                logoDataUrl,
            })}
            <div>
                <h3 style=${toAuthMethodColorStyle(color)}>${name}</h3>
                <div class="provider-details">${details}</div>
            </div>
        </div>
    `;
}

/**
 * Each plan's limit windows: how much is used and when it resets. Clicking a plan's card shows or
 * hides its windows' history. A plan that billed usage beyond its limits over `days` also charts
 * that cost, on one scale across the plans. Its cards are laid out by the parent's grid.
 */
export const VirUsagePlanLimits = defineAppElement<{
    planLimits: ReadonlyArray<Readonly<PlanLimits>>;
    /** Names the plans. */
    authMethods: ReadonlyArray<Readonly<AuthMethodInfo>>;
    daily: ReadonlyArray<Readonly<DailyUsage>>;
    /** Local days as YYYY-MM-DD, oldest first. */
    days: ReadonlyArray<string>;
    history: PlanHistory;
    /** Epoch milliseconds the history charts start at. */
    historyStartAt: number;
    isDark: boolean;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-usage-plan-limits',
    state() {
        return {
            /** The `PlanLimits.authMethodKey` of each card showing its history. */
            expandedKeys: [] as ReadonlyArray<string>,
        };
    },
    styles: css`
        :host {
            display: contents;
        }

        ${usageCardStyles}

        .provider {
            cursor: pointer;
        }

        .problem {
            font-size: 13px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .window {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }

        .window-header {
            display: flex;
            align-items: baseline;
            justify-content: space-between;
            gap: 8px;
            font-size: 12px;

            & .percent {
                font-size: 14px;
                font-weight: bold;
                font-variant-numeric: tabular-nums;
            }
        }

        .overage {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            justify-content: flex-end;
            gap: 8px;
        }

        .meter {
            height: 6px;
            border-radius: 3px;
            overflow: hidden;
            background-color: ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};

            & .meter-fill {
                height: 100%;
                border-radius: 3px;
            }
        }
    `,
    render({inputs, state, updateState}) {
        if (!inputs.planLimits.length) {
            return [];
        }
        const authMethodsByKey = getOrSetFromMap(authMethodsBySnapshot, inputs.authMethods, () => {
            const firstMethodByKey = new Map<AuthMethodInfo['key'], Readonly<AuthMethodInfo>>();
            inputs.authMethods.forEach((authMethod) => {
                if (!firstMethodByKey.has(authMethod.key)) {
                    firstMethodByKey.set(authMethod.key, authMethod);
                }
            });
            return firstMethodByKey;
        });
        const now = Date.now();
        const dailyByAuthMethod = groupDailyByAuthMethod(inputs.daily);
        const overageCosts = toAuthMethodDailyValues({
            daily: inputs.daily,
            days: inputs.days,
            measure: UsageMeasure.RealCost,
            authMethodKeys: inputs.planLimits.map(({authMethodKey}) => authMethodKey),
        });
        const overageAxisMax = overageCosts.reduce((maximum, {values}) => {
            return values.reduce((seriesMaximum, value) => Math.max(seriesMaximum, value), maximum);
        }, 0);
        const historyByAuthMethod = inputs.planLimits.some(({authMethodKey}) => {
            return state.expandedKeys.includes(authMethodKey);
        })
            ? getOrSetFromMap(planHistoriesBySnapshot, inputs.history, () => {
                  return Map.groupBy(inputs.history, ({authMethodKey}) => authMethodKey);
              })
            : undefined;
        return inputs.planLimits.map((limits, index) => {
            const authMethod = authMethodsByKey.get(limits.authMethodKey);
            const name = authMethod?.label || usageProviderLabels[limits.provider];
            const overageTotals = sumTotals(dailyByAuthMethod.get(limits.authMethodKey) || []);
            const isExpanded = state.expandedKeys.includes(limits.authMethodKey);
            const planHistory = isExpanded
                ? historyByAuthMethod?.get(limits.authMethodKey)
                : undefined;
            const historyByWindow =
                planHistory &&
                getOrSetFromMap(windowHistoriesByPlan, planHistory, () => {
                    return Map.groupBy(planHistory, ({windowId}) => windowId);
                });
            const color =
                providerColors[limits.provider][UsageSpeed.Standard][
                    inputs.isDark ? 'dark' : 'light'
                ];
            return html`
                <section
                    class="provider"
                    ${listen('click', () => {
                        updateState({
                            expandedKeys: isExpanded
                                ? state.expandedKeys.filter((key) => key !== limits.authMethodKey)
                                : [
                                      ...state.expandedKeys,
                                      limits.authMethodKey,
                                  ],
                        });
                    })}
                >
                    ${renderUsageCardHeader({
                        provider: limits.provider,
                        logoDataUrl: authMethod?.customProviderLogoDataUrl,
                        name,
                        color: authMethod?.color,
                        details: html`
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
                        `,
                    })}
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
                                ${isExpanded
                                    ? html`
                                          <${VirUsageLineChart.assign({
                                              points: historyByWindow?.get(window.windowId) || [],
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
                                      `
                                    : nothing}
                            </div>
                        `;
                    })}
                    ${overageTotals.realCostUsd > 0
                        ? html`
                              <div class="overage">
                                  <div class="total">
                                      <span>Beyond the plan, last ${inputs.days.length} days</span>
                                      <span class="cost">
                                          ${renderCost(overageTotals, UsageMeasure.RealCost)}
                                      </span>
                                  </div>
                                  <${VirUsageBarChart.assign({
                                      columnLabels: formatDays(inputs.days),
                                      series: [
                                          {
                                              label: name,
                                              color: authMethod
                                                  ? findAuthMethodChartColor({
                                                        authMethod,
                                                        authMethods: inputs.authMethods,
                                                        isDark: inputs.isDark,
                                                    })
                                                  : color,
                                              values: assertWrap.isDefined(overageCosts[index])
                                                  .values,
                                          },
                                      ],
                                      formatValue: formatUsd,
                                      plotHeight: 80,
                                      valueAxisMax: overageAxisMax,
                                  })}></${VirUsageBarChart}>
                              </div>
                          `
                        : nothing}
                </section>
            `;
        });
    },
});
