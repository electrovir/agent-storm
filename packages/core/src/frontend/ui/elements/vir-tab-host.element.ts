import {SplitDirection, SplitEdge, type PaneTab, type TabState} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    clamp,
    getObjectTypedKeys,
    getObjectTypedValues,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {convertDuration} from 'date-vir';
import {
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    type HtmlInterpolation,
} from 'element-vir';
import {
    LucidePanelRightIcon,
    LucidePlusIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraLink,
    ViraMenuTrigger,
    ViraSize,
    ViraTabs,
    ViraTabsBarDirection,
    ViraTabsIconLayout,
    viraTheme,
    viraThemeByKeys,
    ViraThemeColorName,
    type ViraIconSvg,
    type ViraMenuItemEntry,
    type ViraTab,
} from 'vira';
import {isDebugLogEnabled, logDebug} from '../../util/debug-log.js';
import {findTabSwitchOffset} from '../../util/keyboard-shortcuts.js';
import {type NewTabRequest} from '../../util/plugin-api.js';
import {staticTabRouter, toStaticTabRoute} from '../../util/static-tab-router.js';
import {
    findElementIndexAt,
    isPointerDragPress,
    queryInlineTabElements,
    trackPointerDrag,
} from '../../util/tab-drag.js';
import {
    extractTabSelection,
    findDisplayedTabId,
    findMobileDisplayedTabId,
    listTabIds,
    moveTab,
    resizeSplit,
    selectNeighborTab,
    selectTab,
    splitTab,
    type TabLayout,
} from '../../util/tab-layout.js';
import {defineAppElement} from '../define-app-element.js';
import {sidebarContextMenuOffset} from './sidebar-menu-styles.js';
import {VirResizeDivider} from './vir-resize-divider.element.js';

const stripContextMenu = ViraMenuTrigger.assign({
    trigger: PopoverTrigger.ContextMenu,
    popoverAnchor: PopoverAnchor.Mouse,
    popoverOffset: sidebarContextMenuOffset,
});

function renderNewTabButton(icon: ViraIconSvg, tooltipLabel: string) {
    return html`
        <${ViraButton.assign({
            buttonSize: ViraSize.Small,
            buttonEmphasis: ViraEmphasis.Subtle,
            color: ViraColorVariant.Neutral,
            icon,
        })}
            slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
            ${tooltip(tooltipLabel)}
        ></${ViraButton}>
    `;
}

const newTabButton = renderNewTabButton(LucidePlusIcon, 'New tab');
const splitTabButton = renderNewTabButton(LucidePanelRightIcon, 'New tab in right split');
/** Whether a splits table has a row split, so renders scan each table once. */
const hasRowSplitByTable = new WeakMap<Readonly<TabLayout['splits']>, boolean>();

function hasRowSplit(splits: Readonly<TabLayout['splits']>) {
    const cached = hasRowSplitByTable.get(splits);
    if (cached != undefined) {
        return cached;
    }
    const hasRow = getObjectTypedKeys(splits).some(
        (splitId) => splits[splitId]?.direction === SplitDirection.Row,
    );
    hasRowSplitByTable.set(splits, hasRow);
    return hasRow;
}

const tabPathsByTab = new WeakMap<Readonly<PaneTab>, ViraTab['paths']>();
const dropOrdersByTabIds = new WeakMap<
    ReadonlyArray<string>,
    Readonly<{
        tabId: string;
        originalIndex: number;
        remainingTabIndexes: ReadonlyMap<string, number>;
        remainingTabCount: number;
    }>
>();

function readDropOrder(tabIds: ReadonlyArray<string>, tabId: string) {
    const cached = dropOrdersByTabIds.get(tabIds);
    if (cached?.tabId === tabId) {
        return cached;
    }
    const originalIndex = tabIds.indexOf(tabId);
    const remainingTabIndexes = new Map<string, number>();
    let remainingTabCount = 0;
    tabIds.forEach((id, index) => {
        if (id !== tabId) {
            if (!remainingTabIndexes.has(id)) {
                remainingTabIndexes.set(id, originalIndex < 0 ? index : remainingTabCount);
            }
            remainingTabCount++;
        }
    });
    const order = {
        tabId,
        originalIndex,
        remainingTabIndexes,
        remainingTabCount: originalIndex < 0 ? tabIds.length : remainingTabCount,
    };
    dropOrdersByTabIds.set(tabIds, order);
    return order;
}

function getTabPaths(tab: Readonly<PaneTab> | undefined, tabId: string) {
    const cached = tab && tabPathsByTab.get(tab);
    if (cached?.path === tabId) {
        return cached;
    }
    const fullPaths = [
        tabId,
    ];
    const paths = {
        path: tabId,
        fullPaths,
        PathsType: fullPaths,
    } satisfies ViraTab['paths'];
    if (tab) {
        tabPathsByTab.set(tab, paths);
    }
    return paths;
}

/** What the tab host shows for one tab of the layout. */
export type TabHostTab = {
    label: HtmlInterpolation;
    /** An unavailable tab keeps its place in the layout but leaves its strip until it's back. */
    isAvailable: boolean;
    /** The tab's right-click (or long-press) menu. */
    menuEntries: ReadonlyArray<ViraMenuItemEntry>;
} & PartialWithUndefined<{
    icon: ViraIconSvg;
}>;

type TabHostDisplays = Readonly<Record<string, Readonly<TabHostTab>>>;

const stripTabsByHost = new WeakMap<
    HTMLElement,
    WeakMap<
        ReadonlyArray<string>,
        Readonly<{
            tabDisplays: TabHostDisplays;
            layoutTabs: Readonly<TabLayout['tabs']>;
            tabs: ReadonlyArray<Readonly<ViraTab>>;
        }>
    >
>();

function readStripTabs({
    host,
    tabIds,
    tabDisplays,
    layoutTabs,
}: Readonly<{
    host: HTMLElement;
    tabIds: ReadonlyArray<string>;
    tabDisplays: TabHostDisplays;
    layoutTabs: Readonly<TabLayout['tabs']>;
}>) {
    let tabsByIds = stripTabsByHost.get(host);
    if (!tabsByIds) {
        tabsByIds = new WeakMap();
        stripTabsByHost.set(host, tabsByIds);
    }
    const cached = tabsByIds.get(tabIds);
    if (cached?.tabDisplays === tabDisplays && cached.layoutTabs === layoutTabs) {
        return cached.tabs;
    }
    const previousTabs = cached?.tabs;
    let changedTabs: Readonly<ViraTab>[] | undefined;
    let tabCount = 0;
    tabIds.forEach((tabId) => {
        const tab = tabDisplays[tabId];
        if (!tab?.isAvailable) {
            return;
        }
        const paths = getTabPaths(layoutTabs[tabId], tabId);
        const previous = previousTabs?.[tabCount];
        if (
            previous?.paths === paths &&
            previous.label === tab.label &&
            previous.icon === tab.icon &&
            previous.contextMenuEntries === tab.menuEntries
        ) {
            changedTabs?.push(previous);
        } else {
            changedTabs ||= previousTabs?.slice(0, tabCount) || [];
            changedTabs.push({
                label: tab.label,
                icon: tab.icon,
                contextMenuEntries: tab.menuEntries,
                paths,
            });
        }
        tabCount++;
    });
    const tabs =
        changedTabs ||
        (previousTabs?.length === tabCount ? previousTabs : previousTabs?.slice(0, tabCount)) ||
        [];
    tabsByIds.set(tabIds, {
        tabDisplays,
        layoutTabs,
        tabs,
    });
    return tabs;
}

export type TabHostNewTabOption = {
    label: HtmlInterpolation;
    kind: string;
    /** The new tab's own state. */
    state: Readonly<TabState> | undefined;
} & PartialWithUndefined<{
    /** Runs instead of opening a tab, for an entry that can't open one yet. */
    openInstead(): void;
}>;

/** Traces tab clicks that don't select, while debug logging is on. */
function logTabDebug(event: string, details: Readonly<Record<string, unknown>>) {
    logDebug(`tabHost.${event}`, details);
}

function describeElement(target: EventTarget | undefined) {
    if (!(target instanceof Element)) {
        return target ? target.constructor.name : 'none';
    }
    return [
        target.tagName.toLowerCase(),
        target.className ? `.${target.className}` : '',
        ` "${(target.textContent || '').trim().slice(0, 30)}"`,
    ].join('');
}

/** Every mounted tab host, with how to switch from its focused tab to one `offset` places away. */
const tabSwitchersByHost = new Map<HTMLElement, (offset: number) => void>();
globalThis.addEventListener(
    'pointerdown',
    (event) => {
        if (!isDebugLogEnabled()) {
            return;
        }
        const path = event.composedPath();
        tabSwitchersByHost.forEach((switchTab, tabHost) => {
            tabHost.shadowRoot?.querySelectorAll('.strip-tabs').forEach((strip) => {
                const rect = strip.getBoundingClientRect();
                const isInside =
                    event.clientX >= rect.left &&
                    event.clientX <= rect.right &&
                    event.clientY >= rect.top &&
                    event.clientY <= rect.bottom;
                if (isInside && !path.includes(strip)) {
                    logTabDebug('strip covered', {
                        path: path.slice(0, 6).map((target) => describeElement(target)),
                    });
                }
            });
        });
    },
    {
        capture: true,
    },
);

const lastSwitched: {host: HTMLElement | undefined} = {
    host: undefined,
};

function isShownTabHost(target: EventTarget | undefined): target is HTMLElement {
    return (
        check.instanceOf(target, HTMLElement) &&
        tabSwitchersByHost.has(target) &&
        target.checkVisibility()
    );
}

/** Tab hosts nest, and hidden activities keep theirs mounted, so only one may take the shortcut. */
function findTabHostToSwitch(path: ReadonlyArray<EventTarget>) {
    const focusedHost = path.find(isShownTabHost);
    if (focusedHost) {
        return focusedHost;
    } else if (isShownTabHost(lastSwitched.host)) {
        /** Switching away from the content that had focus leaves focus on no tab host. */
        return lastSwitched.host;
    } else {
        return Array.from(tabSwitchersByHost.keys()).find(isShownTabHost);
    }
}

/** Capture phase, so an editor or terminal with focus can't use the keys first. */
globalThis.addEventListener(
    'keydown',
    (event) => {
        const offset = findTabSwitchOffset(event);
        if (!offset) {
            return;
        }
        const path = event.composedPath();
        if (path.some((target) => check.instanceOf(target, HTMLDialogElement))) {
            return;
        }
        const tabHost = findTabHostToSwitch(path);
        if (!tabHost) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        lastSwitched.host = tabHost;
        tabSwitchersByHost.get(tabHost)?.(offset);
    },
    {
        capture: true,
    },
);

type PixelRect = Readonly<{
    left: number;
    top: number;
    width: number;
    height: number;
}>;

/** Where a dragged tab would land, and the outline of that spot relative to the host. */
type DropTarget = Readonly<{
    apply: (layout: Readonly<TabLayout>) => Readonly<TabLayout>;
    preview: PixelRect;
}>;

/** How close to a group's edge, as a share of its size, a dropped tab splits the group. */
const splitEdgeShare = 0.25;

/** The smallest share of a split a resize leaves either side of its divider. */
const minSplitShare = 0.1;

const dropLineWidthPx = 2;

function isPointInRect({
    rect,
    clientX,
    clientY,
}: Readonly<{
    rect: Readonly<DOMRect>;
    clientX: number;
    clientY: number;
}>) {
    return (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
    );
}

/** Which edge of `rect` a pointer at `clientX`, `clientY` is near, if any. */
function findDropEdge({
    rect,
    clientX,
    clientY,
}: Readonly<{
    rect: Readonly<DOMRect>;
    clientX: number;
    clientY: number;
}>) {
    const left = rect.width ? (clientX - rect.left) / rect.width : 0.5;
    const top = rect.height ? (clientY - rect.top) / rect.height : 0.5;
    const right = 1 - left;
    const bottom = 1 - top;
    const isRightCloser = right < left;
    const isBottomCloser = bottom < top;
    const horizontal = isRightCloser ? right : left;
    const vertical = isBottomCloser ? bottom : top;
    const isVerticalCloser = vertical < horizontal;
    if ((isVerticalCloser ? vertical : horizontal) < splitEdgeShare) {
        if (isVerticalCloser) {
            return isBottomCloser ? SplitEdge.Bottom : SplitEdge.Top;
        }
        return isRightCloser ? SplitEdge.Right : SplitEdge.Left;
    }
    return undefined;
}

/** The half of a group's body a tab dropped on each edge takes over. */
const splitPreviewByEdge: Readonly<Record<SplitEdge, (rect: PixelRect) => PixelRect>> = {
    [SplitEdge.Left](rect) {
        return {
            ...rect,
            width: rect.width / 2,
        };
    },
    [SplitEdge.Right](rect) {
        const halfWidth = rect.width / 2;
        return {
            ...rect,
            left: rect.left + halfWidth,
            width: halfWidth,
        };
    },
    [SplitEdge.Top](rect) {
        return {
            ...rect,
            height: rect.height / 2,
        };
    },
    [SplitEdge.Bottom](rect) {
        const halfHeight = rect.height / 2;
        return {
            ...rect,
            top: rect.top + halfHeight,
            height: halfHeight,
        };
    },
};

function stopPropagation(event: Event) {
    event.stopPropagation();
}

/**
 * A folder's tabs: groups of tabs tiled by splits, each group with its own tab strip. Tabs drag to
 * reorder, to another group's strip or body, or onto a group's edge to split it. Mobile shows every
 * tab in one strip and only one tab at a time.
 *
 * Each shown tab's content is a light-DOM child of the host with `slot="tab-<tab id>"`, so content
 * keeps its DOM (a terminal keeps its connection) when its tab moves between groups.
 */
export const VirTabHost = defineAppElement<{
    layout: Readonly<TabLayout>;
    tabs: TabHostDisplays;
    newTabOptions: ReadonlyArray<Readonly<TabHostNewTabOption>>;
    isMobile: boolean;
}>()({
    tagName: 'vir-tab-host',
    events: {
        layoutChanged: defineElementEvent<Readonly<TabLayout>>(),
        /** The tab shown in the group the user last focused, for panes that look different then. */
        focusedTabChanged: defineElementEvent<string | undefined>(),
        newTabRequested: defineElementEvent<NewTabRequest>(),
    },
    state() {
        return {
            /**
             * The group last given focus. Kept here rather than saved in the layout so clicking
             * around doesn't write to the server.
             */
            focusedGroupId: undefined as string | undefined,
            /** The last tab sent in a focusedTabChanged event. */
            focusedTabId: undefined as string | undefined,
            dropPreview: undefined satisfies PixelRect | undefined as PixelRect | undefined,
            dividerBindings: new WeakMap<
                Readonly<TabLayout['splits'][string]>,
                Readonly<{splitId: string; bindings: ReadonlyArray<HtmlInterpolation>}>
            >(),
            /** A divider drag in progress, whose sizes show until the drag ends and stores them. */
            resizing: undefined as
                | Readonly<{
                      splitId: string;
                      index: number;
                      startSizes: ReadonlyArray<number>;
                      containerPx: number;
                      sizes: ReadonlyArray<number>;
                  }>
                | undefined,
            /**
             * The tab whose menu the strip's menu shows instead of the new-tab entries, set by the
             * last press on a strip.
             */
            stripMenuTabId: undefined as string | undefined,
        };
    },
    init({host, dispatch, events}) {
        /**
         * Element events bubble, so without this, changing the tabs of an activity shown inside
         * another tab also replaces the layout of the tabs around it.
         */
        getObjectTypedValues(events).forEach((event) => {
            host.addEventListener(event.type, stopPropagation);
        });
        tabSwitchersByHost.set(host, (offset) => {
            const current = host.instanceInputs.layout;
            const focusedTabId = host.instanceState.focusedTabId;
            const updated = focusedTabId
                ? selectNeighborTab(current, {
                      tabId: focusedTabId,
                      offset,
                      isAvailable(tabId) {
                          return !!host.instanceInputs.tabs[tabId]?.isAvailable;
                      },
                      isMobile: host.instanceInputs.isMobile,
                  })
                : current;
            if (updated !== current) {
                dispatch(
                    new events.layoutChanged({
                        detail: updated,
                    }),
                );
            }
        });
    },
    cleanup({host}) {
        tabSwitchersByHost.delete(host);
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            position: relative;
            width: 100%;
            height: 100%;
            min-height: 0;
        }

        .node {
            display: flex;
            flex-basis: 0;
            min-width: 0;
            min-height: 0;
            /* 'clip', not 'hidden': iOS scrolls a hidden box to reveal a focused input inside it. */
            overflow: clip;
        }

        .split {
            flex-direction: row;

            &[data-column] {
                flex-direction: column;
            }
        }

        .group {
            flex-direction: column;
        }

        .root {
            flex-grow: 1;
        }

        .strip {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 4px;
            padding-right: 4px;
            font-size: 12px;
            border-bottom: 1px solid
                ${viraTheme.colors['vira-grey-foreground-decoration'].foreground.value};
        }

        /*
         * vir-mobile-sidebar's hamburger and gear sit absolutely positioned over the strip's left
         * end (6px inset on two 24px buttons 16px apart). The height centers the tabs on them.
         */
        .mobile > .strip {
            min-height: 30px;
            padding-left: 74px;
        }

        .strip-tabs {
            flex-grow: 1;
            flex-shrink: 1;
            align-self: flex-end;
            min-width: 0;

            /**
             * Vira sizes the trigger to its content, which would leave the tabs measuring their own
             * width: they collapse into their overflow menu, shrink the trigger, and expand again,
             * forever.
             */
            & ${ViraMenuTrigger} {
                width: 100%;
            }

            /** The strip draws this line instead, so it runs under the strip's buttons too. */
            & ${ViraTabs} {
                ${ViraTabs.cssVars['vira-tabs-tab-padding-inline'].name}: 8px;
                width: 100%;
                border-bottom: none;
            }
        }

        .strip-actions {
            display: flex;
            flex-shrink: 0;
            align-items: center;
            gap: 6px;
        }

        .body {
            position: relative;
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
        }

        .empty-message {
            padding: 16px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            font-size: 12px;
        }

        .drop-preview {
            position: absolute;
            z-index: 3;
            background: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            opacity: 0.25;
            pointer-events: none;
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const layout = inputs.layout;

        function isAvailable(tabId: string) {
            return !!host.instanceInputs.tabs[tabId]?.isAvailable;
        }

        function changeLayout(update: (current: Readonly<TabLayout>) => Readonly<TabLayout>) {
            const current = host.instanceInputs.layout;
            const updated = update(current);
            if (isDebugLogEnabled()) {
                logTabDebug('changeLayout', {
                    isChanged: updated !== current,
                    selection: extractTabSelection(updated),
                });
            }
            if (updated !== current) {
                dispatch(
                    new events.layoutChanged({
                        detail: updated,
                    }),
                );
            }
        }

        function toHostRect(rect: Readonly<DOMRect>): PixelRect {
            const hostRect = host.getBoundingClientRect();
            return {
                left: rect.left - hostRect.left,
                top: rect.top - hostRect.top,
                width: rect.width,
                height: rect.height,
            };
        }

        function findStripDropTarget({
            groupId,
            stripElement,
            stripRect,
            tabId,
            clientX,
        }: Readonly<{
            groupId: string;
            stripElement: Element;
            stripRect: Readonly<DOMRect>;
            tabId: string;
            clientX: number;
        }>): DropTarget | undefined {
            const current = host.instanceInputs.layout;
            const group = current.groups[groupId];
            if (!group) {
                return undefined;
            }
            const inlineTabs = queryInlineTabElements(stripElement.querySelector(ViraTabs.tagName));
            const tabDisplays = host.instanceInputs.tabs;
            const otherTabIds: string[] = [];
            const otherTabRects: DOMRect[] = [];
            let inlineIndex = 0;
            let insertBefore = 0;
            for (const otherTabId of group.tabIds) {
                if (inlineIndex >= inlineTabs.length) {
                    break;
                }
                if (!tabDisplays[otherTabId]?.isAvailable) {
                    continue;
                }
                const element = inlineTabs[inlineIndex];
                inlineIndex++;
                if (!element || !otherTabId || otherTabId === tabId) {
                    continue;
                }
                const rect = element.getBoundingClientRect();
                otherTabIds.push(otherTabId);
                otherTabRects.push(rect);
                if (rect.left + rect.width / 2 < clientX) {
                    insertBefore++;
                }
            }
            const {originalIndex, remainingTabIndexes, remainingTabCount} = readDropOrder(
                group.tabIds,
                tabId,
            );
            const nextTabId = otherTabIds[insertBefore];
            const previousTabId = otherTabIds[insertBefore - 1];
            const index = nextTabId
                ? (remainingTabIndexes.get(nextTabId) ?? -1)
                : previousTabId
                  ? (remainingTabIndexes.get(previousTabId) ?? -1) + 1
                  : remainingTabCount;
            if (originalIndex >= 0 && originalIndex === index) {
                return undefined;
            }
            const hostRect = host.getBoundingClientRect();
            const lineX =
                otherTabRects[insertBefore]?.left ??
                otherTabRects[insertBefore - 1]?.right ??
                stripRect.left;
            return {
                apply(layoutToChange) {
                    return moveTab(layoutToChange, {
                        tabId,
                        groupId,
                        index,
                    });
                },
                preview: {
                    left: lineX - hostRect.left - dropLineWidthPx / 2,
                    top: stripRect.top - hostRect.top,
                    width: dropLineWidthPx,
                    height: stripRect.height,
                },
            };
        }

        function findBodyDropTarget({
            groupId,
            bodyElement,
            tabId,
            clientX,
            clientY,
        }: Readonly<{
            groupId: string;
            bodyElement: Element;
            tabId: string;
            clientX: number;
            clientY: number;
        }>): DropTarget | undefined {
            const group = host.instanceInputs.layout.groups[groupId];
            if (!group) {
                return undefined;
            }
            const rect = bodyElement.getBoundingClientRect();
            const edge = findDropEdge({
                rect,
                clientX,
                clientY,
            });
            if (edge) {
                /** Splitting a group's only tab off itself changes nothing. */
                return group.tabIds.length === 1 && group.tabIds[0] === tabId
                    ? undefined
                    : {
                          apply(layoutToChange) {
                              return splitTab(layoutToChange, {
                                  tabId,
                                  groupId,
                                  edge,
                              });
                          },
                          preview: splitPreviewByEdge[edge](toHostRect(rect)),
                      };
            }
            return group.tabIds.includes(tabId)
                ? undefined
                : {
                      apply(layoutToChange) {
                          return moveTab(layoutToChange, {
                              tabId,
                              groupId,
                              index: group.tabIds.length,
                          });
                      },
                      preview: toHostRect(rect),
                  };
        }

        function findDropTarget({
            tabId,
            clientX,
            clientY,
        }: Readonly<{
            tabId: string;
            clientX: number;
            clientY: number;
        }>) {
            const groupElements = host.shadowRoot.querySelectorAll('[data-group-id]');
            const groupIndex = findElementIndexAt({
                elements: groupElements,
                clientX,
                clientY,
            });
            const groupElement = groupElements[groupIndex];
            const groupId = groupElement?.getAttribute('data-group-id');
            const stripElement = groupElement?.querySelector('.strip');
            const bodyElement = groupElement?.querySelector('.body');
            if (!groupId || !stripElement || !bodyElement) {
                return undefined;
            }
            const stripRect = stripElement.getBoundingClientRect();
            return isPointInRect({
                rect: stripRect,
                clientX,
                clientY,
            })
                ? findStripDropTarget({
                      groupId,
                      stripElement,
                      stripRect,
                      tabId,
                      clientX,
                  })
                : findBodyDropTarget({
                      groupId,
                      bodyElement,
                      tabId,
                      clientX,
                      clientY,
                  });
        }

        function onStripPointerDown({
            event,
            stripTabs,
            isDraggable,
        }: Readonly<{
            event: PointerEvent;
            stripTabs: ReadonlyArray<Readonly<ViraTab>>;
            isDraggable: boolean;
        }>) {
            const stripTabsElement = event.currentTarget;
            if (!check.instanceOf(stripTabsElement, HTMLElement)) {
                return;
            }
            const canDrag = isDraggable && isPointerDragPress(event);
            const isDebugging = isDebugLogEnabled();
            if (!canDrag && !isDebugging) {
                return;
            }
            const tabIndex = findElementIndexAt({
                elements: queryInlineTabElements(stripTabsElement.querySelector(ViraTabs.tagName)),
                clientX: event.clientX,
                clientY: event.clientY,
            });
            const tabId = stripTabs[tabIndex]?.paths.path;
            if (isDebugging) {
                logTabDebug('strip pointerdown', {
                    tabIndex,
                    tabId,
                    stripTabIds: stripTabs.map(({paths}) => paths.path),
                    target: describeElement(event.composedPath()[0]),
                });
            }
            if (!tabId || !canDrag) {
                return;
            }
            const previewFrame: {
                clientX: number;
                clientY: number;
                id: number | undefined;
            } = {
                clientX: event.clientX,
                clientY: event.clientY,
                id: undefined,
            };
            trackPointerDrag({
                event,
                captureElement: host,
                onStart() {},
                onMove({clientX, clientY}) {
                    previewFrame.clientX = clientX;
                    previewFrame.clientY = clientY;
                    previewFrame.id ??= requestAnimationFrame(() => {
                        previewFrame.id = undefined;
                        const dropPreview = findDropTarget({
                            tabId,
                            clientX: previewFrame.clientX,
                            clientY: previewFrame.clientY,
                        })?.preview;
                        const previousPreview = host.instanceState.dropPreview;
                        if (
                            !Object.is(previousPreview?.left, dropPreview?.left) ||
                            !Object.is(previousPreview?.top, dropPreview?.top) ||
                            !Object.is(previousPreview?.width, dropPreview?.width) ||
                            !Object.is(previousPreview?.height, dropPreview?.height)
                        ) {
                            updateState({
                                dropPreview,
                            });
                        }
                    });
                },
                onEnd(endEvent) {
                    if (previewFrame.id != undefined) {
                        cancelAnimationFrame(previewFrame.id);
                    }
                    const dropTarget =
                        endEvent &&
                        findDropTarget({
                            tabId,
                            clientX: endEvent.clientX,
                            clientY: endEvent.clientY,
                        });
                    updateState({
                        dropPreview: undefined,
                    });
                    if (dropTarget) {
                        changeLayout(dropTarget.apply);
                    }
                },
            });
        }

        const showSplitTabButton = !inputs.isMobile && !hasRowSplit(layout.splits);

        function renderStrip({
            tabIds,
            displayedTabId,
            groupId,
        }: Readonly<{
            tabIds: ReadonlyArray<string>;
            displayedTabId: string | undefined;
            groupId: string | undefined;
        }>) {
            function buildNewTabEntries(splitEdge: SplitEdge | undefined) {
                return inputs.newTabOptions.map((option): ViraMenuItemEntry => {
                    return {
                        content: option.label,
                        onClick() {
                            if (option.openInstead) {
                                option.openInstead();
                                return;
                            }
                            dispatch(
                                new events.newTabRequested({
                                    detail: {
                                        kind: option.kind,
                                        groupId,
                                        state: option.state,
                                        splitEdge,
                                    },
                                }),
                            );
                        },
                    };
                });
            }
            const newTabMenuKey = [
                inputs.newTabOptions,
                groupId,
            ];
            let newTabMenuItems: ReturnType<typeof renderMenuItemEntries> | undefined;
            const newTabMenu = guard(newTabMenuKey, () => {
                newTabMenuItems ||= renderMenuItemEntries(buildNewTabEntries(undefined));
                return newTabMenuItems;
            });
            /**
             * `ViraTabs` gives its overflow dropdown no tab menus, so the strip's menu stands in:
             * the dropdown itself is the selected tab, and an item in its menu is that item's tab.
             */
            function findOverflowTabId(event: Readonly<MouseEvent>) {
                const path = event.composedPath();
                const link = path.find((node) => check.instanceOf(node, ViraLink));
                if (link) {
                    return link.instanceInputs.route?.route.paths?.[0];
                }
                const isOnDropdown = path.some((node) => {
                    return node instanceof HTMLElement && node.classList.contains('tab-more');
                });
                return isOnDropdown ? displayedTabId : undefined;
            }
            const stripMenuEntries =
                state.stripMenuTabId && tabIds.includes(state.stripMenuTabId)
                    ? inputs.tabs[state.stripMenuTabId]?.menuEntries
                    : undefined;
            /**
             * The strip's menu opens on presses that miss every tab. Stopped at the tabs, before
             * they reach the menu's trigger, so a tab's own menu doesn't open with it.
             */
            function onStripPress(event: MouseEvent) {
                const isOnTab =
                    findElementIndexAt({
                        elements: queryInlineTabElements(extractEventTarget(event, HTMLElement)),
                        clientX: event.clientX,
                        clientY: event.clientY,
                    }) !== -1;
                if (isOnTab) {
                    event.stopPropagation();
                    return;
                }
                updateState({
                    stripMenuTabId: findOverflowTabId(event),
                });
            }
            const viraTabs = readStripTabs({
                host,
                tabIds,
                tabDisplays: inputs.tabs,
                layoutTabs: layout.tabs,
            });
            function renderTabs() {
                return html`
                    <div
                        class="strip-tabs"
                        ${listen('pointerdown', (event) => {
                            onStripPointerDown({
                                event,
                                stripTabs: viraTabs,
                                isDraggable: !inputs.isMobile,
                            });
                        })}
                        ${listen('dragstart', (event) => {
                            /**
                             * Each tab is a link, and the browser's own link drag would cancel the pointer
                             * events the tab drag runs on.
                             */
                            event.preventDefault();
                        })}
                    >
                        <${stripContextMenu}>
                            <${ViraTabs.assign({
                                tabs: viraTabs,
                                router: staticTabRouter,
                                currentRoute: toStaticTabRoute(displayedTabId),
                                barDirection: ViraTabsBarDirection.Bottom,
                                iconLayout: ViraTabsIconLayout.Horizontal,
                                color: ViraThemeColorName.blue,
                                contextMenuPopoverOffset: sidebarContextMenuOffset,
                            })}
                                slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                                ${listen('mousedown', onStripPress)}
                                ${listen('pointerdown', (event) => {
                                    /**
                                     * Only touches: a touch's long press opens the menu from `pointerdown`, and a
                                     * mouse's tab drag needs this event to reach the strip.
                                     */
                                    if (event.pointerType === 'touch') {
                                        onStripPress(event);
                                    }
                                })}
                                ${listen(ViraTabs.events.tabSelect, (event) => {
                                    const tabId = event.detail.paths.fullPaths[0];
                                    const isDebugging = isDebugLogEnabled();
                                    if (isDebugging) {
                                        logTabDebug('tabSelect', {
                                            tabId,
                                            groupId,
                                            displayedTabId,
                                            isAvailable: tabId ? isAvailable(tabId) : undefined,
                                            activeGroupId: host.instanceInputs.layout.activeGroupId,
                                        });
                                    }
                                    if (!tabId) {
                                        return;
                                    }
                                    changeLayout((current) => selectTab(current, tabId));
                                    if (!isDebugging) {
                                        return;
                                    }
                                    setTimeout(
                                        () => {
                                            if (!isDebugLogEnabled()) {
                                                return;
                                            }
                                            const afterLayout = host.instanceInputs.layout;
                                            logTabDebug('after select', {
                                                tabId,
                                                activeGroupId: afterLayout.activeGroupId,
                                                groups: afterLayout.groups,
                                                displayed: groupId
                                                    ? findDisplayedTabId(afterLayout, {
                                                          groupId,
                                                          isAvailable,
                                                      })
                                                    : undefined,
                                            });
                                        },
                                        convertDuration(
                                            {
                                                milliseconds: 500,
                                            },
                                            {
                                                milliseconds: true,
                                            },
                                        ).milliseconds,
                                    );
                                })}
                            ></${ViraTabs}>
                            ${stripMenuEntries
                                ? guard([stripMenuEntries], () => {
                                      return renderMenuItemEntries(stripMenuEntries);
                                  })
                                : newTabMenu}
                        </${ViraMenuTrigger}>
                    </div>
                `;
            }
            return html`
                <div class="strip">
                    ${guard(
                        [
                            viraTabs,
                            displayedTabId,
                            stripMenuEntries,
                            ...newTabMenuKey,
                        ],
                        renderTabs,
                    )}
                    <div class="strip-actions">
                        <${ViraMenuTrigger}>${newTabButton} ${newTabMenu}</${ViraMenuTrigger}>
                        ${showSplitTabButton
                            ? html`
                                  <${ViraMenuTrigger}>
                                      ${splitTabButton}
                                      ${guard(newTabMenuKey, () => {
                                          return renderMenuItemEntries(
                                              buildNewTabEntries(SplitEdge.Right),
                                          );
                                      })}
                                  </${ViraMenuTrigger}>
                              `
                            : nothing}
                    </div>
                </div>
            `;
        }

        function renderBody(displayedTabId: string | undefined) {
            return guard([displayedTabId], () => {
                return html`
                    <div class="body">
                        ${displayedTabId
                            ? html`
                                  <slot name=${`tab-${displayedTabId}`}></slot>
                              `
                            : html`
                                  <div class="empty-message">No tabs open. Open one with +.</div>
                              `}
                    </div>
                `;
            });
        }

        const focusedGroupId =
            state.focusedGroupId && layout.groups[state.focusedGroupId]
                ? state.focusedGroupId
                : layout.activeGroupId;

        function renderGroup(groupId: string, flexGrow: number) {
            const group = layout.groups[groupId];
            if (!group) {
                return nothing;
            }
            /** A focus event listener can change tab availability before this strip renders. */
            const displayedTabId =
                groupId === focusedGroupId && !didFocusChange
                    ? focusedTabId
                    : findDisplayedTabId(layout, {
                          groupId,
                          isAvailable,
                      });
            return html`
                <div
                    class="node group"
                    data-group-id=${groupId}
                    style=${css`
                        flex-grow: ${flexGrow};
                    `}
                    ${listen('focusin', () => {
                        if (host.instanceState.focusedGroupId !== groupId) {
                            updateState({
                                focusedGroupId: groupId,
                            });
                        }
                    })}
                >
                    ${renderStrip({
                        tabIds: group.tabIds,
                        displayedTabId,
                        groupId,
                    })}
                    ${renderBody(displayedTabId)}
                </div>
            `;
        }

        function renderDivider(
            splitId: string,
            dividerIndex: number,
            split: Readonly<TabLayout['splits'][string]>,
        ) {
            return guard(
                [
                    splitId,
                    dividerIndex,
                    split,
                ],
                () => {
                    const isColumn = split.direction === SplitDirection.Column;
                    return html`
                        <${VirResizeDivider.assign({
                            isHorizontal: isColumn,
                        })}
                            ${listen(VirResizeDivider.events.dragStarted, (event) => {
                                const rect = extractEventTarget(
                                    event,
                                    HTMLElement,
                                ).parentElement?.getBoundingClientRect();
                                updateState({
                                    resizing: {
                                        splitId,
                                        index: dividerIndex,
                                        startSizes: split.sizes,
                                        containerPx: (isColumn ? rect?.height : rect?.width) || 0,
                                        sizes: split.sizes,
                                    },
                                });
                            })}
                            ${listen(VirResizeDivider.events.dragged, (event) => {
                                const resizing = host.instanceState.resizing;
                                if (resizing?.splitId !== splitId || resizing.containerPx <= 0) {
                                    return;
                                }
                                const before = resizing.startSizes[resizing.index] ?? 0;
                                const pairTotal =
                                    before + (resizing.startSizes[resizing.index + 1] ?? 0);
                                const minShare = Math.min(minSplitShare, pairTotal / 2);
                                const resized = clamp(
                                    before +
                                        (isColumn ? event.detail.deltaY : event.detail.deltaX) /
                                            resizing.containerPx,
                                    {
                                        min: minShare,
                                        max: pairTotal - minShare,
                                    },
                                );
                                const nextSize = pairTotal - resized;
                                if (
                                    Object.is(resized, resizing.sizes[resizing.index]) &&
                                    Object.is(nextSize, resizing.sizes[resizing.index + 1])
                                ) {
                                    return;
                                }
                                updateState({
                                    resizing: {
                                        ...resizing,
                                        sizes: resizing.startSizes.toSpliced(
                                            resizing.index,
                                            2,
                                            resized,
                                            nextSize,
                                        ),
                                    },
                                });
                            })}
                            ${listen(VirResizeDivider.events.dragEnded, () => {
                                const resizing = host.instanceState.resizing;
                                updateState({
                                    resizing: undefined,
                                });
                                if (resizing) {
                                    changeLayout((current) => {
                                        return resizeSplit(current, {
                                            splitId,
                                            sizes: resizing.sizes,
                                        });
                                    });
                                }
                            })}
                            ${listen(VirResizeDivider.events.resetRequested, () => {
                                changeLayout((current) => {
                                    return resizeSplit(current, {
                                        splitId,
                                        sizes: split.childIds.map(() => 1),
                                    });
                                });
                            })}
                        ></${VirResizeDivider}>
                    `;
                },
            );
        }

        /** Recursive, so its return type can't be inferred. */
        function renderNode(nodeId: string, flexGrow: number): HtmlInterpolation {
            const split = layout.splits[nodeId];
            if (!split) {
                return renderGroup(nodeId, flexGrow);
            }
            const cachedDividers = state.dividerBindings.get(split);
            const dividers =
                cachedDividers?.splitId === nodeId
                    ? cachedDividers.bindings
                    : split.childIds.map((unusedChildId, index) => {
                          return index ? renderDivider(nodeId, index - 1, split) : nothing;
                      });
            if (dividers !== cachedDividers?.bindings) {
                state.dividerBindings.set(split, {
                    splitId: nodeId,
                    bindings: dividers,
                });
            }
            const sizes = state.resizing?.splitId === nodeId ? state.resizing.sizes : split.sizes;
            const isColumn = split.direction === SplitDirection.Column;
            return html`
                <div
                    class="node split"
                    ?data-column=${isColumn}
                    style=${css`
                        flex-grow: ${flexGrow};
                    `}
                >
                    ${split.childIds.map((childId, index) => {
                        return html`
                            ${dividers[index]} ${renderNode(childId, sizes[index] ?? 1)}
                        `;
                    })}
                </div>
            `;
        }

        const dropPreview = state.dropPreview;
        const mobileDisplayedTabId = inputs.isMobile
            ? findMobileDisplayedTabId(layout, isAvailable)
            : undefined;
        const focusedTabId = inputs.isMobile
            ? mobileDisplayedTabId
            : findDisplayedTabId(layout, {
                  groupId: focusedGroupId,
                  isAvailable,
              });
        const didFocusChange = focusedTabId !== state.focusedTabId;
        if (didFocusChange) {
            updateState({
                focusedTabId,
            });
            dispatch(
                new events.focusedTabChanged({
                    detail: focusedTabId,
                }),
            );
        }

        return html`
            ${inputs.isMobile
                ? html`
                      <div
                          class="node group root mobile"
                          style=${css`
                              flex-grow: 1;
                          `}
                      >
                          ${renderStrip({
                              tabIds: listTabIds(layout),
                              displayedTabId: mobileDisplayedTabId,
                              groupId: undefined,
                          })}
                          ${renderBody(mobileDisplayedTabId)}
                      </div>
                  `
                : html`
                      <div class="node root">${renderNode(layout.rootId, 1)}</div>
                  `}
            ${dropPreview
                ? html`
                      <div
                          class="drop-preview"
                          style=${css`
                              left: ${dropPreview.left}px;
                              top: ${dropPreview.top}px;
                              width: ${dropPreview.width}px;
                              height: ${dropPreview.height}px;
                          `}
                      ></div>
                  `
                : nothing}
        `;
    },
});
