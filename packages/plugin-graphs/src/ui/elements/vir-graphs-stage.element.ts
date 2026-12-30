import {type PaneTab, toPaneGroupKey} from '@agent-storm/common';
import {
    addTab,
    type AppContext,
    closeTab,
    createTabId,
    createTabLayout,
    defineAppElement,
    isTabLayoutConsistent,
    listDisplayedTabIds,
    placeInLanes,
    promptTabName,
    renameTab,
    resolvePaneTabState,
    ScreenSize,
    type TabHostNewTabOption,
    type TabHostTab,
    type TabLayout,
    updateTabState,
    VirPaneTabLabel,
    VirTabHost,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, mapObjectValues, PromiseQueue} from '@augment-vir/common';
import {css, html, keyed, listen, nothing} from 'element-vir';
import {defineShape, enumShape, optionalShape} from 'object-shape-tester';
import {createSizedIcon, LucideChartLineIcon, ViraError, viraThemeByKeys} from 'vira';
import {type GraphsDashboard, graphsPluginId} from '../../graphs-api.js';
import {graphsClient} from '../../util/graphs-client.js';
import {GraphsTimeRange} from '../../util/graphs-time.js';
import {VirGraphsView} from './vir-graphs-view.element.js';

/** A Graphs tab's own state. */
const graphsTabStateShape = defineShape({
    /** Missing for the first dashboard. */
    dashboardId: optionalShape('', {
        alsoUndefined: true,
    }),
    timeRange: enumShape(GraphsTimeRange, GraphsTimeRange.Last24Hours),
});

const layoutKey = toPaneGroupKey({
    folder: undefined,
    scope: graphsPluginId,
});

const newTabOptions: ReadonlyArray<Readonly<TabHostNewTabOption>> = [
    {
        label: 'Graphs',
        kind: graphsPluginId,
        state: undefined,
    },
];

const graphsTabIcon = createSizedIcon(LucideChartLineIcon, 14);

function createGraphsStageState() {
    return {
        /** Undefined until they load. */
        dashboards: undefined as ReadonlyArray<Readonly<GraphsDashboard>> | undefined,
        error: undefined as string | undefined,
        /** The first layout, shown until the shared one has it. */
        createdLayout: undefined as Readonly<TabLayout> | undefined,
        /**
         * The tab id each mounted view's place in the DOM belongs to. Each view keeps its place,
         * since moving one would reset it.
         */
        mountLanes: [] as ReadonlyArray<string | undefined>,
        stopListening: undefined as (() => void) | undefined,
    };
}

type UpdateGraphsStageState = (
    newState: Partial<ReturnType<typeof createGraphsStageState>>,
) => void;

const dashboardSaveQueue = new PromiseQueue();
const latestDashboardReads = new WeakMap<HTMLElement, object>();
const latestDashboardSaves = new WeakMap<HTMLElement, object>();

async function loadDashboards({
    host,
    updateState,
    saveError,
}: Readonly<{
    host: HTMLElement;
    updateState: UpdateGraphsStageState;
    saveError?: string | undefined;
}>) {
    if (!host.isConnected) {
        return;
    }
    const read = {};
    latestDashboardReads.set(host, read);

    function isCurrentRead() {
        return host.isConnected && latestDashboardReads.get(host) === read;
    }

    function updateIfCurrent(newState: Parameters<UpdateGraphsStageState>[0]) {
        if (isCurrentRead()) {
            updateState(newState);
        }
    }

    if (dashboardSaveQueue.size) {
        await dashboardSaveQueue.waitUntilEmpty();
        if (!isCurrentRead()) {
            return;
        }
    }

    try {
        const {dashboards} = await graphsClient.call('readDashboards', {});
        updateIfCurrent({
            dashboards,
            error: saveError,
        });
    } catch (error) {
        updateIfCurrent({
            error: saveError || extractErrorMessage(error),
        });
    }
}

/** The Graphs page: tabs that split and stack, each showing its own dashboard and time range. */
export const VirGraphsStage = defineAppElement<{
    context: AppContext;
}>()({
    tagName: 'vir-graphs-stage',
    state: createGraphsStageState,
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            width: 100%;
            height: 100%;
        }

        ${ViraError} {
            padding: 4px 12px;
            font-size: 13px;
        }

        ${VirTabHost} {
            flex-grow: 1;
            min-height: 0;
        }

        .loading {
            padding: 24px;
            font-size: 13px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }
    `,
    init({host, updateState}) {
        const readParams = {
            host,
            updateState,
        };
        void loadDashboards(readParams);
        const removeChangeListener = graphsClient.listen('dashboardsChanged', async () => {
            await loadDashboards(readParams);
        });
        const removeReconnectListener = graphsClient.listenToReconnect(async () => {
            await loadDashboards(readParams);
        });
        updateState({
            stopListening() {
                removeReconnectListener();
                void removeChangeListener();
            },
        });
    },
    cleanup({host, state}) {
        latestDashboardReads.delete(host);
        latestDashboardSaves.delete(host);
        state.stopListening?.();
    },
    render({host, inputs, state, updateState}) {
        const uiLayout = inputs.context.uiLayout;
        const dashboards = state.dashboards;
        const errorTemplate = state.error
            ? html`
                  <${ViraError}>${state.error}</${ViraError}>
              `
            : nothing;
        if (!uiLayout.value.layout || !dashboards) {
            return html`
                ${errorTemplate}
                ${state.error
                    ? nothing
                    : html`
                          <div class="loading">Loading…</div>
                      `}
            `;
        }

        const sharedLayout = uiLayout.value.layout.tabLayouts[layoutKey];
        /** A stored layout the reducers can't trust is replaced, as if there were none. */
        const savedLayout =
            sharedLayout && isTabLayoutConsistent(sharedLayout)
                ? uiLayout.getTabLayout(layoutKey)
                : undefined;
        const layout =
            savedLayout ||
            state.createdLayout ||
            createTabLayout([
                [
                    {
                        id: createTabId(graphsPluginId),
                        kind: graphsPluginId,
                    },
                ],
            ]);
        if (!savedLayout && !state.createdLayout) {
            updateState({
                createdLayout: layout,
            });
            uiLayout.updateTabLayout({
                folder: layoutKey,
                update() {
                    return layout;
                },
            });
        }

        function writeLayout(change: (current: Readonly<TabLayout>) => Readonly<TabLayout>) {
            uiLayout.updateTabLayout({
                folder: layoutKey,
                update(current) {
                    return current && change(current);
                },
            });
        }

        /** Shows `changed` right away, then saves them. */
        async function saveDashboards(changed: ReadonlyArray<Readonly<GraphsDashboard>>) {
            const save = {};
            latestDashboardSaves.set(host, save);
            latestDashboardReads.delete(host);
            const nextDashboards = [
                ...changed,
            ];
            updateState({
                dashboards: nextDashboards,
                error: undefined,
            });
            try {
                await dashboardSaveQueue.add(() => {
                    return graphsClient.call('saveDashboards', {
                        dashboards: nextDashboards,
                    });
                });
            } catch (error) {
                if (!host.isConnected || latestDashboardSaves.get(host) !== save) {
                    return;
                }
                const saveError = extractErrorMessage(error);
                updateState({
                    error: saveError,
                });
                await loadDashboards({
                    host,
                    updateState,
                    saveError,
                });
            }
        }

        function readTab(tab: Readonly<PaneTab>) {
            const {dashboardId, timeRange} = resolvePaneTabState({
                tab,
                tabStateShape: graphsTabStateShape,
            });
            return {
                dashboard: dashboards?.find(({id}) => id === dashboardId) || dashboards?.[0],
                timeRange,
            };
        }

        function describeTab(tab: Readonly<PaneTab>): TabHostTab {
            const label = tab.name || readTab(tab).dashboard?.name || 'Graphs';
            return {
                label: html`
                    <${VirPaneTabLabel.assign({
                        label,
                        icon: graphsTabIcon,
                    })}></${VirPaneTabLabel}>
                `,
                isAvailable: true,
                menuEntries: [
                    {
                        content: 'Rename…',
                        onClick() {
                            const name = promptTabName(label);
                            if (name != undefined) {
                                writeLayout((current) => {
                                    return renameTab(current, {
                                        tabId: tab.id,
                                        name,
                                    });
                                });
                            }
                        },
                    },
                    {
                        content: 'Close',
                        onClick() {
                            writeLayout((current) => closeTab(current, tab.id));
                        },
                    },
                ],
            };
        }

        const isMobile = inputs.context.screenSize === ScreenSize.Mobile;
        const mountLanes = placeInLanes({
            lanes: state.mountLanes,
            keys: listDisplayedTabIds({
                layout,
                isAvailable(tabId) {
                    return !!layout.tabs[tabId];
                },
                isMobile,
            }),
        });
        if (!check.deepEquals(state.mountLanes, mountLanes)) {
            updateState({
                mountLanes,
            });
        }

        function renderView(tab: Readonly<PaneTab>) {
            function changeTabState(newState: Partial<typeof graphsTabStateShape.runtimeType>) {
                writeLayout((current) => {
                    return updateTabState(current, {
                        tabId: tab.id,
                        state: newState,
                    });
                });
            }

            return html`
                <${VirGraphsView.assign({
                    ...readTab(tab),
                    dashboards: dashboards || [],
                    hourCycle: inputs.context.hourCycle,
                })}
                    slot=${`tab-${tab.id}`}
                    ${listen(VirGraphsView.events.dashboardsChange, async (event) => {
                        await saveDashboards(event.detail);
                    })}
                    ${listen(VirGraphsView.events.dashboardIdChange, (event) => {
                        changeTabState({
                            dashboardId: event.detail,
                        });
                    })}
                    ${listen(VirGraphsView.events.timeRangeChange, (event) => {
                        changeTabState({
                            timeRange: event.detail,
                        });
                    })}
                ></${VirGraphsView}>
            `;
        }

        return html`
            ${errorTemplate}
            <${VirTabHost.assign({
                layout,
                tabs: mapObjectValues(layout.tabs, (tabId, tab) => describeTab(tab)),
                newTabOptions,
                isMobile,
            })}
                ${listen(VirTabHost.events.layoutChanged, (event) => {
                    uiLayout.updateTabLayout({
                        folder: layoutKey,
                        update() {
                            return event.detail;
                        },
                    });
                })}
                ${listen(VirTabHost.events.newTabRequested, (event) => {
                    const {kind, groupId, splitEdge} = event.detail;
                    const tabId = createTabId(kind);
                    writeLayout((current) => {
                        return addTab(current, {
                            tab: {
                                id: tabId,
                                kind,
                            },
                            groupId,
                            splitEdge,
                        });
                    });
                })}
            >
                ${mountLanes.map((tabId) => {
                    const tab = tabId == undefined ? undefined : layout.tabs[tabId];
                    return tab ? keyed(tab.id, renderView(tab)) : nothing;
                })}
            </${VirTabHost}>
        `;
    },
});
