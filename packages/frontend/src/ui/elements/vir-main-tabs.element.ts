import {parsePaneGroupKey, type UiLayout} from '@agent-storm/common';
import {
    AgentStormMarkIcon,
    countElementsBefore,
    defineAppElement,
    findElementIndexAt,
    indexContributionsById,
    isActivityEnabled,
    isPointerDragPress,
    listInlineTabElements,
    PaneAttention,
    paneAttentionPriority,
    resolvePaneTabState,
    sidebarContextMenuOffset,
    toStaticTabRoute,
    trackPointerDrag,
    type AnyPaneDefinition,
    type AppContext,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    filterMap,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {css, guard, html, listen, nothing} from 'element-vir';
import {type FullSpaRoute} from 'spa-router-vir';
import {
    createColoredIcon,
    createSizedIcon,
    LucideCircleIcon,
    LucideMessageCircleQuestionMarkIcon,
    LucideTriangleExclamationPointIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    ViraIcon,
    ViraMenuTrigger,
    ViraTabs,
    ViraTabsBarDirection,
    viraThemeByKeys,
    ViraThemeColorName,
    type ViraIconSvg,
    type ViraMenuItemEntry,
    type ViraTab,
} from 'vira';
import {emptyActivitySubPaths, findActivityById, orderMainTabs} from '../../util/activity-route.js';
import {
    getPendingActivityIdSet,
    listActivityToggles,
    setActivityEnabled,
} from '../../util/activity-toggles.js';
import {router} from '../../util/router.js';

const dropLineThicknessPx = 2;
const brandMark = html`
    <div class="brand-mark">
        <${ViraIcon.assign({
            icon: createSizedIcon(AgentStormMarkIcon, 16),
        })}></${ViraIcon}>
    </div>
`;
const pendingActivityIcon = createSizedIcon(LucideTriangleExclamationPointIcon, 14);
const mainTabMenuTrigger = ViraMenuTrigger.assign({
    trigger: PopoverTrigger.ContextMenu,
    popoverAnchor: PopoverAnchor.Mouse,
    popoverOffset: sidebarContextMenuOffset,
});
const attentionIcons: Record<PaneAttention, ViraIconSvg> = {
    [PaneAttention.Question]: createColoredIcon(
        createSizedIcon(LucideMessageCircleQuestionMarkIcon, 14),
        {
            'vira-icon-stroke-color': viraThemeByKeys.yellow.foreground.header.foreground.value,
        },
    ),
    [PaneAttention.NewReply]: createColoredIcon(createSizedIcon(LucideCircleIcon, 10), {
        'vira-icon-stroke-color': viraThemeByKeys.blue.foreground.body.foreground.value,
        'vira-icon-fill-color': viraThemeByKeys.blue.foreground.body.foreground.value,
    }),
};

/** The enabled tabs per tab order, until the enabled activities setting changes. */
const shownTabsByOrder = new WeakMap<
    AppContext['activities'],
    Readonly<{
        enabledActivities: Readonly<UiLayout['enabledActivities']> | undefined;
        tabs: AppContext['activities'];
        attentionTabIds: ReadonlyArray<string>;
    }>
>();

function readShownTabs(order: AppContext['activities'], context: Readonly<AppContext>) {
    const enabledActivities = context.uiLayout.value.layout?.enabledActivities;
    const cached = shownTabsByOrder.get(order);
    if (cached && cached.enabledActivities === enabledActivities) {
        return cached;
    }
    const tabs: AppContext['activities'][number][] = [];
    const attentionTabIds: string[] = [];
    order.forEach((tab) => {
        if (!isActivityEnabled(context, tab)) {
            return;
        }
        tabs.push(tab);
        const attentionTabId = tab.findShownPaneAttentions ? tab.id : undefined;
        if (check.isDefined(attentionTabId)) {
            attentionTabIds.push(attentionTabId);
        }
    });
    const shown = {
        enabledActivities,
        tabs,
        attentionTabIds,
    };
    shownTabsByOrder.set(order, shown);
    return shown;
}

const mainTabDisplaysByActivity = new WeakMap<
    AppContext['activities'][number],
    Readonly<{
        label: string;
        count: number | undefined;
        isPending: boolean;
        tab: ViraTab;
    }>
>();
const currentMainTabRouteByHost = new WeakMap<HTMLElement, FullSpaRoute>();

const tabUrlsByPaths = new WeakMap<
    ReadonlyArray<string>,
    Readonly<{
        href: string;
        basePath: typeof router.params.basePath;
        sanitizeRoute: typeof router.params.sanitizeRoute;
        destination: ReadonlyArray<string>;
        result: ReturnType<typeof router.createRouteUrl>;
    }>
>();

/**
 * Reuses a tab's last URL while the location, router params, and destination are unchanged, so a
 * render doesn't build a route URL for every tab. The destination is compared in place, without
 * allocating, because every tab runs it on each render.
 */
function readTabUrl({
    tabPaths,
    activityId,
    subPaths = emptyActivitySubPaths,
}: Readonly<
    {
        tabPaths: ReadonlyArray<string> | undefined;
    } & PartialWithUndefined<{
        activityId: string;
        subPaths: ReadonlyArray<string>;
    }>
>) {
    const href = globalThis.location.href;
    const {basePath, sanitizeRoute} = router.params;
    const cached = tabPaths && tabUrlsByPaths.get(tabPaths);
    if (
        cached?.href === href &&
        cached.basePath === basePath &&
        cached.sanitizeRoute === sanitizeRoute &&
        cached.destination.length === (activityId == undefined ? 0 : subPaths.length + 1) &&
        cached.destination[0] === activityId
    ) {
        let matchedPathCount = 1;
        while (
            matchedPathCount < cached.destination.length &&
            cached.destination[matchedPathCount] === subPaths[matchedPathCount - 1]
        ) {
            matchedPathCount++;
        }
        if (matchedPathCount >= cached.destination.length) {
            return cached.result;
        }
    }
    const destination =
        activityId == undefined
            ? emptyActivitySubPaths
            : [
                  activityId,
                  ...subPaths,
              ];
    const result = router.createRouteUrl({
        paths: destination,
    });
    if (tabPaths) {
        tabUrlsByPaths.set(tabPaths, {
            href,
            basePath,
            sanitizeRoute,
            destination,
            result,
        });
    }
    return result;
}

function createMainTabPaths(activityId: string) {
    const fullPaths = [
        activityId,
    ];
    return {
        path: activityId,
        fullPaths,
        PathsType: fullPaths,
    };
}

type SavedTabLayouts = Readonly<UiLayout['tabLayouts']>;
type SavedPaneTabs = Readonly<SavedTabLayouts[string]['tabs']>;
const paneAttentionReadersByList = new WeakMap<
    AppContext['panes'],
    ReturnType<typeof createPaneAttentionGroupReader>
>();

function createTabAttentionSource(
    tab: Readonly<SavedPaneTabs[string]>,
    pane: Readonly<AnyPaneDefinition>,
) {
    return {
        pane,
        tabState: resolvePaneTabState({
            tabStateShape: pane.tabStateShape,
            tab,
        }),
    };
}

function createPaneAttentionGroupReader(panes: AppContext['panes']) {
    if (!panes.some((pane) => 'findAttention' in pane)) {
        return undefined;
    }
    const sourcesByTab = new WeakMap<
        Readonly<SavedPaneTabs[string]>,
        ReturnType<typeof createTabAttentionSource> | false
    >();
    const groupsByTabs = new WeakMap<
        SavedPaneTabs,
        Readonly<{
            key: string;
            scope: ReturnType<typeof parsePaneGroupKey>['scope'];
            sources: ReturnType<typeof collectTabAttentionSources>;
        }>
    >();
    let panesById: ReadonlyMap<AnyPaneDefinition['id'], AnyPaneDefinition> | undefined;

    function collectTabAttentionSources(tabs: SavedPaneTabs) {
        const sources = [];
        for (const tab of getObjectTypedValues(tabs)) {
            let source = sourcesByTab.get(tab);
            if (source == undefined) {
                panesById ||= indexContributionsById(panes);
                const pane = panesById.get(tab.kind);
                source = pane?.findAttention ? createTabAttentionSource(tab, pane) : false;
                sourcesByTab.set(tab, source);
            }
            if (source) {
                sources.push(source);
            }
        }
        return sources;
    }

    function collectGroups(tabLayouts: SavedTabLayouts) {
        const groups = [];
        for (const key of getObjectTypedKeys(tabLayouts)) {
            const tabs = tabLayouts[key]?.tabs;
            if (!tabs) {
                continue;
            }
            const cached = groupsByTabs.get(tabs);
            const sources = cached?.sources || collectTabAttentionSources(tabs);
            const group =
                cached?.key === key
                    ? cached
                    : {
                          key,
                          scope: sources.length ? parsePaneGroupKey(key).scope : undefined,
                          sources,
                      };
            if (group !== cached) {
                groupsByTabs.set(tabs, group);
            }
            if (sources.length) {
                groups.push(group);
            }
        }
        return groups;
    }

    const groupsByLayout = new WeakMap<SavedTabLayouts, ReturnType<typeof collectGroups>>();
    return (tabLayouts: SavedTabLayouts) => {
        return getOrSetFromMap(groupsByLayout, tabLayouts, () => collectGroups(tabLayouts));
    };
}

const paneAttentionOrder = paneAttentionPriority.map((attention, index) => {
    return {
        attention,
        laterAttentions: paneAttentionPriority.slice(index + 1),
    };
});

function groupPaneAttentionScopes(context: AppContext) {
    const tabLayouts = context.uiLayout.value.layout?.tabLayouts;
    if (!tabLayouts) {
        return undefined;
    }
    const readGroups = getOrSetFromMap(paneAttentionReadersByList, context.panes, () => {
        return createPaneAttentionGroupReader(context.panes);
    });
    if (!readGroups) {
        return undefined;
    }
    const groups = readGroups(tabLayouts);
    /** Stays undefined while no pane reports attention, so most renders allocate no sets. */
    let scopesByAttention: Map<PaneAttention, Set<(typeof groups)[number]['scope']>> | undefined;
    for (const {scope, sources} of groups) {
        for (const {pane, tabState} of sources) {
            const attention = pane.findAttention?.({
                tabState,
                context,
            });
            if (attention) {
                scopesByAttention ||= new Map();
                const scopes = scopesByAttention.get(attention);
                if (scopes) {
                    scopes.add(scope);
                } else {
                    scopesByAttention.set(
                        attention,
                        new Set([
                            scope,
                        ]),
                    );
                }
            }
        }
    }
    if (!scopesByAttention) {
        return undefined;
    }
    return filterMap(
        paneAttentionOrder,
        ({attention, laterAttentions}) => {
            const scopes = scopesByAttention.get(attention);
            return (
                scopes && {
                    attention,
                    scopes,
                    laterScopes: laterAttentions.length
                        ? filterMap(
                              laterAttentions,
                              (laterAttention) => scopesByAttention.get(laterAttention),
                              check.isDefined,
                          )
                        : undefined,
                }
            );
        },
        check.isDefined,
    );
}

function findTabAttention(
    tab: Readonly<AppContext['activities'][number]>,
    paneAttentionScopes: Readonly<ReturnType<typeof groupPaneAttentionScopes>>,
) {
    if (!paneAttentionScopes || !tab.findShownPaneAttentions) {
        return undefined;
    }
    let shownAttentionsByScope: Map<string | undefined, ReadonlyArray<PaneAttention>> | undefined;
    for (const {attention, scopes, laterScopes} of paneAttentionScopes) {
        for (const scope of scopes) {
            const cached = shownAttentionsByScope?.get(scope);
            const shownAttentions = cached || tab.findShownPaneAttentions(scope);
            if (shownAttentions.includes(attention)) {
                return attention;
            }
            if (!cached && laterScopes?.some((candidate) => candidate.has(scope))) {
                shownAttentionsByScope ||= new Map();
                shownAttentionsByScope.set(scope, shownAttentions);
            }
        }
    }
    return undefined;
}

/**
 * The app's outermost navigation: a vertical strip pinned to the left of the sidebar, or with
 * `isHorizontal` a row, which is what fits above the sidebar inside the mobile modal. Only the
 * vertical strip shows the brand mark, above its tabs. Tabs drag to reorder, and the strip's
 * context menu, on a tab or the space beside them, shows or hides each tab. Both are shared by
 * every window.
 */
export const VirMainTabs = defineAppElement<{
    context: AppContext;
    /** The activity the route selects. */
    activityId: string;
    isHorizontal?: boolean | undefined;
}>()({
    tagName: 'vir-main-tabs',
    state() {
        return {
            isVisibilityMenuOpen: false,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-shrink: 0;
            position: relative;
            font-size: 12px;
        }

        :host(:not([data-horizontal])) {
            flex-direction: column;
        }

        :host([data-horizontal]) {
            /**
             * ViraTabs measures its tabs with a hidden, absolutely positioned copy of the full row,
             * which otherwise widens the mobile modal's scrolling body.
             */
            overflow-x: clip;
        }

        .tabs {
            display: flex;
            flex-grow: 1;
            min-width: 0;
            min-height: 0;

            & > ${ViraMenuTrigger} {
                flex-grow: 1;
                min-width: 0;
                min-height: 0;
            }

            & ${ViraTabs} {
                height: 100%;
            }
        }

        .brand-mark {
            display: flex;
            justify-content: center;
            padding: 8px 0;
            border-right: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
        }

        .drop-line {
            position: absolute;
            z-index: 3;
            background: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            pointer-events: none;
        }
    `,
    render({inputs, state, updateState, host}) {
        const context = inputs.context;
        const isVertical = !inputs.isHorizontal;
        host.toggleAttribute('data-horizontal', !isVertical);
        const previousRoute = currentMainTabRouteByHost.get(host);
        const currentRoute =
            previousRoute?.paths[0] === inputs.activityId
                ? previousRoute
                : toStaticTabRoute(inputs.activityId);
        if (currentRoute !== previousRoute) {
            currentMainTabRouteByHost.set(host, currentRoute);
        }
        const layout = context.uiLayout.value.layout;
        const order = orderMainTabs(layout?.mainTabOrder, context.activities);
        const {tabs: shownTabs, attentionTabIds, enabledActivities} = readShownTabs(order, context);
        const pendingActivityIds = getPendingActivityIdSet(
            context.plugins.value.pendingActivityIds,
        );
        const paneAttentionScopes =
            attentionTabIds.length && attentionTabIds.some((id) => !pendingActivityIds.has(id))
                ? groupPaneAttentionScopes(context)
                : undefined;
        function renderVisibilityMenu() {
            return renderMenuItemEntries(
                listActivityToggles({
                    context,
                    activities: order,
                }).map(({activity, isEnabled, isLastEnabled}): ViraMenuItemEntry => {
                    return {
                        content: activity.label,
                        selected: isEnabled,
                        disabled: isLastEnabled,
                        keepOpenAfterInteraction: true,
                        onClick() {
                            setActivityEnabled({
                                context: host.instanceInputs.context,
                                activity,
                                isEnabled: !isEnabled,
                            });
                        },
                    };
                }),
            );
        }

        function readRestoredSubPaths(tabId: string) {
            const liveContext = host.instanceInputs.context;
            const tab = findActivityById(liveContext.activities, tabId);
            return tab?.findRestoredSubPaths?.({
                context: liveContext,
                state: liveContext.activityStates[tabId],
            });
        }

        /** A main tab returns to what it last had selected. */
        function toTargetRoute(tabId: string | undefined) {
            const targetId = tabId || host.instanceInputs.activityId;
            return {
                paths: [
                    targetId,
                    ...(readRestoredSubPaths(targetId) || []),
                ],
            };
        }

        function onPointerDown(event: PointerEvent) {
            if (!isPointerDragPress(event)) {
                return;
            }
            const elements = listInlineTabElements(host.shadowRoot.querySelector(ViraTabs.tagName));
            const draggedIndex = findElementIndexAt({
                elements,
                clientX: event.clientX,
                clientY: event.clientY,
            });
            const draggedTab = shownTabs[draggedIndex];
            if (!draggedTab) {
                return;
            }
            const dropTargets = elements.toSpliced(draggedIndex, 1);
            const dropLine = host.shadowRoot.querySelector<HTMLDivElement>('.drop-line');
            const dropPreview: {
                position: number;
                frameId: number | undefined;
                lastBounds: Readonly<{offset: number; size: number}> | undefined;
            } = {
                position: 0,
                frameId: undefined,
                lastBounds: undefined,
            };

            function findInsertIndex(position: number) {
                return countElementsBefore({
                    elements: dropTargets,
                    position,
                    isVertical,
                });
            }

            function drawDropPreview(line: HTMLDivElement) {
                const insertIndex = findInsertIndex(dropPreview.position);
                const hostRect = host.getBoundingClientRect();
                const edge =
                    dropTargets[insertIndex]?.getBoundingClientRect()[
                        isVertical ? 'top' : 'left'
                    ] ??
                    dropTargets[insertIndex - 1]?.getBoundingClientRect()[
                        isVertical ? 'bottom' : 'right'
                    ] ??
                    0;
                const offset =
                    edge - (isVertical ? hostRect.top : hostRect.left) - dropLineThicknessPx / 2;
                const size = isVertical ? hostRect.width : hostRect.height;
                if (
                    dropPreview.lastBounds?.offset === offset &&
                    dropPreview.lastBounds.size === size &&
                    !line.hidden
                ) {
                    return;
                }
                Object.assign(
                    line.style,
                    isVertical
                        ? {
                              left: '0px',
                              top: `${offset}px`,
                              width: `${size}px`,
                              height: `${dropLineThicknessPx}px`,
                          }
                        : {
                              left: `${offset}px`,
                              top: '0px',
                              width: `${dropLineThicknessPx}px`,
                              height: `${size}px`,
                          },
                );
                line.hidden = false;
                dropPreview.lastBounds = {
                    offset,
                    size,
                };
            }

            trackPointerDrag({
                event,
                captureElement: host,
                onStart() {},
                onMove({clientX, clientY}) {
                    if (dropLine) {
                        dropPreview.position = isVertical ? clientY : clientX;
                        dropPreview.frameId ??= requestAnimationFrame(() => {
                            dropPreview.frameId = undefined;
                            drawDropPreview(dropLine);
                        });
                    }
                },
                onEnd(endEvent) {
                    if (dropPreview.frameId != undefined) {
                        cancelAnimationFrame(dropPreview.frameId);
                    }
                    if (dropLine) {
                        dropLine.hidden = true;
                    }
                    if (!endEvent) {
                        return;
                    }
                    const insertIndex = findInsertIndex(
                        isVertical ? endEvent.clientY : endEvent.clientX,
                    );
                    const reorderedIds: string[] = [];
                    shownTabs.forEach((tab) => {
                        if (tab === draggedTab) {
                            return;
                        }
                        if (reorderedIds.length === insertIndex) {
                            reorderedIds.push(draggedTab.id);
                        }
                        reorderedIds.push(tab.id);
                    });
                    if (reorderedIds.length <= insertIndex) {
                        reorderedIds.push(draggedTab.id);
                    }
                    /** Hidden tabs keep their saved order after the shown ones. */
                    if (shownTabs.length < order.length) {
                        const shownTabSet = new Set(shownTabs);
                        order.forEach((tab) => {
                            if (!shownTabSet.has(tab)) {
                                reorderedIds.push(tab.id);
                            }
                        });
                    }
                    context.uiLayout.setActivityBar({
                        order: reorderedIds,
                    });
                },
            });
        }

        const tabDisplays = shownTabs.map((tab): ViraTab => {
            const count = tab.findCount?.({
                context,
                state: context.activityStates[tab.id],
            });
            const isPending = pendingActivityIds.has(tab.id);
            const label = tab.label;
            const attention = isPending ? undefined : findTabAttention(tab, paneAttentionScopes);
            const icon = isPending ? pendingActivityIcon : attention && attentionIcons[attention];
            const cached = mainTabDisplaysByActivity.get(tab);
            if (
                cached?.label === label &&
                Object.is(cached.count, count) &&
                cached.tab.icon === icon &&
                cached.isPending === isPending
            ) {
                return cached.tab;
            }
            const labelText = count == undefined ? label : `${label} (${count})`;
            const tabDisplay = {
                label: isPending
                    ? html`
                          <span
                              style=${css`
                                  opacity: 0.6;
                              `}
                          >
                              ${labelText}
                          </span>
                      `
                    : labelText,
                icon,
                paths: cached?.tab.paths || createMainTabPaths(tab.id),
            } satisfies ViraTab;
            mainTabDisplaysByActivity.set(tab, {
                label,
                count,
                isPending,
                tab: tabDisplay,
            });
            return tabDisplay;
        });
        const tabStripDependencies: unknown[] = [];
        tabDisplays.forEach((display) => {
            const tabId = display.paths.fullPaths[0];
            const destinationPaths = tabId
                ? readRestoredSubPaths(tabId)
                : toTargetRoute(tabId).paths;
            /** Lit compares a flat list, so include the length to keep each tab's paths distinct. */
            tabStripDependencies.push(display, destinationPaths?.length ?? 0);
            if (destinationPaths) {
                for (const path of destinationPaths) {
                    tabStripDependencies.push(path);
                }
            }
        });
        tabStripDependencies.push(
            readTabUrl({
                tabPaths: emptyActivitySubPaths,
            }).url,
            router.params.sanitizeRoute,
            currentRoute,
            isVertical,
        );

        return html`
            ${isVertical ? brandMark : nothing}
            <div
                class="tabs"
                role="tablist"
                ${listen('pointerdown', onPointerDown)}
                ${listen('dragstart', (event) => {
                    /**
                     * Each tab is a link, and the browser's own link drag would cancel the pointer
                     * events the tab drag runs on.
                     */
                    event.preventDefault();
                })}
            >
                <${mainTabMenuTrigger}
                    ${listen(ViraMenuTrigger.events.openChange, (event) => {
                        if (event.target === event.currentTarget) {
                            updateState({
                                isVisibilityMenuOpen: event.detail,
                            });
                        }
                    })}
                >
                    ${guard(tabStripDependencies, () => {
                        return html`
                            <${ViraTabs.assign({
                                tabs: tabDisplays,
                                router: {
                                    createRouteUrl({paths}) {
                                        const activityId =
                                            paths?.[0] || host.instanceInputs.activityId;
                                        return readTabUrl({
                                            tabPaths: paths,
                                            activityId,
                                            subPaths: readRestoredSubPaths(activityId),
                                        });
                                    },
                                    setRouteOnDirectNavigation({paths}, event) {
                                        return router.setRouteOnDirectNavigation(
                                            toTargetRoute(paths?.[0]),
                                            event,
                                        );
                                    },
                                },
                                currentRoute,
                                barDirection: isVertical
                                    ? ViraTabsBarDirection.Right
                                    : ViraTabsBarDirection.Bottom,
                                color: ViraThemeColorName.blue,
                                shouldFillWidth: !isVertical,
                                shouldRotateLabels: isVertical,
                            })}
                                slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                            ></${ViraTabs}>
                        `;
                    })}
                    ${state.isVisibilityMenuOpen
                        ? guard(
                              [
                                  order,
                                  enabledActivities,
                                  pendingActivityIds,
                              ],
                              renderVisibilityMenu,
                          )
                        : nothing}
                </${ViraMenuTrigger}>
            </div>
            <div class="drop-line" hidden></div>
        `;
    },
});
