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
    trackPointerDrag,
    type AnyPaneDefinition,
    type AppContext,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    filterMap,
    getObjectTypedEntries,
    getObjectTypedValues,
    getOrSet,
    getOrSetFromMap,
} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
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
import {listActivityToggles, setActivityEnabled} from '../../util/activity-toggles.js';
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

type SavedTabLayouts = Readonly<UiLayout['tabLayouts']>;
const panesByList = new WeakMap<
    AppContext['panes'],
    ReadonlyMap<AnyPaneDefinition['id'], AnyPaneDefinition>
>();
const attentionSourcesByLayout = new WeakMap<
    SavedTabLayouts,
    WeakMap<AppContext['panes'], ReturnType<typeof collectPaneAttentionSources>>
>();

function collectPaneAttentionSources({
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
    const panesById = getOrSetFromMap(panesByList, panes, () => {
        return indexContributionsById(panes);
    });
    return layouts.flatMap(
        ([
            key,
            layout,
        ]) => {
            const {scope} = parsePaneGroupKey(key);
            return filterMap(
                getObjectTypedValues(layout.tabs),
                (paneTab) => {
                    const pane = panesById.get(paneTab.kind);
                    return pane?.findAttention
                        ? {
                              scope,
                              pane,
                              tabState: resolvePaneTabState({
                                  tabStateShape: pane.tabStateShape,
                                  tab: paneTab,
                              }),
                          }
                        : undefined;
                },
                check.isDefined,
            );
        },
    );
}

function groupPaneAttentionScopes(context: AppContext) {
    const tabLayouts = context.uiLayout.value.layout?.tabLayouts;
    if (!tabLayouts) {
        return undefined;
    }
    const sourcesByPaneList = getOrSetFromMap(
        attentionSourcesByLayout,
        tabLayouts,
        () => new WeakMap(),
    );
    const sources = getOrSetFromMap(sourcesByPaneList, context.panes, () => {
        return collectPaneAttentionSources({
            tabLayouts,
            panes: context.panes,
        });
    });
    const scopesByAttention: Partial<
        Record<PaneAttention, Set<(typeof sources)[number]['scope']>>
    > = {};
    sources.forEach(({scope, pane, tabState}) => {
        const attention = pane.findAttention?.({
            tabState,
            context,
        });
        if (attention) {
            getOrSet(scopesByAttention, attention, () => new Set()).add(scope);
        }
    });
    return scopesByAttention;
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
            /** Where a dragged tab would land, relative to the host. */
            dropLine: undefined as
                | Readonly<{
                      left: number;
                      top: number;
                      width: number;
                      height: number;
                  }>
                | undefined,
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
        const pendingActivityIds = context.plugins.value.pendingActivityIds;
        const paneAttentionScopes = shownTabs.some((tab) => {
            return !!tab.findShownPaneAttentions && !pendingActivityIds.includes(tab.id);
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
                                context,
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
                    const insertIndex = findInsertIndex(moveEvent);
                    const hostRect = host.getBoundingClientRect();
                    const nextRect = dropTargets[insertIndex]?.getBoundingClientRect();
                    const previousRect = dropTargets[insertIndex - 1]?.getBoundingClientRect();
                    const edge = nextRect
                        ? isVertical
                            ? nextRect.top
                            : nextRect.left
                        : previousRect
                          ? isVertical
                              ? previousRect.bottom
                              : previousRect.right
                          : 0;
                    const nextDropLine = isVertical
                        ? {
                              left: 0,
                              top: edge - hostRect.top - dropLineThicknessPx / 2,
                              width: hostRect.width,
                              height: dropLineThicknessPx,
                          }
                        : {
                              left: edge - hostRect.left - dropLineThicknessPx / 2,
                              top: 0,
                              width: dropLineThicknessPx,
                              height: hostRect.height,
                          };
                    if (!check.deepEquals(host.instanceState.dropLine, nextDropLine)) {
                        updateState({
                            dropLine: nextDropLine,
                        });
                    }
                },
                onEnd(endEvent) {
                    updateState({
                        dropLine: undefined,
                    });
                    if (!endEvent) {
                        return;
                    }
                    const insertIndex = findInsertIndex(endEvent);
                    const reordered = shownTabs
                        .filter((tab) => tab !== draggedTab)
                        .toSpliced(insertIndex, 0, draggedTab);
                    context.uiLayout.setActivityBar({
                        order: [
                            ...reordered,
                            ...order.filter((tab) => !shownTabs.includes(tab)),
                        ].map((tab) => tab.id),
                    });
                },
            });
        }

        const dropLine = state.dropLine;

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
                            const isPending = pendingActivityIds.includes(tab.id);
                            const label =
                                count == undefined ? tab.label : `${tab.label} (${count})`;
                            const attention =
                                isPending || !tab.findShownPaneAttentions
                                    ? undefined
                                    : paneAttentionPriority.find((candidate) => {
                                          const scopes = paneAttentionScopes?.[candidate];
                                          return (
                                              !!scopes &&
                                              [...scopes].some((scope) => {
                                                  return tab
                                                      .findShownPaneAttentions?.(scope)
                                                      .includes(candidate);
                                              })
                                          );
                                      });
                            return {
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
                                icon: isPending
                                    ? pendingActivityIcon
                                    : attention && attentionIcons[attention],
                                paths: {
                                    path: tab.id,
                                    fullPaths: [
                                        tab.id,
                                    ],
                                    PathsType: [
                                        tab.id,
                                    ],
                                },
                            };
                        }),
                        router: mainTabRouter,
                        currentRoute: {
                            paths: [
                                inputs.activityId,
                            ],
                            search: undefined,
                            hash: undefined,
                        },
                        barDirection: isVertical
                            ? ViraTabsBarDirection.Right
                            : ViraTabsBarDirection.Bottom,
                        color: ViraThemeColorName.blue,
                        shouldFillWidth: !isVertical,
                        shouldRotateLabels: isVertical,
                    })}
                        slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                    ></${ViraTabs}>
                    ${state.isVisibilityMenuOpen ? renderVisibilityMenu() : nothing}
                </${ViraMenuTrigger}>
            </div>
            ${dropLine
                ? html`
                      <div
                          class="drop-line"
                          style=${css`
                              left: ${dropLine.left}px;
                              top: ${dropLine.top}px;
                              width: ${dropLine.width}px;
                              height: ${dropLine.height}px;
                          `}
                      ></div>
                  `
                : nothing}
        `;
    },
});
