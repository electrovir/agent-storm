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
import {type AnyDuration, convertDuration} from 'date-vir';
import {
    css,
    defineElementEvent,
    html,
    type HtmlInterpolation,
    listen,
    nothing,
    repeat,
} from 'element-vir';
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
import {
    alignDown,
    GraphsTimeRange,
    graphsTimeRanges,
    maxKeyUsageBucketDuration,
} from '../../util/graphs-time.js';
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

const panelRefreshInterval = {
    milliseconds: 5 * 60_000,
} as const satisfies AnyDuration;

function createPanelEndTimes(endAt = Date.now()) {
    return {
        [GraphsPanelKind.KeyUsage]: endAt,
        [GraphsPanelKind.CloudWatch]: endAt,
    } satisfies Record<DataPanel['kind'], number>;
}

function createGraphsViewState() {
    return {
        sources: [] as ReadonlyArray<Readonly<GraphsSource>>,
        apiKeys: [] as ReadonlyArray<Readonly<ApiKey>>,
        panelEndTimes: createPanelEndTimes(),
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

type SourcesRead = Promise<PluginCallResponse<typeof graphsApi, 'readSourcesAndApiKeys'>>;

let queuedSourcesRead: SourcesRead | undefined;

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

/** One dashboard's charts, with the controls to pick, edit, and add dashboards. */
export const VirGraphsView = defineAppElement<{
    dashboards: ReadonlyArray<Readonly<GraphsDashboard>>;
    /** The one of `dashboards` to show. Undefined when there are none. */
    dashboard: Readonly<GraphsDashboard> | undefined;
    timeRange: GraphsTimeRange;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-graphs-view',
    events: {
        dashboardsChange: defineElementEvent<ReadonlyArray<Readonly<GraphsDashboard>>>(),
        /** Undefined when the shown dashboard is being deleted. */
        dashboardIdChange: defineElementEvent<string | undefined>(),
        timeRangeChange: defineElementEvent<GraphsTimeRange>(),
    },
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
    init({host, state, updateState}) {
        let latestSourcesRead: SourcesRead | undefined;
        const panelRefresh: {
            timer: ReturnType<typeof globalThis.setTimeout> | undefined;
            hasPendingKeyUsageRefresh: boolean;
        } = {
            timer: undefined,
            hasPendingKeyUsageRefresh: false,
        };

        function refreshVisiblePanels() {
            globalThis.clearTimeout(panelRefresh.timer);
            if (document.hidden) {
                return;
            }
            const now = Date.now();
            const nextRefreshAt =
                state.panelEndTimes[GraphsPanelKind.CloudWatch] + panelRefreshInterval.milliseconds;
            const refreshAll =
                now >= nextRefreshAt || now < state.panelEndTimes[GraphsPanelKind.CloudWatch];
            if (refreshAll || panelRefresh.hasPendingKeyUsageRefresh) {
                panelRefresh.hasPendingKeyUsageRefresh = false;
                updateState({
                    panelEndTimes: refreshAll
                        ? createPanelEndTimes(now)
                        : {
                              ...state.panelEndTimes,
                              [GraphsPanelKind.KeyUsage]: now,
                          },
                });
            }
            panelRefresh.timer = globalThis.setTimeout(
                refreshVisiblePanels,
                refreshAll ? panelRefreshInterval.milliseconds : nextRefreshAt - now,
            );
        }

        /** Loads the sources and the API keys synced from them. */
        async function loadSources() {
            if (!host.isConnected) {
                return;
            }
            const read = (queuedSourcesRead ||= Promise.resolve().then(() => {
                /** A notification arriving during a request can describe a newer snapshot. */
                queuedSourcesRead = undefined;
                return graphsClient.call('readSourcesAndApiKeys', {});
            }));
            if (latestSourcesRead === read) {
                return;
            }
            latestSourcesRead = read;

            function updateIfCurrent(newState: Parameters<typeof updateState>[0]) {
                if (host.isConnected && latestSourcesRead === read) {
                    updateState(newState);
                }
            }

            try {
                updateIfCurrent(await read);
            } catch (error) {
                updateIfCurrent({
                    error: extractErrorMessage(error),
                });
            }
        }

        void loadSources();
        const removers = [
            graphsClient.listen('sourcesChanged', loadSources),
            graphsClient.listen('keyUsageSynced', ({backfillEndAt}) => {
                panelRefresh.hasPendingKeyUsageRefresh ||=
                    backfillEndAt == undefined ||
                    backfillEndAt >
                        alignDown({
                            at:
                                state.panelEndTimes[GraphsPanelKind.KeyUsage] -
                                convertDuration(
                                    graphsTimeRanges[host.instanceInputs.timeRange].duration,
                                    {
                                        milliseconds: true,
                                    },
                                ).milliseconds,
                            periodMs: maxKeyUsageBucketDuration.milliseconds,
                        });
                refreshVisiblePanels();
            }),
            graphsClient.listen('awsSignInEnded', () => {
                updateState({
                    awsApprovals: {},
                    panelEndTimes: createPanelEndTimes(),
                });
            }),
        ];
        const stopReconnectListener = graphsClient.listenToReconnect(async () => {
            updateState({
                panelEndTimes: createPanelEndTimes(),
            });
            await loadSources();
        });
        document.addEventListener('visibilitychange', refreshVisiblePanels);
        refreshVisiblePanels();
        const stopThemeListener = listenToDarkMode((isDark) => {
            updateState({
                isDark,
            });
        });
        updateState({
            isDark: isDarkMode(),
            stopListening() {
                latestSourcesRead = undefined;
                globalThis.clearTimeout(panelRefresh.timer);
                document.removeEventListener('visibilitychange', refreshVisiblePanels);
                stopThemeListener();
                stopReconnectListener();
                void Promise.all(removers.map(async (remove) => await remove()));
            },
        });
    },
    cleanup({state}) {
        state.stopListening?.();
    },
    render({inputs, state, updateState, dispatch, events}) {
        const rangeDuration = convertDuration(graphsTimeRanges[inputs.timeRange].duration, {
            milliseconds: true,
        });

        function selectDashboard(id: string | undefined) {
            dispatch(
                new events.dashboardIdChange({
                    detail: id,
                }),
            );
        }

        function changeDashboards(dashboards: ReadonlyArray<Readonly<GraphsDashboard>>) {
            dispatch(
                new events.dashboardsChange({
                    detail: dashboards,
                }),
            );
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

        function savePanels(panels: ReadonlyArray<Readonly<GraphsPanel>>) {
            changeDashboards(
                inputs.dashboards.map((entry) => {
                    return entry.id === inputs.dashboard?.id
                        ? {
                              ...entry,
                              panels: [
                                  ...panels,
                              ],
                          }
                        : entry;
                }),
            );
        }

        const modalRenderers: Readonly<Record<GraphsModal, () => HtmlInterpolation>> = {
            [GraphsModal.NewDashboard]() {
                return html`
                    <${VirGraphsDashboardModal.assign({
                        dashboard: undefined,
                    })}
                        ${listen(VirGraphsDashboardModal.events.close, closeModal)}
                        ${listen(VirGraphsDashboardModal.events.save, (event) => {
                            const id = createCuid2();
                            closeModal();
                            selectDashboard(id);
                            changeDashboards([
                                ...inputs.dashboards,
                                {
                                    id,
                                    name: event.detail,
                                    panels: [],
                                },
                            ]);
                        })}
                    ></${VirGraphsDashboardModal}>
                `;
            },
            [GraphsModal.EditDashboard]() {
                return html`
                    <${VirGraphsDashboardModal.assign({
                        dashboard: inputs.dashboard,
                    })}
                        ${listen(VirGraphsDashboardModal.events.close, closeModal)}
                        ${listen(VirGraphsDashboardModal.events.save, (event) => {
                            closeModal();
                            changeDashboards(
                                inputs.dashboards.map((entry) => {
                                    return entry.id === inputs.dashboard?.id
                                        ? {
                                              ...entry,
                                              name: event.detail,
                                          }
                                        : entry;
                                }),
                            );
                        })}
                        ${listen(VirGraphsDashboardModal.events.remove, () => {
                            closeModal();
                            selectDashboard(undefined);
                            changeDashboards(
                                inputs.dashboards.filter((entry) => {
                                    return entry.id !== inputs.dashboard?.id;
                                }),
                            );
                        })}
                    ></${VirGraphsDashboardModal}>
                `;
            },
            [GraphsModal.PanelEditor]() {
                const panels = inputs.dashboard?.panels || [];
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
                        ${listen(VirGraphsPanelEditor.events.save, (event) => {
                            closeModal();
                            savePanels(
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
                        ${listen(VirGraphsImportModal.events.imported, (event) => {
                            closeModal();
                            selectDashboard(event.detail.dashboard.id);
                            updateState({
                                notice: describeImport(event.detail),
                            });
                        })}
                    ></${VirGraphsImportModal}>
                `;
            },
        };

        function removePanel({
            panel,
            confirmText,
        }: Readonly<{
            panel: Readonly<GraphsPanel>;
            confirmText: string;
        }>) {
            if (inputs.dashboard && globalThis.confirm(confirmText)) {
                savePanels(
                    inputs.dashboard.panels.filter((entry) => {
                        return entry.id !== panel.id;
                    }),
                );
            }
        }

        function renderDataPanel(panel: Readonly<DataPanel>) {
            return html`
                <${VirGraphsPanel.assign({
                    panel,
                    startAt: state.panelEndTimes[panel.kind] - rangeDuration.milliseconds,
                    endAt: state.panelEndTimes[panel.kind],
                    isDark: state.isDark,
                    hourCycle: inputs.hourCycle,
                })}
                    ${listen(VirGraphsPanel.events.editClick, () => {
                        updateState({
                            openModal: GraphsModal.PanelEditor,
                            editingPanel: panel,
                        });
                    })}
                    ${listen(VirGraphsPanel.events.removeClick, () => {
                        removePanel({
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

        const signedOutSources = state.sources.filter(({isSignedOut}) => isSignedOut);
        const signedOutSourceIds = signedOutSources.length
            ? new Set(signedOutSources.map(({id}) => id))
            : undefined;

        /**
         * Panels of a signed-out source hide behind its sign-in banner instead of failing one by
         * one.
         */
        function readsSignedOutSource(panel: Readonly<GraphsPanel>) {
            return (
                panel.kind === GraphsPanelKind.CloudWatch &&
                !!signedOutSourceIds?.has(panel.sourceId)
            );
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
                                        ${listen('click', () => {
                                            removePanel({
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
                    ${listen(VirGraphsTextPanel.events.removeClick, () => {
                        removePanel({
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
            if (!inputs.dashboard) {
                return html`
                    <div class="empty">
                        <p>Import a CloudWatch dashboard, or create one to chart API key usage.</p>
                        ${addSourceHint}
                    </div>
                `;
            } else if (inputs.dashboard.panels.length) {
                return html`
                    <div class="panels">
                        ${repeat(
                            inputs.dashboard.panels.toSorted((first, second) => {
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
                        ${inputs.dashboard
                            ? html`
                                  <${ViraDropdown.assign({
                                      options: inputs.dashboards.map((entry) => {
                                          return {
                                              value: entry.id,
                                              label: entry.name,
                                          };
                                      }),
                                      selected: [
                                          inputs.dashboard.id,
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
                                inputs.timeRange,
                            ],
                        })}
                            ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                                const timeRange = event.detail[0];
                                if (check.isEnumValue(timeRange, GraphsTimeRange)) {
                                    updateState({
                                        panelEndTimes: createPanelEndTimes(),
                                    });
                                    dispatch(
                                        new events.timeRangeChange({
                                            detail: timeRange,
                                        }),
                                    );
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
                                    panelEndTimes: createPanelEndTimes(),
                                });
                            })}
                        ></${ViraButton}>
                    </div>
                    <div class="group">
                        <${ViraButton.assign({
                            text: 'Add chart',
                            icon: LucideChartLineIcon,
                            buttonSize: ViraSize.Small,
                            isDisabled: !inputs.dashboard,
                        })}
                            ${listen('click', () => {
                                if (inputs.dashboard) {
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
                ${signedOutSources
                    .filter((source) => {
                        return inputs.dashboard?.panels.some((panel) => {
                            return (
                                panel.kind === GraphsPanelKind.CloudWatch &&
                                panel.sourceId === source.id
                            );
                        });
                    })
                    .map(renderSignInBanner)}
                ${getObjectTypedEntries(
                    groupArrayBy(
                        (inputs.dashboard?.panels || [])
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
