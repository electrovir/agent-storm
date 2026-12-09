import {parsePaneGroupKey, type UiLayout} from '@agent-storm/common';
import {
    AgentStormMarkIcon,
    countElementsBefore,
    defineAppElement,
    findElementIndexAt,
    indexContributionsById,
    isActivityEnabled,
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
    getObjectTypedEntries,
    getObjectTypedValues,
    getOrSetFromMap,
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
import {findActivityById, orderMainTabs} from '../../util/activity-route.js';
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
    }>
>();

const mainTabDisplaysByActivity = new WeakMap<
    AppContext['activities'][number],
    Readonly<{
        labelText: string;
        isPending: boolean;
        tab: ViraTab;
    }>
>();
const currentMainTabRouteByHost = new WeakMap<HTMLElement, FullSpaRoute>();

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
const paneAttentionIndexByList = new WeakMap<
    AppContext['panes'],
    Readonly<{
        panesById: ReadonlyMap<AnyPaneDefinition['id'], AnyPaneDefinition>;
        sourcesByTabs: WeakMap<SavedPaneTabs, ReturnType<typeof collectTabAttentionSources>>;
    }>
>();
const attentionGroupsByLayout = new WeakMap<
    SavedTabLayouts,
    WeakMap<AppContext['panes'], ReturnType<typeof collectPaneAttentionGroups>>
>();

function collectTabAttentionSources(
    tabs: SavedPaneTabs,
    panesById: ReadonlyMap<AnyPaneDefinition['id'], AnyPaneDefinition>,
) {
    /** One pass that skips panes with no attention check, so no array of every tab is built. */
    const sources = [];
    for (const tab of getObjectTypedValues(tabs)) {
        const pane = panesById.get(tab.kind);
        if (pane?.findAttention) {
            sources.push({
                pane,
                tabState: resolvePaneTabState({
                    tabStateShape: pane.tabStateShape,
                    tab,
                }),
            });
        }
    }
    return sources;
}

function collectPaneAttentionGroups({
    tabLayouts,
    panes,
}: Readonly<{
    tabLayouts: SavedTabLayouts;
    panes: AppContext['panes'];
}>) {
    const layouts = getObjectTypedEntries(tabLayouts);
    if (!layouts.length) {
        return [];
    }
    const index = getOrSetFromMap(paneAttentionIndexByList, panes, () => {
        return {
            panesById: indexContributionsById(panes),
            sourcesByTabs: new WeakMap(),
        };
    });
    const groups = [];
    for (const [
        key,
        layout,
    ] of layouts) {
        const sources = getOrSetFromMap(index.sourcesByTabs, layout.tabs, () => {
            return collectTabAttentionSources(layout.tabs, index.panesById);
        });
        if (sources.length) {
            groups.push({
                scope: parsePaneGroupKey(key).scope,
                sources,
            });
        }
    }
    return groups;
}

function groupPaneAttentionScopes(context: AppContext) {
    const tabLayouts = context.uiLayout.value.layout?.tabLayouts;
    if (!tabLayouts) {
        return undefined;
    }
    const groupsByPaneList = getOrSetFromMap(
        attentionGroupsByLayout,
        tabLayouts,
        () => new WeakMap(),
    );
    const groups = getOrSetFromMap(groupsByPaneList, context.panes, () => {
        return collectPaneAttentionGroups({
            tabLayouts,
            panes: context.panes,
        });
    });
    /** Stays undefined while no pane reports attention, so most renders allocate no sets. */
    let scopesByAttention:
        | Partial<Record<PaneAttention, Set<(typeof groups)[number]['scope']>>>
        | undefined;
    for (const {scope, sources} of groups) {
        for (const {pane, tabState} of sources) {
            const attention = pane.findAttention?.({
                tabState,
                context,
            });
            if (attention) {
                scopesByAttention ??= {};
                const scopes = (scopesByAttention[attention] ??= new Set());
                scopes.add(scope);
            }
        }
    }
    if (!scopesByAttention) {
        return undefined;
    }
    return filterMap(
        paneAttentionPriority,
        (attention) => {
            const scopes = scopesByAttention[attention];
            return (
                scopes && {
                    attention,
                    scopes,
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
    const shownAttentionsByScope =
        paneAttentionScopes.length > 1
            ? new Map<string | undefined, ReadonlyArray<PaneAttention>>()
            : undefined;
    for (const {attention, scopes} of paneAttentionScopes) {
        for (const scope of scopes) {
            const cached = shownAttentionsByScope?.get(scope);
            const shownAttentions = cached ?? tab.findShownPaneAttentions(scope);
            if (shownAttentions.includes(attention)) {
                return attention;
            }
            if (!cached) {
                shownAttentionsByScope?.set(scope, shownAttentions);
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
        const enabledActivities = layout?.enabledActivities;
        const cachedShownTabs = shownTabsByOrder.get(order);
        const shownTabs =
            cachedShownTabs && cachedShownTabs.enabledActivities === enabledActivities
                ? cachedShownTabs.tabs
                : order.filter((tab) => isActivityEnabled(context, tab));
        if (shownTabs !== cachedShownTabs?.tabs) {
            shownTabsByOrder.set(order, {
                enabledActivities,
                tabs: shownTabs,
            });
        }
        const pendingActivityIds = getPendingActivityIdSet(
            context.plugins.value.pendingActivityIds,
        );
        const paneAttentionScopes = shownTabs.some((tab) => {
            return !!tab.findShownPaneAttentions && !pendingActivityIds.has(tab.id);
        })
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

        /** A main tab returns to what it last had selected. */
        function toTargetRoute(route: Readonly<Partial<FullSpaRoute>>) {
            const tabId = route.paths?.[0] || inputs.activityId;
            const tab = findActivityById(context.activities, tabId);
            return {
                paths: [
                    tabId,
                    ...(tab?.findRestoredSubPaths?.({
                        context,
                        state: context.activityStates[tabId],
                    }) || []),
                ],
            };
        }

        const mainTabRouter: (typeof ViraTabs.InputsType)['router'] = {
            createRouteUrl(route) {
                return router.createRouteUrl(toTargetRoute(route));
            },
            setRouteOnDirectNavigation(route, event) {
                return router.setRouteOnDirectNavigation(toTargetRoute(route), event);
            },
        };

        function onPointerDown(event: PointerEvent) {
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
            function findInsertIndex({clientX, clientY}: Readonly<PointerEvent>) {
                return countElementsBefore({
                    elements: dropTargets,
                    position: isVertical ? clientY : clientX,
                    isVertical,
                });
            }

            trackPointerDrag({
                event,
                captureElement: host,
                onStart() {},
                onMove(moveEvent) {
                    if (!dropLine) {
                        return;
                    }
                    const insertIndex = findInsertIndex(moveEvent);
                    const hostRect = host.getBoundingClientRect();
                    const edge =
                        dropTargets[insertIndex]?.getBoundingClientRect()[
                            isVertical ? 'top' : 'left'
                        ] ??
                        dropTargets[insertIndex - 1]?.getBoundingClientRect()[
                            isVertical ? 'bottom' : 'right'
                        ] ??
                        0;
                    Object.assign(
                        dropLine.style,
                        isVertical
                            ? {
                                  left: '0px',
                                  top: `${edge - hostRect.top - dropLineThicknessPx / 2}px`,
                                  width: `${hostRect.width}px`,
                                  height: `${dropLineThicknessPx}px`,
                              }
                            : {
                                  left: `${edge - hostRect.left - dropLineThicknessPx / 2}px`,
                                  top: '0px',
                                  width: `${dropLineThicknessPx}px`,
                                  height: `${hostRect.height}px`,
                              },
                    );
                    dropLine.hidden = false;
                },
                onEnd(endEvent) {
                    if (dropLine) {
                        dropLine.hidden = true;
                    }
                    if (!endEvent) {
                        return;
                    }
                    const insertIndex = findInsertIndex(endEvent);
                    const reorderedIds = shownTabs
                        .filter((tab) => tab !== draggedTab)
                        .toSpliced(insertIndex, 0, draggedTab)
                        .map((tab) => tab.id);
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
                    <${ViraTabs.assign({
                        tabs: shownTabs.map((tab): ViraTab => {
                            const count = tab.findCount?.({
                                context,
                                state: context.activityStates[tab.id],
                            });
                            const isPending = pendingActivityIds.has(tab.id);
                            const label =
                                count == undefined ? tab.label : `${tab.label} (${count})`;
                            const attention = isPending
                                ? undefined
                                : findTabAttention(tab, paneAttentionScopes);
                            const icon = isPending
                                ? pendingActivityIcon
                                : attention && attentionIcons[attention];
                            const cached = mainTabDisplaysByActivity.get(tab);
                            if (
                                cached?.labelText === label &&
                                cached.tab.icon === icon &&
                                cached.isPending === isPending
                            ) {
                                return cached.tab;
                            }
                            const tabDisplay = {
                                label: isPending
                                    ? html`
                                          <span
                                              style=${css`
                                                  opacity: 0.6;
                                              `}
                                          >
                                              ${label}
                                          </span>
                                      `
                                    : label,
                                icon,
                                paths: cached?.tab.paths ?? createMainTabPaths(tab.id),
                            } satisfies ViraTab;
                            mainTabDisplaysByActivity.set(tab, {
                                labelText: label,
                                isPending,
                                tab: tabDisplay,
                            });
                            return tabDisplay;
                        }),
                        router: mainTabRouter,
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
