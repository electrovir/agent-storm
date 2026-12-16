import {type PluginCallResponse} from '@agent-storm/common';
import {
    defineAppElement,
    type HourCycle,
    isDarkMode,
    listenToDarkMode,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    createCuid2,
    extractErrorMessage,
    getEnumValues,
    getObjectTypedEntries,
    groupArrayBy,
    omitObjectKeys,
} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {css, html, type HtmlInterpolation, listen, nothing, repeat} from 'element-vir';
import {
    LucideChartLineIcon,
    LucideImportIcon,
    LucideKeyRoundIcon,
    LucidePencilIcon,
    LucidePlusIcon,
    LucideRefreshCwIcon,
    LucideTrashIcon,
    LucideXIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraError,
    ViraLink,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {
    type ApiKey,
    type AwsApproval,
    dashboardColumnCount,
    type DataPanel,
    type metricsApi,
    type MetricsDashboard,
    type MetricsPanel,
    MetricsPanelKind,
    type MetricsSource,
    metricsSourceKinds,
    type TextPanel,
} from '../../metrics-api.js';
import {findOpenLayout} from '../../util/dashboard-layout.js';
import {metricsClient} from '../../util/metrics-client.js';
import {selectedDashboardSetting, timeRangeSetting} from '../../util/metrics-memory.js';
import {MetricsTimeRange, metricsTimeRanges} from '../../util/metrics-time.js';
import {VirMetricsDashboardModal} from './vir-metrics-dashboard-modal.element.js';
import {VirMetricsImportModal} from './vir-metrics-import-modal.element.js';
import {VirMetricsPanelEditor} from './vir-metrics-panel-editor.element.js';
import {VirMetricsPanel} from './vir-metrics-panel.element.js';
import {VirMetricsSourcesModal} from './vir-metrics-sources-modal.element.js';
import {VirMetricsTextPanel} from './vir-metrics-text-panel.element.js';

enum MetricsModal {
    NewDashboard = 'new-dashboard',
    EditDashboard = 'edit-dashboard',
    PanelEditor = 'panel-editor',
    Sources = 'sources',
    Import = 'import',
}

function createMetricsViewState() {
    return {
        dashboards: [] as ReadonlyArray<Readonly<MetricsDashboard>>,
        sources: [] as ReadonlyArray<Readonly<MetricsSource>>,
        apiKeys: [] as ReadonlyArray<Readonly<ApiKey>>,
        isLoaded: false,
        selectedDashboardId: selectedDashboardSetting.read(),
        timeRange: timeRangeSetting.read(),
        /** Epoch milliseconds the charts end at. Moving it reloads every panel. */
        endAt: Date.now(),
        error: undefined as string | undefined,
        notice: undefined as string | undefined,
        isDark: isDarkMode(),
        openModal: undefined as MetricsModal | undefined,
        /** The panel the panel editor edits. Unset to add one. */
        editingPanel: undefined as Readonly<DataPanel> | undefined,
        stopListening: undefined as (() => void) | undefined,
        /** The latest load error of each data panel whose data won't load, by panel id. */
        panelErrors: {} satisfies Readonly<Record<string, string>> as Readonly<
            Record<string, string>
        >,
        /** How to approve each AWS sign-in started here, by source id. Undefined while it starts. */
        awsApprovals: {} satisfies Readonly<Record<string, AwsApproval | undefined>> as Readonly<
            Record<string, AwsApproval | undefined>
        >,
    };
}

function isCloudWatchPanelOf({
    panel,
    source,
}: Readonly<{
    panel: Readonly<MetricsPanel>;
    source: Readonly<MetricsSource>;
}>) {
    return panel.kind === MetricsPanelKind.CloudWatch && panel.sourceId === source.id;
}

type UpdateMetricsViewState = (
    newState: Partial<ReturnType<typeof createMetricsViewState>>,
) => void;

/** Loads the sources and the API keys synced from them. */
async function loadSources({updateState}: Readonly<{updateState: UpdateMetricsViewState}>) {
    try {
        const [
            {sources},
            {apiKeys},
        ] = await Promise.all([
            metricsClient.call('readSources', {}),
            metricsClient.call('readApiKeys', {}),
        ]);
        updateState({
            sources,
            apiKeys,
        });
    } catch (error) {
        updateState({
            error: extractErrorMessage(error),
        });
    }
}

async function loadDashboards({updateState}: Readonly<{updateState: UpdateMetricsViewState}>) {
    try {
        const {dashboards} = await metricsClient.call('readDashboards', {});
        updateState({
            dashboards,
            isLoaded: true,
        });
    } catch (error) {
        updateState({
            error: extractErrorMessage(error),
            isLoaded: true,
        });
    }
}

/** Shows `dashboards` right away, then saves them. */
async function saveDashboards({
    dashboards,
    updateState,
}: Readonly<{
    dashboards: ReadonlyArray<Readonly<MetricsDashboard>>;
    updateState: UpdateMetricsViewState;
}>) {
    updateState({
        dashboards,
    });
    try {
        const saved = await metricsClient.call('saveDashboards', {
            dashboards: [
                ...dashboards,
            ],
        });
        updateState({
            dashboards: saved.dashboards,
        });
    } catch (error) {
        updateState({
            error: extractErrorMessage(error),
        });
        await loadDashboards({
            updateState,
        });
    }
}

function describeImport({
    dashboard,
    skippedWidgets,
    skippedMetricCount,
}: Readonly<PluginCallResponse<typeof metricsApi, 'importCloudWatchDashboard'>>) {
    return [
        `Imported ${dashboard.name}.`,
        skippedWidgets.length
            ? `Left out widgets this can't show: ${skippedWidgets
                  .map(({type, count}) => `${count} ${type}`)
                  .join(', ')}.`
            : undefined,
        skippedMetricCount > 0
            ? `Left out ${skippedMetricCount} ${skippedMetricCount === 1 ? 'metric' : 'metrics'} it can't read, such as from another region or account.`
            : undefined,
    ]
        .filter(check.isTruthy)
        .join(' ');
}

function renderBanner({
    message,
    isError,
    onDismiss,
}: Readonly<{
    message: string;
    isError: boolean;
    /** Unset for a banner that stays until its cause goes away. */
    onDismiss: (() => void) | undefined;
}>) {
    return html`
        <div class="banner">
            ${isError
                ? html`
                      <${ViraError}>${message}</${ViraError}>
                  `
                : html`
                      <span>${message}</span>
                  `}
            ${onDismiss
                ? html`
                      <${ViraButton.assign({
                          icon: LucideXIcon,
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                          color: ViraColorVariant.Neutral,
                      })}
                          ${tooltip('Dismiss')}
                          ${listen('click', onDismiss)}
                      ></${ViraButton}>
                  `
                : nothing}
        </div>
    `;
}

/** Dashboards of CloudWatch metrics and API key usage. */
export const VirMetricsView = defineAppElement<{
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-metrics-view',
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
            gap: 16px;
            width: 100%;
            max-width: 1600px;
            align-self: center;
            container-type: inline-size;
        }

        .toolbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px 24px;

            & .group {
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 8px;
            }

            & ${ViraDropdown} {
                min-width: 200px;
            }
        }

        .banner {
            display: flex;
            align-items: center;
            gap: 8px;
            box-sizing: border-box;
            min-height: 34px;
            padding: 4px 4px 4px 12px;
            border-radius: 8px;
            border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
            font-size: 13px;

            & > :first-child {
                flex-grow: 1;
            }

            & > ${ViraLink} {
                padding-right: 8px;
            }

            & .sign-in-code {
                font-family: monospace;
                font-weight: bold;
            }

            &.failed-charts {
                flex-direction: column;
                align-items: stretch;
            }

            & .failed-chart {
                display: flex;
                align-items: center;
                gap: 4px;

                & > span {
                    flex-grow: 1;
                }
            }
        }

        .empty {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 4px;
            padding: 48px 16px;
            text-align: center;
            border-radius: 8px;
            border: 1px dashed ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

            & p {
                margin: 0;
            }
        }

        .muted {
            font-size: 13px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .panels {
            display: grid;
            grid-template-columns: repeat(${dashboardColumnCount}, minmax(0, 1fr));
            grid-auto-rows: 40px;
            gap: 8px;
        }

        .cell {
            display: flex;
            min-width: 0;
            min-height: 0;
            grid-column: var(--column) / span var(--width);
            grid-row: var(--row) / span var(--height);

            & > * {
                flex-grow: 1;
            }

            /* Hidden rather than removed, so the panel keeps reloading and reappears once it works. */
            &.failed {
                display: none;
            }
        }

        @container (width < 720px) {
            .cell {
                grid-column: 1 / -1;
                grid-row: auto / span var(--height);
            }
        }
    `,
    state: createMetricsViewState,
    init({updateState}) {
        void loadSources({
            updateState,
        });
        void loadDashboards({
            updateState,
        });
        const removers = [
            metricsClient.listen('sourcesChanged', async () => {
                await loadSources({
                    updateState,
                });
            }),
            metricsClient.listen('keyUsageSynced', () => {
                updateState({
                    endAt: Date.now(),
                });
            }),
            metricsClient.listen('dashboardsChanged', async () => {
                await loadDashboards({
                    updateState,
                });
            }),
            metricsClient.listen('awsSignInEnded', () => {
                updateState({
                    awsApprovals: {},
                    endAt: Date.now(),
                });
            }),
        ];
        const stopReconnectListener = metricsClient.listenToReconnect(async () => {
            updateState({
                endAt: Date.now(),
            });
            await Promise.all([
                loadSources({
                    updateState,
                }),
                loadDashboards({
                    updateState,
                }),
            ]);
        });
        /** CloudWatch panels read live, so they only move forward when asked again. */
        const refreshInterval = globalThis.setInterval(
            () => {
                updateState({
                    endAt: Date.now(),
                });
            },
            convertDuration(
                {
                    minutes: 5,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        );
        const stopThemeListener = listenToDarkMode((isDark) => {
            updateState({
                isDark,
            });
        });
        updateState({
            isDark: isDarkMode(),
            stopListening() {
                globalThis.clearInterval(refreshInterval);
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
        const dashboard =
            state.dashboards.find((entry) => entry.id === state.selectedDashboardId) ||
            state.dashboards[0];
        const startAt =
            state.endAt -
            convertDuration(metricsTimeRanges[state.timeRange].duration, {
                milliseconds: true,
            }).milliseconds;

        function selectDashboard(id: string) {
            selectedDashboardSetting.write(id);
            updateState({
                selectedDashboardId: id,
            });
        }

        function openModal(modal: MetricsModal) {
            updateState({
                openModal: modal,
            });
        }

        function closeModal() {
            updateState({
                openModal: undefined,
                editingPanel: undefined,
            });
        }

        async function savePanels(panels: ReadonlyArray<Readonly<MetricsPanel>>) {
            if (!dashboard) {
                return;
            }
            await saveDashboards({
                dashboards: state.dashboards.map((entry) => {
                    return entry.id === dashboard.id
                        ? {
                              ...entry,
                              panels: [
                                  ...panels,
                              ],
                          }
                        : entry;
                }),
                updateState,
            });
        }

        const modalRenderers: Readonly<Record<MetricsModal, () => HtmlInterpolation>> = {
            [MetricsModal.NewDashboard]() {
                return html`
                    <${VirMetricsDashboardModal.assign({
                        dashboard: undefined,
                    })}
                        ${listen(VirMetricsDashboardModal.events.close, closeModal)}
                        ${listen(VirMetricsDashboardModal.events.save, async (event) => {
                            const id = createCuid2();
                            closeModal();
                            selectDashboard(id);
                            await saveDashboards({
                                dashboards: [
                                    ...state.dashboards,
                                    {
                                        id,
                                        name: event.detail,
                                        panels: [],
                                    },
                                ],
                                updateState,
                            });
                        })}
                    ></${VirMetricsDashboardModal}>
                `;
            },
            [MetricsModal.EditDashboard]() {
                return html`
                    <${VirMetricsDashboardModal.assign({
                        dashboard,
                    })}
                        ${listen(VirMetricsDashboardModal.events.close, closeModal)}
                        ${listen(VirMetricsDashboardModal.events.save, async (event) => {
                            closeModal();
                            await saveDashboards({
                                dashboards: state.dashboards.map((entry) => {
                                    return entry.id === dashboard?.id
                                        ? {
                                              ...entry,
                                              name: event.detail,
                                          }
                                        : entry;
                                }),
                                updateState,
                            });
                        })}
                        ${listen(VirMetricsDashboardModal.events.remove, async () => {
                            closeModal();
                            selectDashboard('');
                            await saveDashboards({
                                dashboards: state.dashboards.filter((entry) => {
                                    return entry.id !== dashboard?.id;
                                }),
                                updateState,
                            });
                        })}
                    ></${VirMetricsDashboardModal}>
                `;
            },
            [MetricsModal.PanelEditor]() {
                const panels = dashboard?.panels || [];
                const editingPanel = state.editingPanel;
                return html`
                    <${VirMetricsPanelEditor.assign({
                        panel: editingPanel,
                        newPanelLayout: findOpenLayout({
                            layouts: panels.map((panel) => panel.layout),
                            width: 12,
                            height: 6,
                        }),
                        sources: state.sources,
                        apiKeys: state.apiKeys,
                    })}
                        ${listen(VirMetricsPanelEditor.events.close, closeModal)}
                        ${listen(VirMetricsPanelEditor.events.save, async (event) => {
                            closeModal();
                            await savePanels(
                                editingPanel
                                    ? panels.map((panel) => {
                                          return panel.id === event.detail.id
                                              ? event.detail
                                              : panel;
                                      })
                                    : [
                                          ...panels,
                                          event.detail,
                                      ],
                            );
                        })}
                    ></${VirMetricsPanelEditor}>
                `;
            },
            [MetricsModal.Sources]() {
                return html`
                    <${VirMetricsSourcesModal.assign({
                        sources: state.sources,
                    })}
                        ${listen(VirMetricsSourcesModal.events.close, closeModal)}
                    ></${VirMetricsSourcesModal}>
                `;
            },
            [MetricsModal.Import]() {
                return html`
                    <${VirMetricsImportModal.assign({
                        sources: state.sources.filter((source) => {
                            return (
                                metricsSourceKinds[source.kind].panelKind ===
                                MetricsPanelKind.CloudWatch
                            );
                        }),
                    })}
                        ${listen(VirMetricsImportModal.events.close, closeModal)}
                        ${listen(VirMetricsImportModal.events.imported, async (event) => {
                            closeModal();
                            selectDashboard(event.detail.dashboard.id);
                            updateState({
                                notice: describeImport(event.detail),
                            });
                            await loadDashboards({
                                updateState,
                            });
                        })}
                    ></${VirMetricsImportModal}>
                `;
            },
        };

        async function removePanel({
            panel,
            confirmText,
        }: Readonly<{
            panel: Readonly<MetricsPanel>;
            confirmText: string;
        }>) {
            if (dashboard && globalThis.confirm(confirmText)) {
                await savePanels(
                    dashboard.panels.filter((entry) => {
                        return entry.id !== panel.id;
                    }),
                );
            }
        }

        function renderDataPanel(panel: Readonly<DataPanel>) {
            return html`
                <${VirMetricsPanel.assign({
                    panel,
                    startAt,
                    endAt: state.endAt,
                    isDark: state.isDark,
                    hourCycle: inputs.hourCycle,
                })}
                    ${listen(VirMetricsPanel.events.editClick, () => {
                        updateState({
                            openModal: MetricsModal.PanelEditor,
                            editingPanel: panel,
                        });
                    })}
                    ${listen(VirMetricsPanel.events.removeClick, async () => {
                        await removePanel({
                            panel,
                            confirmText: `Remove the chart "${panel.title}"?`,
                        });
                    })}
                    ${listen(VirMetricsPanel.events.loadResult, (event) => {
                        if (event.detail) {
                            updateState({
                                panelErrors: {
                                    ...state.panelErrors,
                                    [panel.id]: event.detail,
                                },
                            });
                        } else if (panel.id in state.panelErrors) {
                            updateState({
                                panelErrors: omitObjectKeys(state.panelErrors, [
                                    panel.id,
                                ]),
                            });
                        }
                    })}
                ></${VirMetricsPanel}>
            `;
        }

        /**
         * Panels of a signed-out source hide behind its sign-in banner instead of failing one by
         * one.
         */
        function readsSignedOutSource(panel: Readonly<MetricsPanel>) {
            return state.sources.some((source) => {
                return (
                    source.isSignedOut &&
                    isCloudWatchPanelOf({
                        panel,
                        source,
                    })
                );
            });
        }

        async function signInToSource(source: Readonly<MetricsSource>) {
            updateState({
                awsApprovals: {
                    ...state.awsApprovals,
                    [source.id]: undefined,
                },
            });
            try {
                const approval = await metricsClient.call('startAwsSignIn', {
                    sourceId: source.id,
                });
                updateState({
                    awsApprovals: {
                        ...state.awsApprovals,
                        [source.id]: approval,
                    },
                });
            } catch (error) {
                updateState({
                    awsApprovals: omitObjectKeys(state.awsApprovals, [
                        source.id,
                    ]),
                    error: extractErrorMessage(error),
                });
            }
        }

        function renderSignInBanner(source: Readonly<MetricsSource>) {
            const approval = state.awsApprovals[source.id];
            const isStarting = source.id in state.awsApprovals && !approval;
            return html`
                <div class="banner">
                    <${ViraError}>
                        AWS profile '${source.awsProfile}' needs you to sign in again.
                    </${ViraError}>
                    ${approval
                        ? html`
                              <span>
                                  Code
                                  <span class="sign-in-code">${approval.code}</span>
                              </span>
                              <${ViraLink.assign({
                                  link: {
                                      url: approval.url,
                                      newTab: true,
                                  },
                              })}>
                                  Open AWS sign-in page
                              </${ViraLink}>
                          `
                        : html`
                              <${ViraButton.assign({
                                  text: isStarting ? 'Starting…' : 'Sign in',
                                  buttonSize: ViraSize.Small,
                                  isDisabled: isStarting,
                              })}
                                  ${listen('click', async () => {
                                      if (!isStarting) {
                                          await signInToSource(source);
                                      }
                                  })}
                              ></${ViraButton}>
                          `}
                </div>
            `;
        }

        /** Failed charts are hidden, so this banner is where they're edited or removed. */
        function renderFailedChartsBanner({
            message,
            panels,
        }: Readonly<{
            message: string;
            panels: ReadonlyArray<Readonly<DataPanel>>;
        }>) {
            return html`
                <div class="banner failed-charts">
                    <${ViraError}>
                        ${panels.length} ${panels.length === 1 ? 'chart' : 'charts'} couldn't load:
                        ${message}
                    </${ViraError}>
                    ${repeat(
                        panels,
                        (panel) => panel.id,
                        (panel) => {
                            return html`
                                <div class="failed-chart">
                                    <span>${panel.title}</span>
                                    <${ViraButton.assign({
                                        icon: LucidePencilIcon,
                                        buttonSize: ViraSize.Small,
                                        buttonEmphasis: ViraEmphasis.Subtle,
                                        color: ViraColorVariant.Neutral,
                                    })}
                                        ${tooltip('Edit chart')}
                                        ${listen('click', () => {
                                            updateState({
                                                openModal: MetricsModal.PanelEditor,
                                                editingPanel: panel,
                                            });
                                        })}
                                    ></${ViraButton}>
                                    <${ViraButton.assign({
                                        icon: LucideTrashIcon,
                                        buttonSize: ViraSize.Small,
                                        buttonEmphasis: ViraEmphasis.Subtle,
                                        color: ViraColorVariant.Neutral,
                                    })}
                                        ${tooltip('Remove chart')}
                                        ${listen('click', async () => {
                                            await removePanel({
                                                panel,
                                                confirmText: `Remove the chart "${panel.title}"?`,
                                            });
                                        })}
                                    ></${ViraButton}>
                                </div>
                            `;
                        },
                    )}
                </div>
            `;
        }

        function renderTextPanel(panel: Readonly<TextPanel>) {
            return html`
                <${VirMetricsTextPanel.assign({
                    panel,
                })}
                    ${listen(VirMetricsTextPanel.events.removeClick, async () => {
                        await removePanel({
                            panel,
                            confirmText: 'Remove this text?',
                        });
                    })}
                ></${VirMetricsTextPanel}>
            `;
        }

        const panelRenderers = {
            [MetricsPanelKind.KeyUsage]: renderDataPanel,
            [MetricsPanelKind.CloudWatch]: renderDataPanel,
            [MetricsPanelKind.Text]: renderTextPanel,
        } satisfies {
            [Kind in MetricsPanelKind]: (
                panel: Readonly<
                    Extract<
                        MetricsPanel,
                        {
                            kind: Kind;
                        }
                    >
                >,
            ) => HtmlInterpolation;
        };

        function renderPanel(panel: Readonly<MetricsPanel>) {
            /** Each kind's renderer is only ever handed a panel of that kind. */
            const render = panelRenderers[panel.kind] satisfies (
                panel: any,
            ) => HtmlInterpolation as (panel: Readonly<MetricsPanel>) => HtmlInterpolation;
            return render(panel);
        }

        function renderDashboard() {
            const addSourceHint = state.sources.length
                ? nothing
                : html`
                      <p class="muted">
                          Add a Claude or OpenAI key, or an AWS profile, under Sources to have
                          something to chart.
                      </p>
                  `;
            if (!state.isLoaded) {
                return html`
                    <p class="muted">Loading…</p>
                `;
            } else if (!dashboard) {
                return html`
                    <div class="empty">
                        <p>Import a CloudWatch dashboard, or create one to chart API key usage.</p>
                        ${addSourceHint}
                    </div>
                `;
            } else if (dashboard.panels.length) {
                return html`
                    <div class="panels">
                        ${repeat(
                            dashboard.panels.toSorted((first, second) => {
                                return (
                                    first.layout.y - second.layout.y ||
                                    first.layout.x - second.layout.x
                                );
                            }),
                            (panel) => panel.id,
                            (panel) => {
                                return html`
                                    <div
                                        class=${panel.id in state.panelErrors ||
                                        readsSignedOutSource(panel)
                                            ? 'cell failed'
                                            : 'cell'}
                                        style=${css`
                                            --column: ${panel.layout.x + 1};
                                            --row: ${panel.layout.y + 1};
                                            --width: ${panel.layout.width};
                                            --height: ${panel.layout.height};
                                        `}
                                    >
                                        ${renderPanel(panel)}
                                    </div>
                                `;
                            },
                        )}
                    </div>
                `;
            } else {
                return html`
                    <div class="empty">
                        <p>Add a chart, or import a CloudWatch dashboard.</p>
                        ${addSourceHint}
                    </div>
                `;
            }
        }

        return html`
            <div class="content">
                <div class="toolbar">
                    <div class="group">
                        ${dashboard
                            ? html`
                                  <${ViraDropdown.assign({
                                      options: state.dashboards.map((entry) => {
                                          return {
                                              value: entry.id,
                                              label: entry.name,
                                          };
                                      }),
                                      selected: [
                                          dashboard.id,
                                      ],
                                  })}
                                      ${listen(
                                          ViraDropdown.events.selectedValuesChange,
                                          (event) => {
                                              const id = event.detail[0];
                                              if (id) {
                                                  selectDashboard(id);
                                              }
                                          },
                                      )}
                                  ></${ViraDropdown}>
                                  <${ViraButton.assign({
                                      icon: LucidePencilIcon,
                                      buttonSize: ViraSize.Small,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      ${tooltip('Rename or delete this dashboard')}
                                      ${listen('click', () => {
                                          openModal(MetricsModal.EditDashboard);
                                      })}
                                  ></${ViraButton}>
                              `
                            : nothing}
                        <${ViraButton.assign({
                            text: 'New dashboard',
                            icon: LucidePlusIcon,
                            buttonSize: ViraSize.Small,
                            buttonEmphasis: ViraEmphasis.Subtle,
                        })}
                            ${listen('click', () => {
                                openModal(MetricsModal.NewDashboard);
                            })}
                        ></${ViraButton}>
                    </div>
                    <div class="group">
                        <${ViraDropdown.assign({
                            options: getEnumValues(MetricsTimeRange).map((timeRange) => {
                                return {
                                    value: timeRange,
                                    label: metricsTimeRanges[timeRange].label,
                                };
                            }),
                            selected: [
                                state.timeRange,
                            ],
                        })}
                            ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                                const timeRange = event.detail[0];
                                if (check.isEnumValue(timeRange, MetricsTimeRange)) {
                                    timeRangeSetting.write(timeRange);
                                    updateState({
                                        timeRange,
                                        endAt: Date.now(),
                                    });
                                }
                            })}
                        ></${ViraDropdown}>
                        <${ViraButton.assign({
                            icon: LucideRefreshCwIcon,
                            buttonSize: ViraSize.Small,
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Neutral,
                        })}
                            ${tooltip('Refresh')}
                            ${listen('click', () => {
                                updateState({
                                    endAt: Date.now(),
                                });
                            })}
                        ></${ViraButton}>
                    </div>
                    <div class="group">
                        <${ViraButton.assign({
                            text: 'Add chart',
                            icon: LucideChartLineIcon,
                            buttonSize: ViraSize.Small,
                            isDisabled: !dashboard,
                        })}
                            ${listen('click', () => {
                                if (dashboard) {
                                    openModal(MetricsModal.PanelEditor);
                                }
                            })}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: 'Sources',
                            icon: LucideKeyRoundIcon,
                            buttonSize: ViraSize.Small,
                            buttonEmphasis: ViraEmphasis.Subtle,
                        })}
                            ${listen('click', () => {
                                openModal(MetricsModal.Sources);
                            })}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: 'Import',
                            icon: LucideImportIcon,
                            buttonSize: ViraSize.Small,
                            buttonEmphasis: ViraEmphasis.Subtle,
                        })}
                            ${tooltip('Import a CloudWatch dashboard')}
                            ${listen('click', () => {
                                openModal(MetricsModal.Import);
                            })}
                        ></${ViraButton}>
                    </div>
                </div>
                ${state.error
                    ? renderBanner({
                          message: state.error,
                          isError: true,
                          onDismiss() {
                              updateState({
                                  error: undefined,
                              });
                          },
                      })
                    : nothing}
                ${state.notice
                    ? renderBanner({
                          message: state.notice,
                          isError: false,
                          onDismiss() {
                              updateState({
                                  notice: undefined,
                              });
                          },
                      })
                    : nothing}
                ${state.sources
                    .filter((source) => {
                        return (
                            source.isSignedOut &&
                            dashboard?.panels.some((panel) => {
                                return isCloudWatchPanelOf({
                                    panel,
                                    source,
                                });
                            })
                        );
                    })
                    .map(renderSignInBanner)}
                ${getObjectTypedEntries(
                    groupArrayBy(
                        (dashboard?.panels || [])
                            .filter((panel) => panel.kind !== MetricsPanelKind.Text)
                            .filter((panel) => {
                                return (
                                    panel.id in state.panelErrors && !readsSignedOutSource(panel)
                                );
                            }),
                        (panel) => state.panelErrors[panel.id] || '',
                    ),
                ).map(
                    ([
                        message,
                        panels,
                    ]) => {
                        return renderFailedChartsBanner({
                            message,
                            panels,
                        });
                    },
                )}
                ${renderDashboard()}
            </div>
            ${state.openModal ? modalRenderers[state.openModal]() : nothing}
        `;
    },
});
