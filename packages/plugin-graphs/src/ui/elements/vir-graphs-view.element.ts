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
    type graphsApi,
    type GraphsDashboard,
    type GraphsPanel,
    GraphsPanelKind,
    type GraphsSource,
    graphsSourceKinds,
    type TextPanel,
} from '../../graphs-api.js';
import {findOpenLayout} from '../../util/dashboard-layout.js';
import {graphsClient} from '../../util/graphs-client.js';
import {selectedDashboardSetting, timeRangeSetting} from '../../util/graphs-memory.js';
import {GraphsTimeRange, graphsTimeRanges} from '../../util/graphs-time.js';
import {VirGraphsDashboardModal} from './vir-graphs-dashboard-modal.element.js';
import {VirGraphsImportModal} from './vir-graphs-import-modal.element.js';
import {VirGraphsPanelEditor} from './vir-graphs-panel-editor.element.js';
import {VirGraphsPanel} from './vir-graphs-panel.element.js';
import {VirGraphsSourcesModal} from './vir-graphs-sources-modal.element.js';
import {VirGraphsTextPanel} from './vir-graphs-text-panel.element.js';

enum GraphsModal {
    NewDashboard = 'new-dashboard',
    EditDashboard = 'edit-dashboard',
    PanelEditor = 'panel-editor',
    Sources = 'sources',
    Import = 'import',
}

function createGraphsViewState() {
    return {
        dashboards: [] as ReadonlyArray<Readonly<GraphsDashboard>>,
        sources: [] as ReadonlyArray<Readonly<GraphsSource>>,
        apiKeys: [] as ReadonlyArray<Readonly<ApiKey>>,
        isLoaded: false,
        selectedDashboardId: selectedDashboardSetting.read(),
        timeRange: timeRangeSetting.read(),
        /** Epoch milliseconds the charts end at. Moving it reloads every panel. */
        endAt: Date.now(),
        error: undefined as string | undefined,
        notice: undefined as string | undefined,
        isDark: isDarkMode(),
        openModal: undefined as GraphsModal | undefined,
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
    panel: Readonly<GraphsPanel>;
    source: Readonly<GraphsSource>;
}>) {
    return panel.kind === GraphsPanelKind.CloudWatch && panel.sourceId === source.id;
}

type UpdateGraphsViewState = (newState: Partial<ReturnType<typeof createGraphsViewState>>) => void;

/** Loads the sources and the API keys synced from them. */
async function loadSources({updateState}: Readonly<{updateState: UpdateGraphsViewState}>) {
    try {
        const [
            {sources},
            {apiKeys},
        ] = await Promise.all([
            graphsClient.call('readSources', {}),
            graphsClient.call('readApiKeys', {}),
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

async function loadDashboards({updateState}: Readonly<{updateState: UpdateGraphsViewState}>) {
    try {
        const {dashboards} = await graphsClient.call('readDashboards', {});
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
    dashboards: ReadonlyArray<Readonly<GraphsDashboard>>;
    updateState: UpdateGraphsViewState;
}>) {
    updateState({
        dashboards,
    });
    try {
        const saved = await graphsClient.call('saveDashboards', {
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
}: Readonly<PluginCallResponse<typeof graphsApi, 'importCloudWatchDashboard'>>) {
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
export const VirGraphsView = defineAppElement<{
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-graphs-view',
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
    state: createGraphsViewState,
    init({updateState}) {
        void loadSources({
            updateState,
        });
        void loadDashboards({
            updateState,
        });
        const removers = [
            graphsClient.listen('sourcesChanged', async () => {
                await loadSources({
                    updateState,
                });
            }),
            graphsClient.listen('keyUsageSynced', () => {
                updateState({
                    endAt: Date.now(),
                });
            }),
            graphsClient.listen('dashboardsChanged', async () => {
                await loadDashboards({
                    updateState,
                });
            }),
            graphsClient.listen('awsSignInEnded', () => {
                updateState({
                    awsApprovals: {},
                    endAt: Date.now(),
                });
            }),
        ];
        const stopReconnectListener = graphsClient.listenToReconnect(async () => {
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
            convertDuration(graphsTimeRanges[state.timeRange].duration, {
                milliseconds: true,
            }).milliseconds;

        function selectDashboard(id: string) {
            selectedDashboardSetting.write(id);
            updateState({
                selectedDashboardId: id,
            });
        }

        function openModal(modal: GraphsModal) {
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

        async function savePanels(panels: ReadonlyArray<Readonly<GraphsPanel>>) {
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

        const modalRenderers: Readonly<Record<GraphsModal, () => HtmlInterpolation>> = {
            [GraphsModal.NewDashboard]() {
                return html`
                    <${VirGraphsDashboardModal.assign({
                        dashboard: undefined,
                    })}
                        ${listen(VirGraphsDashboardModal.events.close, closeModal)}
                        ${listen(VirGraphsDashboardModal.events.save, async (event) => {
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
                    ></${VirGraphsDashboardModal}>
                `;
            },
            [GraphsModal.EditDashboard]() {
                return html`
                    <${VirGraphsDashboardModal.assign({
                        dashboard,
                    })}
                        ${listen(VirGraphsDashboardModal.events.close, closeModal)}
                        ${listen(VirGraphsDashboardModal.events.save, async (event) => {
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
                        ${listen(VirGraphsDashboardModal.events.remove, async () => {
                            closeModal();
                            selectDashboard('');
                            await saveDashboards({
                                dashboards: state.dashboards.filter((entry) => {
                                    return entry.id !== dashboard?.id;
                                }),
                                updateState,
                            });
                        })}
                    ></${VirGraphsDashboardModal}>
                `;
            },
            [GraphsModal.PanelEditor]() {
                const panels = dashboard?.panels || [];
                const editingPanel = state.editingPanel;
                return html`
                    <${VirGraphsPanelEditor.assign({
                        panel: editingPanel,
                        newPanelLayout: findOpenLayout({
                            layouts: panels.map((panel) => panel.layout),
                            width: 12,
                            height: 6,
                        }),
                        sources: state.sources,
                        apiKeys: state.apiKeys,
                    })}
                        ${listen(VirGraphsPanelEditor.events.close, closeModal)}
                        ${listen(VirGraphsPanelEditor.events.save, async (event) => {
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
                    ></${VirGraphsPanelEditor}>
                `;
            },
            [GraphsModal.Sources]() {
                return html`
                    <${VirGraphsSourcesModal.assign({
                        sources: state.sources,
                    })}
                        ${listen(VirGraphsSourcesModal.events.close, closeModal)}
                    ></${VirGraphsSourcesModal}>
                `;
            },
            [GraphsModal.Import]() {
                return html`
                    <${VirGraphsImportModal.assign({
                        sources: state.sources.filter((source) => {
                            return (
                                graphsSourceKinds[source.kind].panelKind ===
                                GraphsPanelKind.CloudWatch
                            );
                        }),
                    })}
                        ${listen(VirGraphsImportModal.events.close, closeModal)}
                        ${listen(VirGraphsImportModal.events.imported, async (event) => {
                            closeModal();
                            selectDashboard(event.detail.dashboard.id);
                            updateState({
                                notice: describeImport(event.detail),
                            });
                            await loadDashboards({
                                updateState,
                            });
                        })}
                    ></${VirGraphsImportModal}>
                `;
            },
        };

        async function removePanel({
            panel,
            confirmText,
        }: Readonly<{
            panel: Readonly<GraphsPanel>;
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
                <${VirGraphsPanel.assign({
                    panel,
                    startAt,
                    endAt: state.endAt,
                    isDark: state.isDark,
                    hourCycle: inputs.hourCycle,
                })}
                    ${listen(VirGraphsPanel.events.editClick, () => {
                        updateState({
                            openModal: GraphsModal.PanelEditor,
                            editingPanel: panel,
                        });
                    })}
                    ${listen(VirGraphsPanel.events.removeClick, async () => {
                        await removePanel({
                            panel,
                            confirmText: `Remove the chart "${panel.title}"?`,
                        });
                    })}
                    ${listen(VirGraphsPanel.events.loadResult, (event) => {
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
                ></${VirGraphsPanel}>
            `;
        }

        /**
         * Panels of a signed-out source hide behind its sign-in banner instead of failing one by
         * one.
         */
        function readsSignedOutSource(panel: Readonly<GraphsPanel>) {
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

        async function signInToSource(source: Readonly<GraphsSource>) {
            updateState({
                awsApprovals: {
                    ...state.awsApprovals,
                    [source.id]: undefined,
                },
            });
            try {
                const approval = await graphsClient.call('startAwsSignIn', {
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

        function renderSignInBanner(source: Readonly<GraphsSource>) {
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
                                                openModal: GraphsModal.PanelEditor,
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
                <${VirGraphsTextPanel.assign({
                    panel,
                })}
                    ${listen(VirGraphsTextPanel.events.removeClick, async () => {
                        await removePanel({
                            panel,
                            confirmText: 'Remove this text?',
                        });
                    })}
                ></${VirGraphsTextPanel}>
            `;
        }

        const panelRenderers = {
            [GraphsPanelKind.KeyUsage]: renderDataPanel,
            [GraphsPanelKind.CloudWatch]: renderDataPanel,
            [GraphsPanelKind.Text]: renderTextPanel,
        } satisfies {
            [Kind in GraphsPanelKind]: (
                panel: Readonly<
                    Extract<
                        GraphsPanel,
                        {
                            kind: Kind;
                        }
                    >
                >,
            ) => HtmlInterpolation;
        };

        function renderPanel(panel: Readonly<GraphsPanel>) {
            /** Each kind's renderer is only ever handed a panel of that kind. */
            const render = panelRenderers[panel.kind] satisfies (
                panel: any,
            ) => HtmlInterpolation as (panel: Readonly<GraphsPanel>) => HtmlInterpolation;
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
                                          openModal(GraphsModal.EditDashboard);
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
                                openModal(GraphsModal.NewDashboard);
                            })}
                        ></${ViraButton}>
                    </div>
                    <div class="group">
                        <${ViraDropdown.assign({
                            options: getEnumValues(GraphsTimeRange).map((timeRange) => {
                                return {
                                    value: timeRange,
                                    label: graphsTimeRanges[timeRange].label,
                                };
                            }),
                            selected: [
                                state.timeRange,
                            ],
                        })}
                            ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                                const timeRange = event.detail[0];
                                if (check.isEnumValue(timeRange, GraphsTimeRange)) {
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
                                    openModal(GraphsModal.PanelEditor);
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
                                openModal(GraphsModal.Sources);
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
                                openModal(GraphsModal.Import);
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
                            .filter((panel) => panel.kind !== GraphsPanelKind.Text)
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
