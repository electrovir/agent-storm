import {
    PaneKind,
    PaneStatus,
    restartPaneEndpoint,
    toPaneGroupKey,
    type FolderSessions,
    type PaneSessionStatus,
    type PaneTab,
    type PluginPaneContribution,
    type SharedTabLayout,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    arrayToObject,
    filterMap,
    getEnumValues,
    getObjectTypedValues,
    getOrSetFromMap,
    typedObjectFromEntries,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, guard, html, keyed, listen, nothing} from 'element-vir';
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

/** The last selection logged per pane group, so each render doesn't log an unchanged one. */
const loggedSelections = new Map<string, string>();
const sharedLayoutConsistency = new WeakMap<Readonly<SharedTabLayout>, boolean>();
const syncedTabTablesBySessions = new WeakMap<
    Readonly<FolderSessions>,
    WeakSet<Readonly<TabLayout['tabs']>>
>();
const sessionIdsByList = new WeakMap<Readonly<FolderSessions[PaneKind]>, ReadonlyArray<string>>();
const sessionTabsBySnapshot = new WeakMap<
    Readonly<FolderSessions>,
    ReadonlyMap<string, SessionTab>
>();
const sessionStatusesBySnapshot = new WeakMap<
    ReadonlyArray<Readonly<PaneSessionStatus>>,
    ReadonlyMap<string, PaneStatus>
>();
const sessionMenusByGroup = new WeakMap<
    FolderSessionsObservable,
    WeakMap<SessionTab, Readonly<{label: string; entries: ReadonlyArray<ViraMenuItemEntry>}>>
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

/** Each extension's state for one pane group, re-rendering the pane group whenever one changes. */
function startExtensionRuns({
    extensions,
    folder,
    scope,
    context,
    folderSessions,
    host,
}: Readonly<{
    extensions: AppContext['paneGroupExtensions'];
    folder: string;
    scope: string | undefined;
    context: AppContext;
    folderSessions: FolderSessionsObservable;
    host: Readonly<Pick<HTMLElement & {requestUpdate(): void}, 'requestUpdate'>>;
}>) {
    const extensionRuns: PaneGroupView['extensionRuns'] = arrayToObject(extensions, (extension) => {
        return {
            key: extension.id,
            value: extension.create({
                folder,
                layoutKey: toPaneGroupKey({
                    folder,
                    scope,
                }),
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
function renderKindTooltip({
    name,
    kindLabel,
}: Readonly<{
    name: string | undefined;
    kindLabel: string;
}>) {
    return name
        ? guard([kindLabel], () => {
              return tooltip(kindLabel, {
                  delay: {
                      milliseconds: 100,
                  },
              });
          })
        : nothing;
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
        | ReadonlyArray<ReadonlyArray<Readonly<Pick<PaneTab, 'kind' | 'state'>>>>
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
        updateState({
            folderSessions,
            ...startExtensionRuns({
                extensions: inputs.context.paneGroupExtensions,
                folder: inputs.folder,
                scope: inputs.scope,
                context: inputs.context,
                folderSessions,
                host,
            }),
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
        const isMobile = inputs.context.screenSize === ScreenSize.Mobile;
        const extensionInputs = inputs.extensionInputs || {};
        const sessions = folderSessions.value.sessions;
        const sessionError = folderSessions.value.error;

        folderSessions.sync({
            sessionStatuses: info?.sessionStatuses || [],
            watchSessionId: info?.watchMode.sessionId || '',
            folderListing: folderData.live?.listing,
        });

        const errorLine = sessionError
            ? html`
                  <div class="session-error" role="alert">${sessionError}</div>
              `
            : nothing;

        const layoutKey = toPaneGroupKey({
            folder: inputs.folder,
            scope: inputs.scope,
        });
        const sharedLayout = uiLayout.value.layout?.tabLayouts[layoutKey];
        if (!sessions || !uiLayout.value.layout) {
            return html`
                ${errorLine}
            `;
        }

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
            const syncedLayout = getEnumValues(PaneKind).reduce(
                (current: Readonly<TabLayout>, kind) => {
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
                },
                layout,
            );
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
            const unloadedPaneIds = unloadedIds.length
                ? filterMap(
                      inputs.context.panes,
                      ({id}) => (unloadedIds.includes(id) ? id : undefined),
                      check.isDefined,
                  )
                : undefined;
            if (unloadedPaneIds?.length) {
                inputs.context.plugins.requestContributions(unloadedPaneIds);
                return html`
                    ${errorLine}
                `;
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
            writeLayout(syncAllSessionTabs);
        }

        /**
         * A map keeps the last value for a key, so walk backward to keep the first match, instead
         * of reversing a copy of each list.
         */
        const sessionTabsById = getOrSetFromMap(sessionTabsBySnapshot, sessions, () => {
            return getEnumValues(PaneKind).reduce((sessionIndex, kind) => {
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
            info && sessionTabsById.size
                ? getOrSetFromMap(sessionStatusesBySnapshot, info.sessionStatuses, () => {
                      return info.sessionStatuses.reduceRight(
                          (statuses, {kind, sessionId, status}) => {
                              return statuses.set(
                                  toSessionTabId({
                                      kind,
                                      sessionId,
                                  }),
                                  status,
                              );
                          },
                          new Map<string, PaneStatus>(),
                      );
                  })
                : undefined;

        /** A plugin that loads after this pane group mounted brings its extension then. */
        const lateExtensions = inputs.context.paneGroupExtensions.filter((extension) => {
            return !Object.hasOwn(state.extensionRuns, extension.id);
        });
        const lateRuns = lateExtensions.length
            ? startExtensionRuns({
                  extensions: lateExtensions,
                  folder: inputs.folder,
                  scope: inputs.scope,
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

        function isAvailable(tabId: string) {
            const tab = layout.tabs[tabId];
            if (!tab) {
                return false;
            }
            const pane = panesById[tab.kind];
            return (
                !!pane &&
                isPaneAvailable(pane) &&
                (!findSessionPaneKind(tab.kind) || sessionTabsById.has(tabId))
            );
        }

        const displayedTabIds = listDisplayedTabIds({
            layout,
            isAvailable,
            isMobile,
        });
        const shownTabIdSet = getOrSetFromMap(shownTabIdsBySnapshot, state.shownTabIds, () => {
            return new Set(state.shownTabIds);
        });
        const newlyShownTabIds = displayedTabIds.filter((tabId) => !shownTabIdSet.has(tabId));
        if (newlyShownTabIds.length) {
            updateState({
                shownTabIds: [
                    ...state.shownTabIds,
                    ...newlyShownTabIds,
                ],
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
                const addedGroupId = findTabGroupId(added, tab.id);
                return splitEdge && addedGroupId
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
            return window.prompt('Tab name (empty to use its type):', label) ?? undefined;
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

        function describeTab(tab: Readonly<PaneTab>): TabHostTab {
            const definition = panesById[tab.kind];
            /** A tab whose pane isn't registered can only be closed. */
            if (!definition) {
                return {
                    label: html`
                        <${VirPaneTabLabel.assign({
                            label: tab.name || tab.kind,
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
                };
            }
            const tabState = resolvePaneTabState({
                tab,
                tabStateShape: definition.tabStateShape,
            });
            const sessionTab = sessionTabsById.get(tab.id);
            const name = sessionTab ? sessionTab.session.name : tab.name;
            const kindLabel = definition.label({
                tabState,
                context: inputs.context,
            });
            const label = name || kindLabel;
            if (sessionTab) {
                const status = statusByTabId?.get(tab.id) ?? PaneStatus.None;
                return {
                    label: guard(
                        [
                            label,
                            definition.icon,
                            status,
                            name ? kindLabel : undefined,
                        ],
                        () => {
                            return html`
                                <${VirPaneTabLabel.assign({
                                    label,
                                    icon: definition.icon,
                                    status,
                                })}
                                    ${renderKindTooltip({
                                        name,
                                        kindLabel,
                                    })}
                                ></${VirPaneTabLabel}>
                            `;
                        },
                    ),
                    isAvailable: true,
                    menuEntries: getSessionMenu({
                        sessionTab,
                        label,
                    }),
                };
            }
            return {
                label: html`
                    <${VirPaneTabLabel.assign({
                        label,
                        icon: definition.icon,
                        iconContent: definition.renderTabIcon?.({
                            tabState,
                            context: inputs.context,
                        }),
                        labelContent: tab.name
                            ? undefined
                            : definition.renderTabLabel?.({
                                  tabState,
                                  context: inputs.context,
                              }),
                    })}
                        ${renderKindTooltip({
                            name,
                            kindLabel,
                        })}
                    ></${VirPaneTabLabel}>
                `,
                isAvailable: isAvailable(tab.id),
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
                    ...(definition.menuEntries?.({
                        tabState,
                        context: inputs.context,
                    }) || []),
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
                ],
            };
        }

        /** Pushes into one list, instead of an array per pane that is then concatenated. */
        const newTabOptions: TabHostNewTabOption[] = [];
        inputs.context.panes.filter(isPaneAvailable).forEach((pane) => {
            pane.newTabEntries(view).forEach(({label, state: tabState}) => {
                newTabOptions.push({
                    label: html`
                        <${VirPaneTabLabel.assign({
                            label,
                            icon: pane.icon,
                        })}></${VirPaneTabLabel}>
                    `,
                    kind: pane.id,
                    state: tabState,
                });
            });
        });
        inputs.context.plugins.value.pendingPanes.forEach((pane) => {
            newTabOptions.push({
                label: getOrSetFromMap(pendingPaneLabels, pane, () => {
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
                }),
                kind: pane.id,
                state: undefined,
                openInstead() {
                    inputs.context.openSettings({
                        section: SettingsSection.Plugins,
                    });
                },
            });
        });

        const displayedTabIdSet = displayedTabIds.length > 1 ? new Set(displayedTabIds) : undefined;
        function isTabDisplayed(tabId: PaneTab['id']) {
            return displayedTabIdSet ? displayedTabIdSet.has(tabId) : displayedTabIds[0] === tabId;
        }

        const shouldMountByMode: Readonly<Record<PaneMounting, (tabId: PaneTab['id']) => boolean>> =
            {
                [PaneMounting.WhileDisplayed]: isTabDisplayed,
                [PaneMounting.OnceDisplayed](tabId) {
                    return isTabDisplayed(tabId) || shownTabIdSet.has(tabId);
                },
                [PaneMounting.Always]: isAvailable,
            };
        const tabs = getOrSetFromMap(tabListsByTable, layout.tabs, () => {
            return getObjectTypedValues(layout.tabs);
        });
        const folderRestartCounts = new Map<PaneKind, number>();

        function readFolderRestartCount(kind: PaneKind) {
            const cached = folderRestartCounts.get(kind);
            if (cached != undefined) {
                return cached;
            }
            const count =
                inputs.context.paneRestarts.value.keys[
                    paneRestartKey({
                        folder: inputs.folder,
                        kind,
                    })
                ] || 0;
            folderRestartCounts.set(kind, count);
            return count;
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
            if (!pane || !shouldMountByMode[pane.mounting](tab.id)) {
                return;
            }
            const sessionTab = sessionTabsById.get(tab.id);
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
        const mountLanes =
            mountedTabsByKey.size === state.mountLanes.length &&
            state.mountLanes.every((key) => key != undefined && mountedTabsByKey.has(key))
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
                tabs: typedObjectFromEntries(
                    tabs.map((tab) => {
                        return [
                            tab.id,
                            describeTab(tab),
                        ];
                    }),
                ),
                newTabOptions,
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
