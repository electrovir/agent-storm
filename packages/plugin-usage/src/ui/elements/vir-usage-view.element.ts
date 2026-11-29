// cspell:word ultrafast

import {
    defineAppElement,
    type HourCycle,
    isDarkMode,
    listenToDarkMode,
} from '@agent-storm/core/frontend';
import {assertWrap, check} from '@augment-vir/assert';
import {extractErrorMessage, getEnumValues} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {css, html, listen, nothing} from 'element-vir';
import {
    LucideRefreshCwIcon,
    ViraButton,
    ViraDropdown,
    ViraEmphasis,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    type AuthMethodInfo,
    type DailyUsage,
    type ModelUsage,
    type PlanLimitPoint,
    type PlanLimits,
    UsageAuthMethod,
    type UsageGroup,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
    usageSpeedSuffixes,
} from '../../usage-api.js';
import {
    authMethodColors,
    formatDay,
    formatPricePerMillionTokens,
    formatTokenCount,
    formatUsd,
    listRecentDays,
    providerColors,
    toAuthMethodDailyValues,
    toSpeedDailyValues,
    UsageMeasure,
    usageMeasureReaders,
} from '../../util/usage-chart.js';
import {usageClient} from '../../util/usage-client.js';
import {VirUsageBarChart} from './vir-usage-bar-chart.element.js';
import {renderCost, VirUsageBreakdown} from './vir-usage-breakdown.element.js';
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

function sumTotals(daily: ReadonlyArray<Readonly<DailyUsage>>) {
    return daily.reduce(
        (sum, entry) => {
            return {
                inputTokens: sum.inputTokens + entry.totals.inputTokens,
                outputTokens: sum.outputTokens + entry.totals.outputTokens,
                cacheReadTokens: sum.cacheReadTokens + entry.totals.cacheReadTokens,
                cacheWriteTokens: sum.cacheWriteTokens + entry.totals.cacheWriteTokens,
                costUsd: sum.costUsd + entry.totals.costUsd,
                realCostUsd: sum.realCostUsd + entry.totals.realCostUsd,
                hasEstimatedCost: sum.hasEstimatedCost || entry.totals.hasEstimatedCost,
                hasUnpricedTokens: sum.hasUnpricedTokens || entry.totals.hasUnpricedTokens,
            };
        },
        {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
            realCostUsd: 0,
            hasEstimatedCost: false,
            hasUnpricedTokens: false,
        },
    );
}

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

function createUsageViewState() {
    return {
        dayCount: 30,
        usage: undefined as
            | Readonly<{
                  authMethods: ReadonlyArray<Readonly<AuthMethodInfo>>;
                  daily: ReadonlyArray<Readonly<DailyUsage>>;
                  groups: ReadonlyArray<Readonly<UsageGroup>>;
                  models: ReadonlyArray<Readonly<ModelUsage>>;
              }>
            | undefined,
        planLimits: [] as ReadonlyArray<Readonly<PlanLimits>>,
        history: [] as ReadonlyArray<Readonly<PlanLimitPoint>>,
        loadError: undefined as string | undefined,
        isRefreshing: false,
        isDark: isDarkMode(),
        stopListening: undefined as (() => void) | undefined,
    };
}

type UsageViewState = ReturnType<typeof createUsageViewState>;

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

/** Loads the usage and plan-limit history of the view's selected range. */
async function loadUsage({
    state,
    updateState,
}: Readonly<{
    state: Readonly<Pick<UsageViewState, 'dayCount'>>;
    updateState: (newState: Partial<UsageViewState>) => void;
}>) {
    const dayCount = state.dayCount;
    try {
        const [
            usage,
            {points},
        ] = await Promise.all([
            usageClient.call('readUsage', {
                sinceDay: assertWrap.isDefined(listRecentDays(dayCount)[0]),
            }),
            usageClient.call('readPlanLimitHistory', {
                since: findRangeStart(dayCount),
            }),
        ]);
        /** A range picked while this loaded has its own load, which this mustn't undo. */
        if (state.dayCount === dayCount) {
            updateState({
                usage,
                history: points,
                loadError: undefined,
            });
        }
    } catch (error) {
        updateState({
            loadError: extractErrorMessage(error),
        });
    }
}

/** Plan limits, daily cost and tokens, and where the tokens went. */
export const VirUsageView = defineAppElement<{
    hourCycle: HourCycle | undefined;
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
            grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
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
    init({state, updateState}) {
        async function loadPlanLimits() {
            try {
                const {planLimits} = await usageClient.call('readPlanLimits', {});
                updateState({
                    planLimits,
                });
            } catch (error) {
                updateState({
                    loadError: extractErrorMessage(error),
                });
            }
        }

        void loadUsage({
            state,
            updateState,
        });
        void loadPlanLimits();
        const removers = [
            usageClient.listen('authMethodsChanged', async () => {
                await loadUsage({
                    state,
                    updateState,
                });
            }),
            usageClient.listen('usageRecorded', async () => {
                await loadUsage({
                    state,
                    updateState,
                });
            }),
            usageClient.listen('planLimitsChanged', async ({planLimits}) => {
                updateState({
                    planLimits,
                });
                await loadUsage({
                    state,
                    updateState,
                });
            }),
        ];
        const stopReconnectListener = usageClient.listenToReconnect(async () => {
            await Promise.all([
                loadUsage({
                    state,
                    updateState,
                }),
                loadPlanLimits(),
            ]);
        });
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
        state.stopListening?.();
    },
    render({inputs, state, updateState}) {
        const days = listRecentDays(state.dayCount);
        const daily = state.usage?.daily || [];
        const totals = sumTotals(daily);
        const authMethods = state.usage?.authMethods || [];
        const readPlanLimits = state.planLimits.filter((limits) => limits.windows.length);
        const chartedAuthMethods = authMethods.filter((authMethod) => {
            return (
                !authMethod.isHidden &&
                daily.some((entry) => entry.authMethodKey === authMethod.key)
            );
        });
        const chartedAuthMethodKeys = chartedAuthMethods.map((authMethod) => authMethod.key);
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
                            if (state.isRefreshing) {
                                return;
                            }
                            updateState({
                                isRefreshing: true,
                            });
                            try {
                                const {planLimits} = await usageClient.call(
                                    'refreshPlanLimits',
                                    {},
                                );
                                updateState({
                                    planLimits,
                                });
                            } catch (error) {
                                updateState({
                                    loadError: extractErrorMessage(error),
                                });
                            } finally {
                                updateState({
                                    isRefreshing: false,
                                });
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
                    <h2>Plan limits</h2>
                    ${readPlanLimits.length
                        ? nothing
                        : html`
                              <span class="muted">No plan's limits have been read yet.</span>
                          `}
                    <${VirUsagePlanLimits.assign({
                        planLimits: readPlanLimits,
                        authMethods,
                        history: state.history,
                        historyStartAt: findRangeStart(state.dayCount),
                        isDark: state.isDark,
                        hourCycle: inputs.hourCycle,
                    })}></${VirUsagePlanLimits}>
                </section>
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
                        ${listen(ViraDropdown.events.selectedValuesChange, async (event) => {
                            if (!state.usage) {
                                return;
                            }
                            const hiddenKeys = authMethods
                                .filter((authMethod) => !event.detail.includes(authMethod.key))
                                .map((authMethod) => authMethod.key);
                            updateState({
                                usage: {
                                    ...state.usage,
                                    authMethods: authMethods.map((authMethod) => {
                                        return {
                                            ...authMethod,
                                            isHidden: hiddenKeys.includes(authMethod.key),
                                        };
                                    }),
                                },
                            });
                            try {
                                await usageClient.call('setHiddenAuthMethods', {
                                    authMethodKeys: hiddenKeys,
                                });
                            } catch (error) {
                                updateState({
                                    loadError: extractErrorMessage(error),
                                });
                            }
                            await loadUsage({
                                state,
                                updateState,
                            });
                        })}
                    ></${ViraDropdown}>
                </div>
                <section>
                    <h2>Spending in the last ${state.dayCount} days</h2>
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
                    <div class="charts">
                        <section>
                            <h2>Daily cost</h2>
                            <${VirUsageBarChart.assign({
                                columnLabels: days.map(formatDay),
                                series: createSeries(
                                    UsageMeasure.RealCost,
                                    UsageMeasure.PlanCoveredCost,
                                ),
                                formatValue: measureFormatters[UsageMeasure.Cost],
                                stripedLabel: 'Covered by a plan',
                            })}></${VirUsageBarChart}>
                        </section>
                        <section>
                            <h2>Daily cost by auth method</h2>
                            <${VirUsageBarChart.assign({
                                columnLabels: days.map(formatDay),
                                series: chartedAuthMethods.map((authMethod, index) => {
                                    const isPlan = authMethod.authMethod === UsageAuthMethod.Plan;
                                    /**
                                     * Indexed among every auth method so hiding one recolors no
                                     * other.
                                     */
                                    const color = assertWrap.isDefined(
                                        authMethodColors[
                                            authMethods.indexOf(authMethod) %
                                                authMethodColors.length
                                        ],
                                    );
                                    return {
                                        /** A plan only bills what it spends past its limits. */
                                        label: isPlan
                                            ? `${authMethod.label}, past its limits`
                                            : authMethod.label,
                                        color: color[state.isDark ? 'dark' : 'light'],
                                        values: assertWrap.isDefined(authMethodCosts[index]).values,
                                        stripedPart: isPlan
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
                                stripedLabel: 'Covered by a plan',
                            })}></${VirUsageBarChart}>
                        </section>
                        <section>
                            <h2>Daily tokens</h2>
                            <${VirUsageBarChart.assign({
                                columnLabels: days.map(formatDay),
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
                                        ${getEnumValues(UsageProvider).flatMap((provider) => {
                                            return [
                                                html`
                                                    <th>
                                                        ${usageProviderLabels[provider]} token cost
                                                    </th>
                                                `,
                                                html`
                                                    <th>${usageProviderLabels[provider]} tokens</th>
                                                `,
                                            ];
                                        })}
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
                                                                return usage.provider === provider;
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
                                                        const providerTotals = sumTotals(entries);
                                                        return [
                                                            html`
                                                                <td>
                                                                    ${renderCost(providerTotals)}
                                                                </td>
                                                            `,
                                                            html`
                                                                <td>
                                                                    ${formatTokenCount(
                                                                        usageMeasureReaders[
                                                                            UsageMeasure.Tokens
                                                                        ](providerTotals),
                                                                    )}
                                                                </td>
                                                            `,
                                                        ];
                                                    },
                                                )}
                                                ${renderFastCost(
                                                    dayEntries.filter((usage) => {
                                                        return usage.speed !== UsageSpeed.Standard;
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
                                    ${(state.usage?.models || []).map((modelUsage) => {
                                        const price = modelUsage.price;
                                        return html`
                                            <tr>
                                                <td>
                                                    ${modelUsage.model}
                                                    ${price?.sinceDay
                                                        ? html`
                                                              <span class="muted">
                                                                  price since
                                                                  ${formatDay(price.sinceDay)}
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
                                                        usageMeasureReaders[UsageMeasure.Tokens](
                                                            modelUsage.totals,
                                                        ),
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
                                List prices now, in USD per million tokens at standard speed.
                            </span>
                        </details>
                    </div>
                </section>
                <section>
                    <h2>Where it went</h2>
                    <${VirUsageBreakdown.assign({
                        groups: state.usage?.groups || [],
                    })}></${VirUsageBreakdown}>
                </section>
            </div>
        `;
    },
});
