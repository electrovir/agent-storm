import {
    PaneStatus,
    restartPaneEndpoint,
    toPaneGroupKey,
    type FolderSessions,
    type PaneKind,
    type PaneSessionStatus,
    type PaneTab,
    type PluginPaneContribution,
    type SharedTabLayout,
    type TabState,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    filterMap,
    getObjectTypedValues,
    getOrSetFromMap,
    setOwnValue,
    type SelectFrom,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, guard, html, keyed, listen, nothing, type HtmlInterpolation} from 'element-vir';
import {
    createSizedIcon,
    LucideCircleQuestionMarkIcon,
    LucideTriangleExclamationPointIcon,
    tooltip,
    viraThemeByKeys,
    type ViraMenuItemEntry,
} from 'vira';
import {fetchApi} from '../../util/api-client.js';
import {isDebugLogEnabled, logDebug} from '../../util/debug-log.js';
import {createFolderSessions, type FolderSessionsObservable} from '../../util/folder-sessions.js';
import {placeInLanes, resolvePaneTabState} from '../../util/pane-layout.js';
import {paneRestartKey} from '../../util/pane-restarts.js';
import {
    PaneMounting,
    SettingsSection,
    type AnyPaneDefinition,
    type AppContext,
    type NewTabRequest,
    type PaneGroupExtensionInputs,
    type PaneGroupView,
    type SessionTab,
} from '../../util/plugin-api.js';
import {ScreenSize} from '../../util/screen-size.js';
import {
    addTab,
    closeTab,
    createDefaultTabLayout,
    createTabId,
    createTabLayout,
    extractTabSelection,
    findSessionPaneKind,
    findTabGroupId,
    isTabLayoutConsistent,
    listDisplayedTabIds,
    moveTab,
    renameTab,
    sessionPaneKinds,
    showTabKind,
    splitTab,
    syncSessionTabs,
    toSessionTabId,
    type TabLayout,
} from '../../util/tab-layout.js';
import {defineAppElement} from '../define-app-element.js';
import {VirPaneTabLabel} from './vir-pane-tab-label.element.js';
import {VirTabHost, type TabHostNewTabOption, type TabHostTab} from './vir-tab-host.element.js';

const missingPaneIcon = createSizedIcon(LucideCircleQuestionMarkIcon, 14);
const pendingPaneIcon = createSizedIcon(LucideTriangleExclamationPointIcon, 14);
/** Each pending pane's label, so renders reuse one template result per pane object. */
const pendingPaneLabels = new WeakMap<
    Readonly<PluginPaneContribution>,
    TabHostNewTabOption['label']
>();
const newTabOptionsByPane = new WeakMap<
    AnyPaneDefinition,
    Readonly<{
        label: string;
        icon: AnyPaneDefinition['icon'];
        option: TabHostNewTabOption;
    }>
>();
const newTabOptionsByGroup = new WeakMap<
    FolderSessionsObservable,
    ReadonlyArray<TabHostNewTabOption>
>();
const tabDisplaysByGroup = new WeakMap<
    FolderSessionsObservable,
    Readonly<{
        tabs: ReadonlyArray<Readonly<PaneTab>>;
        displays: Readonly<Record<PaneTab['id'], Readonly<TabHostTab>>>;
    }>
>();

function readTabDisplays({
    folderSessions,
    tabs,
    describeTab,
}: Readonly<{
    folderSessions: FolderSessionsObservable;
    tabs: ReadonlyArray<Readonly<PaneTab>>;
    describeTab: (tab: Readonly<PaneTab>) => TabHostTab;
}>) {
    const cached = tabDisplaysByGroup.get(folderSessions);
    const previous = cached?.tabs === tabs ? cached.displays : undefined;
    let changed: Record<PaneTab['id'], Readonly<TabHostTab>> | undefined;
    tabs.forEach((tab) => {
        const display = describeTab(tab);
        const oldDisplay = previous?.[tab.id];
        if (
            !oldDisplay ||
            oldDisplay.label !== display.label ||
            oldDisplay.icon !== display.icon ||
            oldDisplay.isAvailable !== display.isAvailable ||
            oldDisplay.menuEntries !== display.menuEntries
        ) {
            changed ||= {
                ...previous,
            };
            setOwnValue(changed, tab.id, display);
        }
    });
    if (!changed && previous) {
        return previous;
    }
    const displays = changed || {};
    tabDisplaysByGroup.set(folderSessions, {
        tabs,
        displays,
    });
    return displays;
}

function readNewTabOption(
    pane: AnyPaneDefinition,
    label: string,
    tabState: TabHostNewTabOption['state'],
) {
    const cached = newTabOptionsByPane.get(pane);
    if (
        cached?.label === label &&
        cached.icon === pane.icon &&
        cached.option.kind === pane.id &&
        cached.option.state === tabState
    ) {
        return cached.option;
    }
    const option: TabHostNewTabOption = {
        label: html`
            <${VirPaneTabLabel.assign({
                label,
                icon: pane.icon,
            })}></${VirPaneTabLabel}>
        `,
        kind: pane.id,
        state: tabState,
    };
    newTabOptionsByPane.set(pane, {
        label,
        icon: pane.icon,
        option,
    });
    return option;
}

/** The last selection logged per pane group, so each render doesn't log an unchanged one. */
const loggedSelections = new Map<string, string>();
const sharedLayoutConsistency = new WeakMap<Readonly<SharedTabLayout>, boolean>();
const unloadedIdSetsByList = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();
const syncedTabTablesBySessions = new WeakMap<
    Readonly<FolderSessions>,
    WeakSet<Readonly<TabLayout['tabs']>>
>();
const sessionIdsByList = new WeakMap<Readonly<FolderSessions[PaneKind]>, ReadonlyArray<string>>();
const sessionTabsBySnapshot = new WeakMap<
    Readonly<FolderSessions>,
    ReadonlyMap<string, SessionTab> | undefined
>();
const emptySessionStatuses: ReadonlyArray<Readonly<PaneSessionStatus>> = [];
const sessionStatusesBySnapshot = new WeakMap<
    ReadonlyArray<Readonly<PaneSessionStatus>>,
    ReadonlyMap<string, PaneStatus>
>();
const sessionMenusByGroup = new WeakMap<
    FolderSessionsObservable,
    WeakMap<SessionTab, Readonly<{label: string; entries: ReadonlyArray<ViraMenuItemEntry>}>>
>();
const defaultPaneMenusByTab = new WeakMap<
    Readonly<PaneTab>,
    Readonly<{
        label: string;
        definition: AnyPaneDefinition;
        tabState: Readonly<TabState>;
        confirmCloseContext: AppContext | undefined;
        uiLayout: AppContext['uiLayout'];
        layoutKey: string;
        entries: ReadonlyArray<ViraMenuItemEntry>;
    }>
>();
const missingPaneDisplaysByTab = new WeakMap<
    Readonly<PaneTab>,
    Readonly<{
        label: string;
        uiLayout: AppContext['uiLayout'];
        layoutKey: string;
        display: TabHostTab;
    }>
>();
type PaneTabLabelInputs = Readonly<
    SelectFrom<
        typeof VirPaneTabLabel.InputsType,
        {
            label: true;
            icon: true;
            iconContent: true;
            labelContent: true;
        }
    > & {
        tooltipLabel: string | undefined;
    }
>;
const paneTabLabels = new WeakMap<
    Readonly<PaneTab>,
    Readonly<PaneTabLabelInputs & {binding: TabHostTab['label']}>
>();
const sessionTabDisplays = new WeakMap<
    SessionTab,
    Readonly<{
        label: string;
        icon: AnyPaneDefinition['icon'];
        status: PaneStatus;
        tooltipLabel: string | undefined;
        display: TabHostTab;
    }>
>();
const kindTooltipsByTab = new WeakMap<
    Readonly<PaneTab | SessionTab>,
    Readonly<{kindLabel: string; binding: HtmlInterpolation}>
>();

const paneDefinitionsBySnapshot = new WeakMap<
    AppContext['panes'],
    Readonly<Record<string, AnyPaneDefinition | undefined>>
>();
const shownTabIdsBySnapshot = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();
const tabListsByTable = new WeakMap<
    Readonly<TabLayout['tabs']>,
    ReadonlyArray<Readonly<PaneTab>>
>();
const checkedExtensionsByRuns = new WeakMap<
    PaneGroupView['extensionRuns'],
    AppContext['paneGroupExtensions']
>();

/** Each extension's state for one pane group, re-rendering the pane group whenever one changes. */
function startExtensionRuns({
    extensions,
    folder,
    layoutKey,
    context,
    folderSessions,
    host,
}: Readonly<{
    extensions: AppContext['paneGroupExtensions'];
    folder: string;
    layoutKey: string;
    context: AppContext;
    folderSessions: FolderSessionsObservable;
    host: Readonly<SelectFrom<HTMLElement & {requestUpdate(): void}, {requestUpdate: true}>>;
}>) {
    const extensionRuns: PaneGroupView['extensionRuns'] = arrayToObject(extensions, (extension) => {
        return {
            key: extension.id,
            value: extension.create({
                folder,
                layoutKey,
                context,
                folderSessions,
            }),
        };
    });
    return {
        extensionRuns,
        /** Element-vir only watches observables held directly in state, not inside a record. */
        extensionListeners: getObjectTypedValues(extensionRuns).map((run) => {
            return run.listen(false, () => {
                host.requestUpdate();
            });
        }),
    };
}

/** Names a renamed tab's kind, which its name hides. An unnamed tab already shows its kind. */
function readKindTooltip(tab: Readonly<PaneTab | SessionTab>, kindLabel: string | undefined) {
    if (kindLabel == undefined) {
        return nothing;
    }
    const cached = kindTooltipsByTab.get(tab);
    if (cached?.kindLabel === kindLabel) {
        return cached.binding;
    }
    const binding = guard([kindLabel], () => {
        return tooltip(kindLabel, {
            delay: {
                milliseconds: 100,
            },
        });
    });
    kindTooltipsByTab.set(tab, {
        kindLabel,
        binding,
    });
    return binding;
}

function readPaneTabLabel(
    tab: Readonly<PaneTab>,
    {label, icon, iconContent, labelContent, tooltipLabel}: PaneTabLabelInputs,
) {
    const cached = paneTabLabels.get(tab);
    if (
        cached?.label === label &&
        cached.icon === icon &&
        cached.iconContent === iconContent &&
        cached.labelContent === labelContent &&
        cached.tooltipLabel === tooltipLabel
    ) {
        return cached.binding;
    }
    const binding = guard(
        [
            label,
            icon,
            iconContent,
            labelContent,
            tooltipLabel,
        ],
        () => {
            return html`
                <${VirPaneTabLabel.assign({
                    label,
                    icon,
                    iconContent,
                    labelContent,
                })}
                    ${readKindTooltip(tab, tooltipLabel)}
                ></${VirPaneTabLabel}>
            `;
        },
    );
    paneTabLabels.set(tab, {
        label,
        icon,
        iconContent,
        labelContent,
        tooltipLabel,
        binding,
    });
    return binding;
}

/** A folder's tabs: its sessions and every plugin's panes. */
export const VirPaneGroup = defineAppElement<{
    folder: string;
    /** True when this pane-group is the user's currently focused folder. */
    active: boolean;
    context: AppContext;
    /** What this folder's parent hands each plugin's pane group extension, by extension id. */
    extensionInputs?: PaneGroupExtensionInputs | undefined;
    /**
     * Sets this pane group apart from the folder's own: it keeps its own tabs and its own
     * terminals, which still open in the folder. Empty for the folder's own pane group.
     */
    scope?: string | undefined;
    /**
     * What a pane group with no saved layout starts with, instead of the folder's defaults: one
     * list of tabs per group, each showing its first tab.
     */
    defaultTabs?:
        | ReadonlyArray<ReadonlyArray<Readonly<SelectFrom<PaneTab, {kind: true; state: true}>>>>
        | undefined;
    /**
     * Puts the first tab of a terminal kind in the active group, instead of a new group split off
     * to its right.
     */
    isNewSessionKindInActiveGroup?: boolean | undefined;
}>()({
    tagName: 'vir-pane-group',
    state() {
        return {
            /** Created in `init`, which has the folder. */
            folderSessions: undefined as FolderSessionsObservable | undefined,
            /** Each extension's state, created in `init` and destroyed with the pane group. */
            extensionRuns: {} as PaneGroupView['extensionRuns'],
            extensionListeners: [] as ReadonlyArray<() => void>,
            /** Every tab that has been on screen, for panes that stay mounted once shown. */
            shownTabIds: [] as ReadonlyArray<string>,
            /**
             * Each mounted tab's mount key at a fixed position among the tab host's children. Lit's
             * `repeat` would move a kept child when others leave and arrive in the same render, and
             * a moved custom element disconnects, which reruns its `init`: an AI Chat would reload
             * its thread each time a shell tab listed before it is swapped for another.
             */
            mountLanes: [] as ReadonlyArray<string | undefined>,
            /**
             * Per-session remount counters. Bumping one remounts its `VirTerminal`, which is how a
             * restart gets a fresh socket: the terminal connects in `onDomCreated`, which doesn't
             * re-run for a reused element.
             */
            restartKeys: {} as Readonly<Record<string, number | undefined>>,
            /**
             * The session just created here, whose terminal grabs focus when it mounts. Cleared by
             * the next `focusin`, so showing that tab again later doesn't steal focus.
             */
            sessionToFocus: undefined as string | undefined,
            /** The tab in the pane group the user last focused. */
            focusedTabId: undefined as string | undefined,
            /**
             * The layout this pane group created for its folder, shown if the server later drops
             * it. The server only drops a folder's layout once the folder is deleted or its state
             * moves, and it refuses to save one back, so creating another would repeat on every
             * save.
             */
            createdLayout: undefined as Readonly<TabLayout> | undefined,
        };
    },
    init({inputs, updateState, host}) {
        const folderSessions = createFolderSessions({
            folder: inputs.folder,
            scope: inputs.scope,
        });
        const extensions = inputs.context.paneGroupExtensions;
        updateState({
            folderSessions,
            ...(extensions.length
                ? startExtensionRuns({
                      extensions,
                      folder: inputs.folder,
                      layoutKey: toPaneGroupKey(inputs),
                      context: inputs.context,
                      folderSessions,
                      host,
                  })
                : undefined),
        });
    },
    cleanup({state}) {
        state.folderSessions?.destroy();
        state.extensionListeners.forEach((removeListener) => removeListener());
        getObjectTypedValues(state.extensionRuns).forEach((run) => run.destroy());
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            width: 100%;
            height: 100%;
        }

        .session-error {
            padding: 2px 6px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            font-size: 11px;
        }

        ${VirTabHost} {
            flex-grow: 1;
            min-height: 0;
        }

        .tab-content {
            position: relative;
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            min-width: 0;
        }
    `,
    render({inputs, state, updateState, host}) {
        const {folderSessions} = state;
        if (!folderSessions) {
            return '';
        }
        const uiLayout = inputs.context.uiLayout;
        const folderData = inputs.context.folderData.value;
        const info = folderData.folderInfo.get(inputs.folder);
        const sessionStatuses = info?.sessionStatuses.length
            ? info.sessionStatuses
            : emptySessionStatuses;
        const sessions = folderSessions.value.sessions;
        const sessionError = folderSessions.value.error;

        folderSessions.sync({
            sessionStatuses,
            watchSessionId: info?.watchMode.sessionId || '',
            folderListing: folderData.live?.listing,
        });

        const errorLine = sessionError
            ? html`
                  <div class="session-error" role="alert">${sessionError}</div>
              `
            : nothing;

        if (!sessions || !uiLayout.value.layout) {
            return html`
                ${errorLine}
            `;
        }

        const layoutKey = toPaneGroupKey(inputs);
        const sharedLayout = uiLayout.value.layout.tabLayouts[layoutKey];
        const isMobile = inputs.context.screenSize === ScreenSize.Mobile;
        const extensionInputs = inputs.extensionInputs || {};

        function writeLayout(change: (current: Readonly<TabLayout>) => Readonly<TabLayout>) {
            uiLayout.updateTabLayout({
                folder: layoutKey,
                update(current) {
                    return current && change(current);
                },
            });
        }

        const syncedTabTables = getOrSetFromMap(syncedTabTablesBySessions, sessions, () => {
            return new WeakSet();
        });

        function syncAllSessionTabs(layout: Readonly<TabLayout>) {
            if (syncedTabTables.has(layout.tabs)) {
                return layout;
            }
            const syncedLayout = sessionPaneKinds.reduce((current: Readonly<TabLayout>, kind) => {
                const sessionList = sessions?.[kind];
                return syncSessionTabs(current, {
                    kind,
                    sessionIds: sessionList
                        ? getOrSetFromMap(sessionIdsByList, sessionList, () => {
                              return sessionList.map(({id}) => id);
                          })
                        : [],
                    isNewKindInActiveGroup: inputs.isNewSessionKindInActiveGroup,
                });
            }, layout);
            if (syncedLayout === layout) {
                syncedTabTables.add(layout.tabs);
            }
            return syncedLayout;
        }

        /** A stored layout the reducers can't trust is replaced, as if the folder had none. */
        const isSharedLayoutConsistent = sharedLayout
            ? getOrSetFromMap(sharedLayoutConsistency, sharedLayout, () => {
                  return isTabLayoutConsistent(sharedLayout);
              })
            : undefined;
        const baseLayout = isSharedLayoutConsistent ? uiLayout.getTabLayout(layoutKey) : undefined;
        const keptLayout = sharedLayout ? undefined : state.createdLayout;
        const isCreatingLayout = !baseLayout && !keptLayout;
        /** A pane's `defaultPlacement` is in its plugin's code, so a first layout waits on it. */
        if (isCreatingLayout) {
            const unloadedIds = inputs.context.plugins.value.unloadedIds;
            if (unloadedIds.length) {
                const unloadedIdSet = getOrSetFromMap(unloadedIdSetsByList, unloadedIds, () => {
                    return new Set(unloadedIds);
                });
                const unloadedPaneIds = filterMap(
                    inputs.context.panes,
                    ({id}) => (unloadedIdSet.has(id) ? id : undefined),
                    check.isDefined,
                );
                if (unloadedPaneIds.length) {
                    inputs.context.plugins.requestContributions(unloadedPaneIds);
                    return html`
                        ${errorLine}
                    `;
                }
            }
        }
        const initialLayout =
            baseLayout ||
            keptLayout ||
            uiLayout.takeShowRequests(layoutKey).reduce(
                (layout: Readonly<TabLayout>, kind) => showTabKind(layout, kind),
                inputs.defaultTabs
                    ? createTabLayout(
                          inputs.defaultTabs.map((groupTabs) => {
                              return groupTabs.map((tab) => {
                                  return {
                                      ...tab,
                                      id: createTabId(tab.kind),
                                  };
                              });
                          }),
                      )
                    : createDefaultTabLayout({
                          sessions,
                          panes: inputs.context.panes,
                          extensionInputs,
                      }),
            );
        if (isCreatingLayout) {
            if (isDebugLogEnabled()) {
                logDebug('paneGroup.render without base layout', {
                    folder: inputs.folder,
                    hasSharedLayout: !!sharedLayout,
                    isConsistent: isSharedLayoutConsistent,
                });
            }
            updateState({
                createdLayout: initialLayout,
            });
            uiLayout.updateTabLayout({
                folder: layoutKey,
                update() {
                    return initialLayout;
                },
            });
        }
        const layout = syncAllSessionTabs(initialLayout);
        /** Traces tab selections that revert, while debug logging is on. */
        if (isDebugLogEnabled()) {
            const selection = extractTabSelection(layout);
            const renderedSelection = JSON.stringify(selection);
            if (loggedSelections.get(layoutKey) !== renderedSelection) {
                loggedSelections.set(layoutKey, renderedSelection);
                logDebug('paneGroup.render selection', {
                    folder: inputs.folder,
                    isActive: inputs.active,
                    selection,
                    windowSelection: uiLayout.value.selections[layoutKey],
                    serverSelection: uiLayout.value.layout.tabSelections[layoutKey],
                });
            }
        }
        /**
         * Only the window the user is in writes session changes back, so a window still holding an
         * older session list can't close the tab of a session another window just opened.
         */
        if (
            baseLayout &&
            layout !== baseLayout &&
            inputs.active &&
            document.visibilityState === 'visible'
        ) {
            writeLayout((current) => {
                return current === baseLayout ? layout : syncAllSessionTabs(current);
            });
        }

        /**
         * A map keeps the last value for a key, so walk backward to keep the first match, instead
         * of reversing a copy of each list.
         */
        const sessionTabsById = getOrSetFromMap(sessionTabsBySnapshot, sessions, () => {
            if (!sessionPaneKinds.some((kind) => sessions[kind].length)) {
                return undefined;
            }
            return sessionPaneKinds.reduce((sessionIndex, kind) => {
                return sessions[kind].reduceRight((indexedSessions, session) => {
                    return indexedSessions.set(
                        toSessionTabId({
                            kind,
                            sessionId: session.id,
                        }),
                        {
                            kind,
                            session,
                        },
                    );
                }, sessionIndex);
            }, new Map<string, SessionTab>());
        });
        const statusByTabId =
            sessionStatuses.length && sessionTabsById?.size
                ? getOrSetFromMap(sessionStatusesBySnapshot, sessionStatuses, () => {
                      return sessionStatuses.reduceRight((statuses, {kind, sessionId, status}) => {
                          return statuses.set(
                              toSessionTabId({
                                  kind,
                                  sessionId,
                              }),
                              status,
                          );
                      }, new Map<string, PaneStatus>());
                  })
                : undefined;

        /** A plugin that loads after this pane group mounted brings its extension then. */
        const extensions = inputs.context.paneGroupExtensions;
        const lateExtensions =
            !extensions.length || checkedExtensionsByRuns.get(state.extensionRuns) === extensions
                ? undefined
                : extensions.filter((extension) => {
                      return !Object.hasOwn(state.extensionRuns, extension.id);
                  });
        const lateRuns = lateExtensions?.length
            ? startExtensionRuns({
                  extensions: lateExtensions,
                  folder: inputs.folder,
                  layoutKey,
                  context: inputs.context,
                  folderSessions,
                  host,
              })
            : undefined;
        const extensionRuns = lateRuns
            ? {
                  ...state.extensionRuns,
                  ...lateRuns.extensionRuns,
              }
            : state.extensionRuns;
        if (lateExtensions) {
            checkedExtensionsByRuns.set(extensionRuns, extensions);
        }
        if (lateRuns) {
            updateState({
                extensionRuns,
                extensionListeners: [
                    ...state.extensionListeners,
                    ...lateRuns.extensionListeners,
                ],
            });
        }

        const view: PaneGroupView = {
            folder: inputs.folder,
            scope: inputs.scope,
            context: inputs.context,
            isActive: inputs.active,
            isMobile,
            layout,
            extensionInputs,
            extensionRuns,
            writeLayout,
            openNewTab,
            sessionToFocus: state.sessionToFocus,
            focusedTabId: state.focusedTabId,
        };

        const panesById = getOrSetFromMap(paneDefinitionsBySnapshot, inputs.context.panes, () => {
            return arrayToObject(inputs.context.panes, (pane) => {
                return {
                    key: pane.id,
                    value: pane,
                };
            });
        });

        const availabilityByPane = new Map<AnyPaneDefinition, boolean>();

        function isPaneAvailable(pane: AnyPaneDefinition) {
            const cached = availabilityByPane.get(pane);
            if (cached != undefined) {
                return cached;
            }
            const available = pane.isAvailable(view);
            availabilityByPane.set(pane, available);
            return available;
        }

        function isKnownTabAvailable({kind, id}: Readonly<PaneTab>, pane: AnyPaneDefinition) {
            return (
                isPaneAvailable(pane) && (!findSessionPaneKind(kind) || !!sessionTabsById?.has(id))
            );
        }

        function isAvailable(tabId: string) {
            const tab = layout.tabs[tabId];
            if (!tab) {
                return false;
            }
            const pane = panesById[tab.kind];
            return !!pane && isKnownTabAvailable(tab, pane);
        }

        const displayedTabIds = listDisplayedTabIds({
            layout,
            isAvailable,
            isMobile,
        });
        const shownTabIdSet = getOrSetFromMap(shownTabIdsBySnapshot, state.shownTabIds, () => {
            return new Set(state.shownTabIds);
        });
        /** Copied only once a tab is newly shown, since most renders show none. */
        let shownTabIds: string[] | undefined;
        displayedTabIds.forEach((tabId) => {
            if (!shownTabIdSet.has(tabId)) {
                shownTabIds ||= [...state.shownTabIds];
                shownTabIds.push(tabId);
            }
        });
        if (shownTabIds) {
            updateState({
                shownTabIds,
            });
        }
        inputs.context.paneGroupExtensions.forEach((extension) => {
            extension.sync({
                run: assertWrap.isDefined(extensionRuns[extension.id]),
                inputs: extensionInputs[extension.id],
                view,
                displayedTabIds,
                shownTabIds: state.shownTabIds,
                prUrl: info?.prUrl || undefined,
                branchName: info?.branch || undefined,
            });
        });
        if (inputs.context.paneGroupExtensions.length) {
            availabilityByPane.clear();
        }

        async function restartSession({
            kind,
            sessionId,
        }: Readonly<{
            kind: PaneKind;
            sessionId: string;
        }>) {
            await fetchApi(restartPaneEndpoint, HttpMethod.Post, {
                requestData: {
                    folder: inputs.folder,
                    kind,
                    sessionId,
                },
            });
            await folderSessions?.reload();
            updateState({
                restartKeys: {
                    ...state.restartKeys,
                    [sessionId]: (state.restartKeys[sessionId] || 0) + 1,
                },
            });
        }

        async function openNewTab({kind, groupId, state: tabState, splitEdge}: NewTabRequest) {
            function placeTab(current: Readonly<TabLayout>, tab: Readonly<PaneTab>) {
                const targetGroup = groupId && current.groups[groupId];
                /**
                 * A new session's tab is usually placed already: the session list updates before
                 * `create` resolves, and `syncSessionTabs` puts it beside that kind's other tabs.
                 */
                const added =
                    current.tabs[tab.id] && groupId && targetGroup
                        ? moveTab(current, {
                              tabId: tab.id,
                              groupId,
                              index: targetGroup.tabIds.length,
                          })
                        : addTab(current, {
                              tab,
                              groupId,
                          });
                if (!splitEdge) {
                    return added;
                }
                const addedGroupId = findTabGroupId(added, tab.id);
                return addedGroupId
                    ? splitTab(added, {
                          tabId: tab.id,
                          groupId: addedGroupId,
                          edge: splitEdge,
                      })
                    : added;
            }
            const paneKind = findSessionPaneKind(kind);
            if (!paneKind) {
                writeLayout((current) => {
                    return placeTab(current, {
                        id: createTabId(kind),
                        kind,
                        state: tabState && {
                            ...tabState,
                        },
                    });
                });
                return;
            }
            const createdSessions = await folderSessions?.create(paneKind);
            const sessionId = createdSessions?.[paneKind].at(-1)?.id;
            if (!sessionId) {
                return;
            }
            updateState({
                sessionToFocus: sessionId,
            });
            writeLayout((current) => {
                return placeTab(current, {
                    id: toSessionTabId({
                        kind: paneKind,
                        sessionId,
                    }),
                    kind,
                });
            });
        }

        /**
         * A native prompt rather than a modal: it's the smallest thing that does the job, and
         * `vir-terminal` already uses `window.prompt` for its paste fallback.
         */
        function promptTabName(label: string) {
            const name = window.prompt('Tab name (empty to use its type):', label);
            return check.isDefined(name) ? name : undefined;
        }

        const sessionMenus = getOrSetFromMap(
            sessionMenusByGroup,
            folderSessions,
            () => new WeakMap(),
        );
        function getSessionMenu({
            sessionTab,
            label,
        }: Readonly<{
            sessionTab: SessionTab;
            label: string;
        }>) {
            const cached = sessionMenus.get(sessionTab);
            if (cached?.label === label) {
                return cached.entries;
            }
            const entries: ViraMenuItemEntry[] = [
                {
                    content: 'Rename…',
                    onClick() {
                        const name = promptTabName(label);
                        if (name != undefined) {
                            void folderSessions?.rename({
                                kind: sessionTab.kind,
                                sessionId: sessionTab.session.id,
                                name,
                            });
                        }
                    },
                },
                {
                    content: 'Restart',
                    onClick() {
                        void restartSession({
                            kind: sessionTab.kind,
                            sessionId: sessionTab.session.id,
                        }).catch((error: unknown) => folderSessions?.reportError(error));
                    },
                },
                {
                    content: 'Close',
                    onClick() {
                        void folderSessions?.close({
                            kind: sessionTab.kind,
                            sessionId: sessionTab.session.id,
                        });
                    },
                },
            ];
            sessionMenus.set(sessionTab, {
                label,
                entries,
            });
            return entries;
        }

        function readPaneMenu({
            tab,
            definition,
            tabState,
            label,
        }: Readonly<{
            tab: Readonly<PaneTab>;
            definition: AnyPaneDefinition;
            tabState: Readonly<TabState>;
            label: string;
        }>) {
            const extraEntries = definition.menuEntries?.({
                tabState,
                context: inputs.context,
            });
            const hasExtraEntries = !!extraEntries?.length;
            const confirmCloseContext = definition.confirmClose ? inputs.context : undefined;
            const cached = hasExtraEntries ? undefined : defaultPaneMenusByTab.get(tab);
            if (
                cached?.label === label &&
                cached.definition === definition &&
                cached.tabState === tabState &&
                cached.confirmCloseContext === confirmCloseContext &&
                cached.uiLayout === uiLayout &&
                cached.layoutKey === layoutKey
            ) {
                return cached.entries;
            }
            const entries: ViraMenuItemEntry[] = [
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
                ...(extraEntries || []),
                {
                    content: 'Close',
                    onClick() {
                        if (
                            definition.confirmClose?.({
                                tabId: tab.id,
                                tabState,
                                context: inputs.context,
                            }) === false
                        ) {
                            return;
                        }
                        writeLayout((current) => closeTab(current, tab.id));
                    },
                },
            ];
            if (!hasExtraEntries) {
                defaultPaneMenusByTab.set(tab, {
                    label,
                    definition,
                    tabState,
                    confirmCloseContext,
                    uiLayout,
                    layoutKey,
                    entries,
                });
            }
            return entries;
        }

        function describeTab(tab: Readonly<PaneTab>): TabHostTab {
            const definition = panesById[tab.kind];
            /** A tab whose pane isn't registered can only be closed. */
            if (!definition) {
                const label = tab.name || tab.kind;
                const cached = missingPaneDisplaysByTab.get(tab);
                if (
                    cached?.label === label &&
                    cached.uiLayout === uiLayout &&
                    cached.layoutKey === layoutKey
                ) {
                    return cached.display;
                }
                const display = {
                    label: html`
                        <${VirPaneTabLabel.assign({
                            label,
                            icon: missingPaneIcon,
                        })}></${VirPaneTabLabel}>
                    `,
                    isAvailable: false,
                    menuEntries: [
                        {
                            content: 'Close',
                            onClick() {
                                writeLayout((current) => closeTab(current, tab.id));
                            },
                        },
                    ],
                } satisfies TabHostTab;
                missingPaneDisplaysByTab.set(tab, {
                    label,
                    uiLayout,
                    layoutKey,
                    display,
                });
                return display;
            }
            const tabState = resolvePaneTabState({
                tab,
                tabStateShape: definition.tabStateShape,
            });
            const sessionTab = sessionTabsById?.get(tab.id);
            const name = sessionTab ? sessionTab.session.name : tab.name;
            const kindLabel = definition.label({
                tabState,
                context: inputs.context,
            });
            const label = name || kindLabel;
            if (sessionTab) {
                const status = statusByTabId?.get(tab.id) || PaneStatus.None;
                const icon = definition.icon;
                const tooltipLabel = name ? kindLabel : undefined;
                const cached = sessionTabDisplays.get(sessionTab);
                const matches =
                    cached?.label === label &&
                    cached.icon === icon &&
                    cached.status === status &&
                    cached.tooltipLabel === tooltipLabel;
                const binding = matches
                    ? cached.display.label
                    : guard(
                          [
                              label,
                              icon,
                              status,
                              tooltipLabel,
                          ],
                          () => {
                              return html`
                                  <${VirPaneTabLabel.assign({
                                      label,
                                      icon,
                                      status,
                                  })}
                                      ${readKindTooltip(sessionTab, tooltipLabel)}
                                  ></${VirPaneTabLabel}>
                              `;
                          },
                      );
                const menuEntries = getSessionMenu({
                    sessionTab,
                    label,
                });
                if (matches && cached.display.menuEntries === menuEntries) {
                    return cached.display;
                }
                const display = {
                    label: binding,
                    isAvailable: true,
                    menuEntries,
                };
                sessionTabDisplays.set(sessionTab, {
                    label,
                    icon,
                    status,
                    tooltipLabel,
                    display,
                });
                return display;
            }
            const icon = definition.icon;
            const iconContent = definition.renderTabIcon?.({
                tabState,
                context: inputs.context,
            });
            const labelContent = tab.name
                ? undefined
                : definition.renderTabLabel?.({
                      tabState,
                      context: inputs.context,
                  });
            return {
                label: readPaneTabLabel(tab, {
                    label,
                    icon,
                    iconContent,
                    labelContent,
                    tooltipLabel: name ? kindLabel : undefined,
                }),
                isAvailable: isKnownTabAvailable(tab, definition),
                menuEntries: readPaneMenu({
                    tab,
                    definition,
                    tabState,
                    label,
                }),
            };
        }

        /**
         * Copies the options only once one differs from the previous render's, so the unchanged
         * common case reuses the previous array without allocating a new one on every render.
         */
        const previousNewTabOptions = newTabOptionsByGroup.get(folderSessions);
        let newTabOptions: TabHostNewTabOption[] | undefined;
        let optionCount = 0;
        function addNewTabOption(option: TabHostNewTabOption) {
            if (!newTabOptions && option !== previousNewTabOptions?.[optionCount]) {
                newTabOptions = previousNewTabOptions?.slice(0, optionCount) || [];
            }
            newTabOptions?.push(option);
            optionCount++;
        }

        inputs.context.panes.filter(isPaneAvailable).forEach((pane) => {
            pane.newTabEntries(view).forEach(({label, state: tabState}) => {
                addNewTabOption(readNewTabOption(pane, label, tabState));
            });
        });
        inputs.context.plugins.value.pendingPanes.forEach((pane) => {
            const label = getOrSetFromMap(pendingPaneLabels, pane, () => {
                return html`
                    <${VirPaneTabLabel.assign({
                        label: `${pane.label} (needs approval)`,
                        icon: pendingPaneIcon,
                    })}
                        style=${css`
                            opacity: 0.6;
                        `}
                    ></${VirPaneTabLabel}>
                `;
            });
            const previous = previousNewTabOptions?.[optionCount];
            if (previous?.openInstead && previous.kind === pane.id && previous.label === label) {
                addNewTabOption(previous);
                return;
            }
            addNewTabOption({
                label,
                kind: pane.id,
                state: undefined,
                openInstead() {
                    host.instanceInputs.context.openSettings({
                        section: SettingsSection.Plugins,
                    });
                },
            });
        });
        const shownNewTabOptions =
            newTabOptions ||
            (previousNewTabOptions?.length === optionCount
                ? previousNewTabOptions
                : previousNewTabOptions?.slice(0, optionCount) || []);
        if (shownNewTabOptions !== previousNewTabOptions) {
            newTabOptionsByGroup.set(folderSessions, shownNewTabOptions);
        }

        const displayedTabIdSet = displayedTabIds.length > 1 ? new Set(displayedTabIds) : undefined;
        function isTabDisplayed(tabId: PaneTab['id']) {
            return displayedTabIdSet ? displayedTabIdSet.has(tabId) : displayedTabIds[0] === tabId;
        }

        const shouldMountByMode: Readonly<Record<PaneMounting, typeof isKnownTabAvailable>> = {
            [PaneMounting.WhileDisplayed]({id}) {
                return isTabDisplayed(id);
            },
            [PaneMounting.OnceDisplayed]({id}) {
                return isTabDisplayed(id) || shownTabIdSet.has(id);
            },
            [PaneMounting.Always]: isKnownTabAvailable,
        };
        const tabs = getOrSetFromMap(tabListsByTable, layout.tabs, () => {
            return getObjectTypedValues(layout.tabs);
        });
        const folderRestartCounts: Partial<Record<PaneKind, number>> = {};

        function readFolderRestartCount(kind: PaneKind) {
            folderRestartCounts[kind] ??=
                inputs.context.paneRestarts.value.keys[
                    paneRestartKey({
                        folder: inputs.folder,
                        kind,
                    })
                ] || 0;
            return folderRestartCounts[kind];
        }

        /** A map built directly, where `arrayToObject` made an entry object per tab. */
        const mountedTabsByKey = new Map<
            string,
            {
                tab: Readonly<PaneTab>;
                pane: AnyPaneDefinition;
                sessionTab: SessionTab | undefined;
            }
        >();
        tabs.forEach((tab) => {
            const pane = panesById[tab.kind];
            if (!pane || !shouldMountByMode[pane.mounting](tab, pane)) {
                return;
            }
            const sessionTab = sessionTabsById?.get(tab.id);
            const restartCount = sessionTab
                ? (state.restartKeys[sessionTab.session.id] || 0) +
                  readFolderRestartCount(sessionTab.kind)
                : 0;
            /**
             * Folds in both restart counters so either restart remounts the terminal; see
             * `restartKeys`.
             */
            mountedTabsByKey.set(`${tab.id}:${restartCount}`, {
                tab,
                pane,
                sessionTab,
            });
        });
        /** Counted inside the `every` pass to avoid a second pass over the lanes on every render. */
        let emptyLaneCount = 0;
        const canKeepMountLanes =
            mountedTabsByKey.size <= state.mountLanes.length &&
            state.mountLanes.every((key) => {
                if (key == undefined) {
                    emptyLaneCount++;
                    return true;
                }
                return mountedTabsByKey.has(key);
            }) &&
            mountedTabsByKey.size === state.mountLanes.length - emptyLaneCount;
        const mountLanes = canKeepMountLanes
            ? state.mountLanes
            : placeInLanes({
                  lanes: state.mountLanes,
                  keys: [
                      ...mountedTabsByKey.keys(),
                  ],
              });
        const isMountLanesChanged =
            mountLanes !== state.mountLanes &&
            (mountLanes.length !== state.mountLanes.length ||
                mountLanes.some((mountKey, index) => mountKey !== state.mountLanes[index]));
        if (isMountLanesChanged) {
            updateState({
                mountLanes,
            });
        }

        return html`
            ${errorLine}
            <${VirTabHost.assign({
                layout,
                tabs: readTabDisplays({
                    folderSessions,
                    tabs,
                    describeTab,
                }),
                newTabOptions: shownNewTabOptions,
                isMobile,
            })}
                ${listen(VirTabHost.events.layoutChanged, (event) => {
                    if (isDebugLogEnabled()) {
                        logDebug('paneGroup.layoutChanged', {
                            folder: inputs.folder,
                            selection: extractTabSelection(event.detail),
                        });
                    }
                    uiLayout.updateTabLayout({
                        folder: layoutKey,
                        update() {
                            return event.detail;
                        },
                    });
                })}
                ${listen(VirTabHost.events.newTabRequested, async (event) => {
                    await openNewTab(event.detail);
                })}
                ${listen(VirTabHost.events.focusedTabChanged, (event) => {
                    updateState({
                        focusedTabId: event.detail,
                    });
                })}
                ${listen('focusin', () => {
                    if (state.sessionToFocus) {
                        updateState({
                            sessionToFocus: undefined,
                        });
                    }
                })}
            >
                ${mountLanes.map((mountKey) => {
                    const entry =
                        mountKey == undefined ? undefined : mountedTabsByKey.get(mountKey);
                    return entry
                        ? keyed(
                              mountKey,
                              html`
                                  <div class="tab-content" slot=${`tab-${entry.tab.id}`}>
                                      ${entry.pane.render({
                                          ...view,
                                          tabId: entry.tab.id,
                                          kind: entry.tab.kind,
                                          tabState: resolvePaneTabState({
                                              tab: entry.tab,
                                              tabStateShape: entry.pane.tabStateShape,
                                          }),
                                          isDisplayed: isTabDisplayed(entry.tab.id),
                                          sessionTab: entry.sessionTab,
                                      })}
                                  </div>
                              `,
                          )
                        : nothing;
                })}
            </${VirTabHost}>
        `;
    },
});
