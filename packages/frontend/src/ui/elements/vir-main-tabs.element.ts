import {type UiLayout} from '@agent-storm/common';
import {
    AgentStormMarkIcon,
    countElementsBefore,
    defineAppElement,
    findElementIndexAt,
    groupPaneAttentionScopes,
    isActivityEnabled,
    isPointerDragPress,
    paneAttentionDisplays,
    queryInlineTabElements,
    sidebarContextMenuOffset,
    toStaticTabRoute,
    trackPointerDrag,
    type AppContext,
    type PaneAttention,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {type PartialWithUndefined} from '@augment-vir/common';
import {css, guard, html, listen, nothing} from 'element-vir';
import {type FullSpaRoute} from 'spa-router-vir';
import {
    createSizedIcon,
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
/** The enabled tabs per tab order, until the enabled activities setting changes. */
const shownTabsByOrder = new WeakMap<
    AppContext['activities'],
    Readonly<{
        enabledActivities: Readonly<UiLayout['enabledActivities']> | undefined;
        tabs: AppContext['activities'];
        attentionTabIds: ReadonlyArray<string>;
    }>
>();

function readShownTabs(
    order: AppContext['activities'],
    context: Readonly<AppContext>,
    enabledActivities: Readonly<UiLayout['enabledActivities']> | undefined,
) {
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

function readRestoredSubPaths(context: Readonly<AppContext>, tabId: string) {
    const tab = findActivityById(context.activities, tabId);
    return tab?.findRestoredSubPaths?.({
        context,
        state: context.activityStates[tabId],
    });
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
        const enabledActivities = layout?.enabledActivities;
        const {tabs: shownTabs, attentionTabIds} = readShownTabs(order, context, enabledActivities);
        const pendingActivityIds = getPendingActivityIdSet(
            context.plugins.value.pendingActivityIds,
        );
        const paneAttentionScopes =
            attentionTabIds.length &&
            (!pendingActivityIds || attentionTabIds.some((id) => !pendingActivityIds.has(id)))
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
        function toTargetRoute(tabId: string | undefined) {
            const targetId = tabId || host.instanceInputs.activityId;
            return {
                paths: [
                    targetId,
                    ...(readRestoredSubPaths(host.instanceInputs.context, targetId) || []),
                ],
            };
        }

        function onPointerDown(event: PointerEvent) {
            if (!isPointerDragPress(event)) {
                return;
            }
            const elements = queryInlineTabElements(
                host.shadowRoot.querySelector(ViraTabs.tagName),
            );
            const draggedIndex = findElementIndexAt({
                elements,
                clientX: event.clientX,
                clientY: event.clientY,
            });
            const draggedTab = shownTabs[draggedIndex];
            if (!draggedTab) {
                return;
            }
            let dropPreview:
                | {
                      line: HTMLDivElement;
                      position: number;
                      frameId: number | undefined;
                      lastBounds: Readonly<{offset: number; size: number}> | undefined;
                  }
                | undefined;

            let dropTargets: ReadonlyArray<Element> | undefined;
            function readDropTargets() {
                dropTargets ||= Array.from(elements).toSpliced(draggedIndex, 1);
                return dropTargets;
            }

            function drawDropPreview({
                line,
                position,
                lastBounds,
            }: Readonly<NonNullable<typeof dropPreview>>) {
                const targets = readDropTargets();
                const insertIndex = countElementsBefore({
                    elements: targets,
                    position,
                    isVertical,
                });
                const hostRect = host.getBoundingClientRect();
                const edge =
                    targets[insertIndex]?.getBoundingClientRect()[isVertical ? 'top' : 'left'] ??
                    targets[insertIndex - 1]?.getBoundingClientRect()[
                        isVertical ? 'bottom' : 'right'
                    ] ??
                    0;
                const offset =
                    edge - (isVertical ? hostRect.top : hostRect.left) - dropLineThicknessPx / 2;
                const size = isVertical ? hostRect.width : hostRect.height;
                if (lastBounds?.offset === offset && lastBounds.size === size && !line.hidden) {
                    return lastBounds;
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
                return {
                    offset,
                    size,
                };
            }

            trackPointerDrag({
                event,
                captureElement: host,
                onStart() {
                    const line = host.shadowRoot.querySelector<HTMLDivElement>('.drop-line');
                    if (line) {
                        dropPreview = {
                            line,
                            position: 0,
                            frameId: undefined,
                            lastBounds: undefined,
                        };
                    }
                },
                onMove({clientX, clientY}) {
                    const preview = dropPreview;
                    if (preview) {
                        preview.position = isVertical ? clientY : clientX;
                        preview.frameId ??= requestAnimationFrame(() => {
                            preview.frameId = undefined;
                            preview.lastBounds = drawDropPreview(preview);
                        });
                    }
                },
                onEnd(endEvent) {
                    if (dropPreview) {
                        if (dropPreview.frameId != undefined) {
                            cancelAnimationFrame(dropPreview.frameId);
                        }
                        dropPreview.line.hidden = true;
                    }
                    if (!endEvent) {
                        return;
                    }
                    const insertIndex = countElementsBefore({
                        elements: readDropTargets(),
                        position: isVertical ? endEvent.clientY : endEvent.clientX,
                        isVertical,
                    });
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
            const isPending = pendingActivityIds?.has(tab.id) ?? false;
            const label = tab.label;
            const attention = isPending ? undefined : findTabAttention(tab, paneAttentionScopes);
            const icon = isPending
                ? pendingActivityIcon
                : attention && paneAttentionDisplays[attention].icon;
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
                ? readRestoredSubPaths(context, tabId)
                : toTargetRoute(tabId).paths;
            /** Display objects delimit the string paths in Lit's flat dependency list. */
            tabStripDependencies.push(display);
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
                     * Each tab is a link, and the browser's own link drag would cancel the pointer events
                     * the tab drag runs on.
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
                                            subPaths: readRestoredSubPaths(
                                                host.instanceInputs.context,
                                                activityId,
                                            ),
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
