// cspell:word ultrafast

import {type PluginCallResponse} from '@agent-storm/common';
import {
    defineAppElement,
    type HourCycle,
    isDarkMode,
    listenToDarkMode,
    spinAnimationCss,
    spinKeyframesCss,
} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {extractErrorMessage, getEnumValues, getObjectTypedEntries} from '@augment-vir/common';
import {convertDuration, toSimpleDatePartString} from 'date-vir';
import {css, html, listen, nothing} from 'element-vir';
import {
    LucideLoaderIcon,
    LucideRefreshCwIcon,
    ViraButton,
    ViraDropdown,
    ViraEmphasis,
    ViraIcon,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    type AuthMethodInfo,
    type DailyUsage,
    isLoginAuthMethodKey,
    type usageApi,
    UsageAuthMethod,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
    usageSpeedSuffixes,
} from '../../usage-api.js';
import {
    findAuthMethodChartColor,
    findFirstRecentDay,
    formatDay,
    formatPricePerMillionTokens,
    formatTokenCount,
    formatUsd,
    listRecentDays,
    providerColors,
    sumTotals,
    toAuthMethodDailyValues,
    toSpeedDailyValues,
    UsageMeasure,
    usageMeasureReaders,
} from '../../util/usage-chart.js';
import {usageClient} from '../../util/usage-client.js';
import {VirUsageApiKeys} from './vir-usage-api-keys.element.js';
import {VirUsageBarChart} from './vir-usage-bar-chart.element.js';
import {renderCost, toGroupBreakdownRow, VirUsageBreakdown} from './vir-usage-breakdown.element.js';
import {VirUsagePlanLimits} from './vir-usage-plan-limits.element.js';

const dayCountOptions = [
    7,
    30,
    90,
];

const measureFormatters: Readonly<Record<UsageMeasure, (value: number) => string>> = {
    [UsageMeasure.Cost]: formatUsd,
    [UsageMeasure.RealCost]: formatUsd,
    [UsageMeasure.PlanCoveredCost]: formatUsd,
    [UsageMeasure.Tokens]: formatTokenCount,
};

/** The cost charts' toggle: token cost stacks plan-covered cost on top of real cost. */
const chartedCostLabels: Readonly<Record<UsageMeasure.Cost | UsageMeasure.RealCost, string>> = {
    [UsageMeasure.RealCost]: 'Real cost',
    [UsageMeasure.Cost]: 'Token cost',
};

/** Every model's fast and ultrafast cost together. */
function renderFastCost(fastDaily: ReadonlyArray<Readonly<DailyUsage>>) {
    return fastDaily.length
        ? html`
              <td>${renderCost(sumTotals(fastDaily))}</td>
          `
        : html`
              <td>–</td>
          `;
}

/** Each visible auth method's usage in `daily`, highest real cost first. */
function toAuthMethodBreakdownRows({
    authMethods,
    daily,
}: Readonly<{
    authMethods: ReadonlyArray<Readonly<AuthMethodInfo>>;
    daily: ReadonlyArray<Readonly<DailyUsage>>;
}>) {
    return authMethods
        .filter((authMethod) => !authMethod.isHidden)
        .map((authMethod) => {
            const entries = daily.filter((entry) => entry.authMethodKey === authMethod.key);
            const fastEntries = entries.filter((entry) => entry.speed !== UsageSpeed.Standard);
            return {
                name: authMethod.label,
                color: authMethod.color || undefined,
                provider: authMethod.provider,
                totals: sumTotals(entries),
                fastTotals: fastEntries.length ? sumTotals(fastEntries) : undefined,
            };
        })
        .toSorted((first, second) => {
            return (
                second.totals.realCostUsd - first.totals.realCostUsd ||
                second.totals.costUsd - first.totals.costUsd
            );
        });
}

function createUsageViewState() {
    return {
        dayCount: 30,
        chartedCost:
            UsageMeasure.Cost satisfies keyof typeof chartedCostLabels as keyof typeof chartedCostLabels,
        /** Unset until the first load finishes, so each section waits for all of its data. */
        usage: undefined as
            | Readonly<
                  PluginCallResponse<typeof usageApi, 'readUsage'> & {
                      /** The range this was loaded for, which can lag behind `dayCount`. */
                      dayCount: number;
                  }
              >
            | undefined,
        loadError: undefined as string | undefined,
        authFilterSaveError: undefined as string | undefined,
        isRefreshing: false,
        /** Usage changed while the tab was hidden, so showing it again reloads. */
        hasMissedChange: false,
        isDark: isDarkMode(),
        usageReadLifecycle: new AbortController(),
        stopListening: undefined as (() => void) | undefined,
    };
}

type UsageViewState = ReturnType<typeof createUsageViewState>;

type UsageLoad = Readonly<{
    state: Readonly<Pick<UsageViewState, 'dayCount' | 'usageReadLifecycle'>>;
    updateState: (newState: Partial<UsageViewState>) => void;
}>;

const latestUsageReads = new WeakMap<AbortSignal, object>();
const latestAuthFilterSaves = new WeakMap<AbortSignal, object>();

function startLatestRequest(signal: AbortSignal, requests: WeakMap<AbortSignal, object>) {
    const request = {};
    requests.set(signal, request);
    return () => !signal.aborted && requests.get(signal) === request;
}

/** Epoch milliseconds `dayCount` days ago. */
function findRangeStart(dayCount: number) {
    return (
        Date.now() -
        convertDuration(
            {
                days: dayCount,
            },
            {
                milliseconds: true,
            },
        ).milliseconds
    );
}

/** Loads everything the view shows for its selected range. */
async function loadUsage({state, updateState}: UsageLoad) {
    const signal = state.usageReadLifecycle.signal;
    if (signal.aborted) {
        return;
    }
    const dayCount = state.dayCount;
    const isLatestRead = startLatestRequest(signal, latestUsageReads);
    /** A range picked while this loaded has its own load, which this mustn't undo. */
    function isCurrent() {
        return isLatestRead() && state.dayCount === dayCount;
    }
    try {
        const usage = await usageClient.call('readUsage', {
            sinceDay: toSimpleDatePartString(findFirstRecentDay(dayCount)),
            planHistorySince: findRangeStart(dayCount),
        });
        if (isCurrent()) {
            updateState({
                usage: {
                    ...usage,
                    dayCount,
                },
                loadError: undefined,
            });
        }
    } catch (error) {
        if (isCurrent()) {
            updateState({
                loadError: extractErrorMessage(error),
            });
        }
    }
}

/**
 * Plan and API key usage, daily cost and tokens, and where the tokens went by auth method and by
 * thread.
 */
export const VirUsageView = defineAppElement<{
    hourCycle: HourCycle | undefined;
    /** The tab stays mounted while hidden, when it holds off reloading until it's shown again. */
    isShown: boolean;
}>()({
    tagName: 'vir-usage-view',
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            padding: 24px;
            overflow-y: auto;
            height: 100%;
            box-sizing: border-box;
        }

        .content {
            display: flex;
            flex-direction: column;
            gap: 24px;
            width: 100%;
            max-width: 1200px;
            align-self: center;
        }

        h2 {
            margin: 0;
            font-size: 15px;
        }

        section {
            display: flex;
            flex-direction: column;
            gap: 12px;
        }

        .filters {
            display: flex;
            align-items: center;
            gap: 8px;
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.header.foreground.value};
        }

        .muted {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .loading {
            display: flex;
            justify-content: center;
            padding: 24px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};

            & ${ViraIcon} {
                ${spinAnimationCss}
            }
        }

        ${spinKeyframesCss}

        .cards {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
            gap: 12px;
        }

        .tiles {
            display: flex;
            flex-wrap: wrap;
            gap: 32px;

            & .tile {
                display: flex;
                flex-direction: column;
                gap: 2px;

                & .tile-value {
                    font-size: 28px;
                    font-weight: bold;
                    font-variant-numeric: tabular-nums;
                }
            }
        }

        .charts {
            display: grid;
            grid-template-columns: 1fr;
            gap: 24px;
        }

        .tables {
            display: flex;
            flex-wrap: wrap;
            align-items: flex-start;
            gap: 32px;
        }

        details {
            font-size: 13px;

            & summary {
                cursor: pointer;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            & table {
                margin-top: 8px;
                border-collapse: collapse;
            }

            & th,
            & td {
                padding: 4px 12px 4px 0;
                text-align: right;
                font-variant-numeric: tabular-nums;
            }

            & th {
                font-weight: normal;
                color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            }

            & th:first-child,
            & td:first-child {
                text-align: left;
            }
        }
    `,
    state: createUsageViewState,
    init({host, state, updateState}) {
        void loadUsage({
            state,
            updateState,
        });
        async function reloadWhenShown() {
            if (host.instanceInputs.isShown) {
                await loadUsage({
                    state,
                    updateState,
                });
            } else {
                updateState({
                    hasMissedChange: true,
                });
            }
        }
        const removers = [
            usageClient.listen('authMethodsChanged', reloadWhenShown),
            usageClient.listen('usageRecorded', reloadWhenShown),
            usageClient.listen('planLimitsChanged', reloadWhenShown),
        ];
        const stopReconnectListener = usageClient.listenToReconnect(reloadWhenShown);
        const stopThemeListener = listenToDarkMode((isDark) => {
            updateState({
                isDark,
            });
        });
        updateState({
            isDark: isDarkMode(),
            stopListening() {
                stopThemeListener();
                stopReconnectListener();
                void Promise.all(removers.map(async (remove) => await remove()));
            },
        });
    },
    cleanup({state}) {
        state.usageReadLifecycle.abort();
        state.stopListening?.();
    },
    render({inputs, state, updateState}) {
        if (inputs.isShown && state.hasMissedChange) {
            updateState({
                hasMissedChange: false,
            });
            void loadUsage({
                state,
                updateState,
            });
        }
        const usage = state.usage;
        const loadedDayCount = usage?.dayCount ?? state.dayCount;
        const days = listRecentDays(loadedDayCount);
        const columnLabels = days.map(formatDay);
        const daily = usage?.daily || [];
        const totals = sumTotals(daily);
        const authMethods = usage?.authMethods || [];
        const readPlanLimits = (usage?.planLimits || []).filter((limits) => limits.windows.length);
        /** Shown in each section in place of its contents until the first load finishes. */
        const loading = state.loadError
            ? nothing
            : html`
                  <div class="loading">
                      <${ViraIcon.assign({
                          icon: LucideLoaderIcon,
                      })}></${ViraIcon}>
                  </div>
              `;
        const apiKeys = authMethods.filter((authMethod) => {
            return (
                authMethod.authMethod === UsageAuthMethod.ApiKey &&
                !authMethod.isHidden &&
                !isLoginAuthMethodKey(authMethod.key)
            );
        });
        const chartedAuthMethods = authMethods.filter((authMethod) => {
            return (
                !authMethod.isHidden &&
                daily.some((entry) => entry.authMethodKey === authMethod.key)
            );
        });
        const chartedAuthMethodKeys = chartedAuthMethods.map((authMethod) => authMethod.key);
        const isPlanCoveredCostCharted = state.chartedCost === UsageMeasure.Cost;
        const authMethodCosts = toAuthMethodDailyValues({
            daily,
            days,
            measure: UsageMeasure.RealCost,
            authMethodKeys: chartedAuthMethodKeys,
        });
        const planCoveredByAuthMethod = toAuthMethodDailyValues({
            daily,
            days,
            measure: UsageMeasure.PlanCoveredCost,
            authMethodKeys: chartedAuthMethodKeys,
        });

        function createSeries(
            measure: UsageMeasure,
            /** Stacked on each series' `measure` bars as striped bars of the same color. */
            stripedMeasure?: UsageMeasure | undefined,
        ) {
            const stripedSeries = stripedMeasure
                ? toSpeedDailyValues({
                      daily,
                      days,
                      measure: stripedMeasure,
                  })
                : [];
            return toSpeedDailyValues({
                daily,
                days,
                measure,
            }).map(({provider, speed, values}, index) => {
                const label = [
                    usageProviderLabels[provider],
                    usageSpeedSuffixes[speed],
                ]
                    .filter(check.isTruthy)
                    .join(' ');
                const striped = stripedSeries[index];
                return {
                    label,
                    color: providerColors[provider][speed][state.isDark ? 'dark' : 'light'],
                    values,
                    stripedPart: striped
                        ? {
                              label: `${label}, covered by plan`,
                              values: striped.values,
                          }
                        : undefined,
                };
            });
        }

        return html`
            <div class="content">
                <div class="filters">
                    ${dayCountOptions.map((dayCount) => {
                        return html`
                            <${ViraButton.assign({
                                text: `${dayCount} days`,
                                buttonSize: ViraSize.Small,
                                buttonEmphasis:
                                    dayCount === state.dayCount
                                        ? ViraEmphasis.Standard
                                        : ViraEmphasis.Subtle,
                            })}
                                ${listen('click', async () => {
                                    updateState({
                                        dayCount,
                                    });
                                    await loadUsage({
                                        state,
                                        updateState,
                                    });
                                })}
                            ></${ViraButton}>
                        `;
                    })}
                    <${ViraButton.assign({
                        text: 'Check plan limits',
                        icon: LucideRefreshCwIcon,
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        isDisabled: state.isRefreshing,
                    })}
                        ${listen('click', async () => {
                            const signal = state.usageReadLifecycle.signal;
                            if (state.isRefreshing || signal.aborted) {
                                return;
                            }
                            updateState({
                                isRefreshing: true,
                            });
                            try {
                                await usageClient.call('refreshPlanLimits', {});
                                await loadUsage({
                                    state,
                                    updateState,
                                });
                            } catch (error) {
                                if (!state.usageReadLifecycle.signal.aborted) {
                                    updateState({
                                        loadError: extractErrorMessage(error),
                                    });
                                }
                            } finally {
                                if (!state.usageReadLifecycle.signal.aborted) {
                                    updateState({
                                        isRefreshing: false,
                                    });
                                }
                            }
                        })}
                    ></${ViraButton}>
                </div>
                ${state.loadError
                    ? html`
                          <span class="error">${state.loadError}</span>
                      `
                    : nothing}
                <section>
                    <h2>Auth usage</h2>
                    ${usage
                        ? html`
                              ${readPlanLimits.length
                                  ? nothing
                                  : html`
                                        <span class="muted">
                                            No plan's limits have been read yet.
                                        </span>
                                    `}
                              <div class="cards">
                                  <${VirUsagePlanLimits.assign({
                                      planLimits: readPlanLimits,
                                      authMethods,
                                      history: usage.planHistory,
                                      historyStartAt: findRangeStart(loadedDayCount),
                                      isDark: state.isDark,
                                      hourCycle: inputs.hourCycle,
                                  })}></${VirUsagePlanLimits}>
                                  <${VirUsageApiKeys.assign({
                                      apiKeys,
                                      authMethods,
                                      daily,
                                      days,
                                      isDark: state.isDark,
                                  })}></${VirUsageApiKeys}>
                              </div>
                          `
                        : loading}
                </section>
                ${usage
                    ? html`
                          <div class="filters">
                              <${ViraDropdown.assign({
                                  options: authMethods.map((authMethod) => {
                                      return {
                                          value: authMethod.key,
                                          label: authMethod.label,
                                      };
                                  }),
                                  selected: authMethods
                                      .filter((authMethod) => !authMethod.isHidden)
                                      .map((authMethod) => authMethod.key),
                                  isMultiSelect: true,
                                  placeholder: 'No auth methods',
                                  selectionPrefix: 'Auth:',
                              })}
                                  ${listen(
                                      ViraDropdown.events.selectedValuesChange,
                                      async (event) => {
                                          const signal = state.usageReadLifecycle.signal;
                                          if (!state.usage || signal.aborted) {
                                              return;
                                          }
                                          const isCurrent = startLatestRequest(
                                              signal,
                                              latestAuthFilterSaves,
                                          );
                                          const hiddenKeys = authMethods
                                              .filter((authMethod) => {
                                                  return !event.detail.includes(authMethod.key);
                                              })
                                              .map((authMethod) => authMethod.key);
                                          updateState({
                                              authFilterSaveError: undefined,
                                              usage: {
                                                  ...state.usage,
                                                  authMethods: authMethods.map((authMethod) => {
                                                      return {
                                                          ...authMethod,
                                                          isHidden: hiddenKeys.includes(
                                                              authMethod.key,
                                                          ),
                                                      };
                                                  }),
                                              },
                                          });
                                          try {
                                              await usageClient.call('setHiddenAuthMethods', {
                                                  authMethodKeys: hiddenKeys,
                                              });
                                          } catch (error) {
                                              if (isCurrent()) {
                                                  updateState({
                                                      authFilterSaveError:
                                                          extractErrorMessage(error),
                                                  });
                                              }
                                          }
                                          if (!state.usageReadLifecycle.signal.aborted) {
                                              await loadUsage({
                                                  state,
                                                  updateState,
                                              });
                                          }
                                      },
                                  )}
                              ></${ViraDropdown}>
                          </div>
                      `
                    : nothing}
                ${state.authFilterSaveError
                    ? html`
                          <span class="error">${state.authFilterSaveError}</span>
                      `
                    : nothing}
                <section>
                    <h2>Spending in the last ${loadedDayCount} days</h2>
                    ${usage
                        ? html`
                              <div class="tiles">
                                  <div class="tile">
                                      <span class="muted">Real cost</span>
                                      <span class="tile-value">
                                          ${renderCost(totals, UsageMeasure.RealCost)}
                                      </span>
                                  </div>
                                  <div class="tile">
                                      <span class="muted">Token cost</span>
                                      <span class="tile-value">${renderCost(totals)}</span>
                                  </div>
                                  <div class="tile">
                                      <span class="muted">Tokens, including cache</span>
                                      <span class="tile-value">
                                          ${formatTokenCount(
                                              usageMeasureReaders[UsageMeasure.Tokens](totals),
                                          )}
                                      </span>
                                  </div>
                              </div>
                              <div class="filters">
                                  ${getObjectTypedEntries(chartedCostLabels).map(
                                      ([
                                          measure,
                                          label,
                                      ]) => {
                                          return html`
                                              <${ViraButton.assign({
                                                  text: label,
                                                  buttonSize: ViraSize.Small,
                                                  buttonEmphasis:
                                                      measure === state.chartedCost
                                                          ? ViraEmphasis.Standard
                                                          : ViraEmphasis.Subtle,
                                              })}
                                                  ${listen('click', () => {
                                                      updateState({
                                                          chartedCost: measure,
                                                      });
                                                  })}
                                              ></${ViraButton}>
                                          `;
                                      },
                                  )}
                              </div>
                              <div class="charts">
                                  <section>
                                      <h2>Daily cost</h2>
                                      <${VirUsageBarChart.assign({
                                          columnLabels,
                                          series: createSeries(
                                              UsageMeasure.RealCost,
                                              isPlanCoveredCostCharted
                                                  ? UsageMeasure.PlanCoveredCost
                                                  : undefined,
                                          ),
                                          formatValue: measureFormatters[UsageMeasure.Cost],
                                          stripedLabel: isPlanCoveredCostCharted
                                              ? 'Covered by a plan'
                                              : undefined,
                                      })}></${VirUsageBarChart}>
                                  </section>
                                  <section>
                                      <h2>Daily cost by auth method</h2>
                                      <${VirUsageBarChart.assign({
                                          columnLabels,
                                          series: chartedAuthMethods.map((authMethod, index) => {
                                              const isPlan =
                                                  authMethod.authMethod === UsageAuthMethod.Plan;
                                              return {
                                                  /**
                                                   * A plan only bills what it spends past its
                                                   * limits.
                                                   */
                                                  label: isPlan
                                                      ? `${authMethod.label}, past its limits`
                                                      : authMethod.label,
                                                  color: findAuthMethodChartColor({
                                                      authMethod,
                                                      authMethods,
                                                      isDark: state.isDark,
                                                  }),
                                                  values: assertWrap.isDefined(
                                                      authMethodCosts[index],
                                                  ).values,
                                                  stripedPart:
                                                      isPlan && isPlanCoveredCostCharted
                                                          ? {
                                                                label: `${authMethod.label}, covered by plan`,
                                                                values: assertWrap.isDefined(
                                                                    planCoveredByAuthMethod[index],
                                                                ).values,
                                                            }
                                                          : undefined,
                                              };
                                          }),
                                          formatValue: measureFormatters[UsageMeasure.Cost],
                                          stripedLabel: isPlanCoveredCostCharted
                                              ? 'Covered by a plan'
                                              : undefined,
                                      })}></${VirUsageBarChart}>
                                  </section>
                                  <section>
                                      <h2>Daily tokens</h2>
                                      <${VirUsageBarChart.assign({
                                          columnLabels,
                                          series: createSeries(UsageMeasure.Tokens),
                                          formatValue: measureFormatters[UsageMeasure.Tokens],
                                      })}></${VirUsageBarChart}>
                                  </section>
                              </div>
                              <div class="tables">
                                  <details>
                                      <summary>Daily numbers</summary>
                                      <table>
                                          <thead>
                                              <tr>
                                                  <th>Day</th>
                                                  <th>Real cost</th>
                                                  ${getEnumValues(UsageProvider).flatMap(
                                                      (provider) => {
                                                          return [
                                                              html`
                                                                  <th>
                                                                      ${usageProviderLabels[
                                                                          provider
                                                                      ]}
                                                                      token cost
                                                                  </th>
                                                              `,
                                                              html`
                                                                  <th>
                                                                      ${usageProviderLabels[
                                                                          provider
                                                                      ]}
                                                                      tokens
                                                                  </th>
                                                              `,
                                                          ];
                                                      },
                                                  )}
                                                  <th>Fast cost</th>
                                              </tr>
                                          </thead>
                                          <tbody>
                                              ${days.toReversed().map((day) => {
                                                  const dayEntries = daily.filter((usage) => {
                                                      return usage.day === day;
                                                  });
                                                  return html`
                                                      <tr>
                                                          <td>${formatDay(day)}</td>
                                                          <td>
                                                              ${dayEntries.length
                                                                  ? renderCost(
                                                                        sumTotals(dayEntries),
                                                                        UsageMeasure.RealCost,
                                                                    )
                                                                  : '–'}
                                                          </td>
                                                          ${getEnumValues(UsageProvider).flatMap(
                                                              (provider) => {
                                                                  const entries = dayEntries.filter(
                                                                      (usage) => {
                                                                          return (
                                                                              usage.provider ===
                                                                              provider
                                                                          );
                                                                      },
                                                                  );
                                                                  if (!entries.length) {
                                                                      return [
                                                                          html`
                                                                              <td>–</td>
                                                                          `,
                                                                          html`
                                                                              <td>–</td>
                                                                          `,
                                                                      ];
                                                                  }
                                                                  const providerTotals =
                                                                      sumTotals(entries);
                                                                  return [
                                                                      html`
                                                                          <td>
                                                                              ${renderCost(
                                                                                  providerTotals,
                                                                              )}
                                                                          </td>
                                                                      `,
                                                                      html`
                                                                          <td>
                                                                              ${formatTokenCount(
                                                                                  usageMeasureReaders[
                                                                                      UsageMeasure
                                                                                          .Tokens
                                                                                  ](providerTotals),
                                                                              )}
                                                                          </td>
                                                                      `,
                                                                  ];
                                                              },
                                                          )}
                                                          ${renderFastCost(
                                                              dayEntries.filter((usage) => {
                                                                  return (
                                                                      usage.speed !==
                                                                      UsageSpeed.Standard
                                                                  );
                                                              }),
                                                          )}
                                                      </tr>
                                                  `;
                                              })}
                                          </tbody>
                                      </table>
                                  </details>
                                  <details>
                                      <summary>Models and prices</summary>
                                      <table>
                                          <thead>
                                              <tr>
                                                  <th>Model</th>
                                                  <th>Real cost</th>
                                                  <th>Token cost</th>
                                                  <th>Tokens</th>
                                                  <th>Input</th>
                                                  <th>Output</th>
                                                  <th>Cache read</th>
                                                  <th>Cache write</th>
                                              </tr>
                                          </thead>
                                          <tbody>
                                              ${usage.models.map((modelUsage) => {
                                                  const price = modelUsage.price;
                                                  return html`
                                                      <tr>
                                                          <td>
                                                              ${modelUsage.model}
                                                              ${price?.sinceDay
                                                                  ? html`
                                                                        <span class="muted">
                                                                            price since
                                                                            ${formatDay(
                                                                                price.sinceDay,
                                                                            )}
                                                                        </span>
                                                                    `
                                                                  : nothing}
                                                          </td>
                                                          <td>
                                                              ${renderCost(
                                                                  modelUsage.totals,
                                                                  UsageMeasure.RealCost,
                                                              )}
                                                          </td>
                                                          <td>${renderCost(modelUsage.totals)}</td>
                                                          <td>
                                                              ${formatTokenCount(
                                                                  usageMeasureReaders[
                                                                      UsageMeasure.Tokens
                                                                  ](modelUsage.totals),
                                                              )}
                                                          </td>
                                                          ${[
                                                              price?.input,
                                                              price?.output,
                                                              price?.cacheRead,
                                                              price?.cacheWrite,
                                                          ].map((pricePerToken) => {
                                                              return html`
                                                                  <td>
                                                                      ${pricePerToken == undefined
                                                                          ? '–'
                                                                          : formatPricePerMillionTokens(
                                                                                pricePerToken,
                                                                            )}
                                                                  </td>
                                                              `;
                                                          })}
                                                      </tr>
                                                  `;
                                              })}
                                          </tbody>
                                      </table>
                                      <span class="muted">
                                          List prices now, in USD per million tokens at standard
                                          speed.
                                      </span>
                                  </details>
                              </div>
                          `
                        : loading}
                </section>
                <section>
                    <h2>Auth methods</h2>
                    ${usage
                        ? html`
                              <${VirUsageBreakdown.assign({
                                  nameHeader: 'Auth method',
                                  hasColorDots: true,
                                  rows: toAuthMethodBreakdownRows({
                                      authMethods,
                                      daily,
                                  }),
                              })}></${VirUsageBreakdown}>
                          `
                        : loading}
                </section>
                <section>
                    <h2>Threads</h2>
                    ${usage
                        ? html`
                              <${VirUsageBreakdown.assign({
                                  nameHeader: 'Where',
                                  rows: usage.groups.map(toGroupBreakdownRow),
                              })}></${VirUsageBreakdown}>
                          `
                        : loading}
                </section>
            </div>
        `;
    },
});
