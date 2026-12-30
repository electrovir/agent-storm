import {
    PaneKind,
    SplitDirection,
    SplitEdge,
    type FolderSessions,
    type PaneTab,
    type SharedTabLayout,
    type TabSelection,
    type TabState,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    clamp,
    filterMap,
    getEnumValues,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
    mapObjectValues,
    omitObjectKeys,
    randomString,
    setOwnValue,
    typedObjectFromEntries,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {
    DefaultTabPosition,
    type AnyPaneDefinition,
    type PaneGroupExtensionInputs,
} from './plugin-api.js';

export const sessionPaneKinds = Object.freeze(getEnumValues(PaneKind));

/** A folder's shared layout joined with this window's {@link TabSelection}. */
export type TabLayout = Omit<SharedTabLayout, 'groups'> & {
    groups: Record<
        string,
        SharedTabLayout['groups'][string] & {
            /** Empty only while the group has no tabs, which only the root group ever does. */
            activeTabId: string;
        }
    >;
    activeGroupId: string;
};

const splitEdgePlacements: Readonly<
    Record<
        SplitEdge,
        Readonly<{
            direction: SplitDirection;
            isAfter: boolean;
        }>
    >
> = {
    [SplitEdge.Left]: {
        direction: SplitDirection.Row,
        isAfter: false,
    },
    [SplitEdge.Right]: {
        direction: SplitDirection.Row,
        isAfter: true,
    },
    [SplitEdge.Top]: {
        direction: SplitDirection.Column,
        isAfter: false,
    },
    [SplitEdge.Bottom]: {
        direction: SplitDirection.Column,
        isAfter: true,
    },
};

/**
 * The session kind of a tab kind whose tabs are terminal sessions. Those panes' ids are the
 * `PaneKind` values.
 */
export function findSessionPaneKind(tabKind: string) {
    return check.isIn(tabKind, sessionPaneKinds) ? tabKind : undefined;
}

export function toSessionTabId({
    kind,
    sessionId,
}: Readonly<{
    kind: PaneKind;
    sessionId: string;
}>) {
    return `${kind}:${sessionId}`;
}

/** An id for a new tab that isn't a terminal session, unique among any number of its kind. */
export function createTabId(kind: string) {
    return `${kind}:${randomString(8)}`;
}

/** Undefined for a tab that isn't a terminal session. */
export function extractSessionId(tab: Readonly<PaneTab>) {
    return findSessionPaneKind(tab.kind) ? tab.id.slice(tab.kind.length + 1) : undefined;
}

function collectLayoutGroups(layout: Readonly<SharedTabLayout>, rootId: string) {
    if (!Object.hasOwn(layout.splits, rootId)) {
        return Object.hasOwn(layout.groups, rootId)
            ? {
                  groupIds: [
                      rootId,
                  ],
                  splitCount: 0,
              }
            : undefined;
    }
    const visited = new Set<string>();
    const groupIds: string[] = [];
    const pending: (string | undefined)[] = [
        rootId,
    ];
    while (pending.length) {
        const nodeId = assertWrap.isDefined(pending.pop());
        if (visited.has(nodeId)) {
            return undefined;
        }
        visited.add(nodeId);
        /**
         * Node ids come from stored layouts, so a plain lookup could resolve inherited keys like
         * `constructor`.
         */
        const split = Object.hasOwn(layout.splits, nodeId) ? layout.splits[nodeId] : undefined;
        const isGroup = Object.hasOwn(layout.groups, nodeId);
        if (split) {
            if (
                isGroup ||
                split.childIds.length < 2 ||
                split.sizes.length !== split.childIds.length
            ) {
                return undefined;
            }
            /** Counts down instead of `toReversed()`, which would copy every split's children. */
            for (let childIndex = split.childIds.length - 1; childIndex >= 0; childIndex--) {
                pending.push(split.childIds[childIndex]);
            }
        } else if (isGroup) {
            groupIds.push(nodeId);
        } else {
            return undefined;
        }
    }
    return {
        groupIds,
        splitCount: visited.size - groupIds.length,
    };
}

/** Every group in the layout, in reading order. Empty when the tree cannot be traversed. */
export function listGroupIds(layout: Readonly<SharedTabLayout>) {
    return collectLayoutGroups(layout, layout.rootId)?.groupIds || [];
}

const groupOrderByLayout = new WeakMap<Readonly<SharedTabLayout>, ReadonlyArray<string>>();
const tabOrderByGroupOrder = new WeakMap<ReadonlyArray<string>, ReadonlyArray<string>>();

function readGroupOrder(layout: Readonly<SharedTabLayout>) {
    const cached = groupOrderByLayout.get(layout);
    if (cached) {
        return cached;
    }
    const groupOrder = listGroupIds(layout);
    groupOrderByLayout.set(layout, groupOrder);
    return groupOrder;
}

/** Every tab in the layout, group by group. This is the order mobile's single tab strip shows. */
export function listTabIds(layout: Readonly<SharedTabLayout>) {
    const groupOrder = readGroupOrder(layout);
    if (check.isLengthExactly(groupOrder, 1)) {
        return layout.groups[groupOrder[0]]?.tabIds || [];
    }
    const cached = tabOrderByGroupOrder.get(groupOrder);
    if (cached) {
        return cached;
    }
    const tabOrder = groupOrder.flatMap((groupId) => layout.groups[groupId]?.tabIds || []);
    tabOrderByGroupOrder.set(groupOrder, tabOrder);
    return tabOrder;
}

const groupIdsByTable = new WeakMap<Readonly<TabLayout['groups']>, ReadonlyArray<string>>();

export function findTabGroupId(layout: Readonly<TabLayout>, tabId: string) {
    const groupIds = getOrSetFromMap(groupIdsByTable, layout.groups, () => {
        return getObjectTypedKeys(layout.groups);
    });
    return groupIds.find((groupId) => layout.groups[groupId]?.tabIds.includes(tabId));
}

/** The tab showing in the active group. */
export function findActiveTabId(layout: Readonly<TabLayout>) {
    return layout.groups[layout.activeGroupId]?.activeTabId || undefined;
}

function findParentSplitId(layout: Readonly<TabLayout>, nodeId: string) {
    return getObjectTypedKeys(layout.splits).find((splitId) => {
        return layout.splits[splitId]?.childIds.includes(nodeId);
    });
}

/** Puts `replacementId` where `nodeId` sits in the tree. */
function replaceNode(
    layout: Readonly<TabLayout>,
    {
        nodeId,
        replacementId,
    }: Readonly<{
        nodeId: string;
        replacementId: string;
    }>,
): TabLayout {
    const parentId = findParentSplitId(layout, nodeId);
    const parent = parentId && layout.splits[parentId];
    if (!parentId || !parent) {
        return {
            ...layout,
            rootId: replacementId,
        };
    }
    return {
        ...layout,
        splits: {
            ...layout.splits,
            [parentId]: {
                ...parent,
                childIds: parent.childIds.map((childId) => {
                    return childId === nodeId ? replacementId : childId;
                }),
            },
        },
    };
}

/**
 * Takes an emptied group out of the tree. Its share of the split goes to the sibling before it (or
 * after it, when it was first), and a split left with one child is replaced by that child.
 */
function removeGroup(layout: Readonly<TabLayout>, groupId: string): TabLayout {
    const parentId = findParentSplitId(layout, groupId);
    const parent = parentId && layout.splits[parentId];
    if (!parentId || !parent) {
        return layout;
    }
    const index = parent.childIds.indexOf(groupId);
    const neighborIndex = index > 0 ? index - 1 : 1;
    const neighborId = parent.childIds[neighborIndex] || '';
    const removedSize = parent.sizes[index] ?? 0;
    const childIds = parent.childIds.toSpliced(index, 1);
    const withoutGroup: TabLayout = {
        ...layout,
        groups: omitObjectKeys(layout.groups, [
            groupId,
        ]),
        splits: {
            ...layout.splits,
            [parentId]: {
                ...parent,
                childIds,
                sizes: parent.sizes
                    .map((size, sizeIndex) => {
                        return sizeIndex === neighborIndex ? size + removedSize : size;
                    })
                    .toSpliced(index, 1),
            },
        },
    };
    const collapsed: TabLayout =
        childIds.length === 1
            ? replaceNode(
                  {
                      ...withoutGroup,
                      splits: omitObjectKeys(withoutGroup.splits, [
                          parentId,
                      ]),
                  },
                  {
                      nodeId: parentId,
                      replacementId: neighborId,
                  },
              )
            : withoutGroup;
    return {
        ...collapsed,
        activeGroupId:
            layout.activeGroupId === groupId
                ? collectLayoutGroups(collapsed, neighborId)?.groupIds[0] || collapsed.rootId
                : layout.activeGroupId,
    };
}

/**
 * Takes a tab out of its group without forgetting the tab. The group shows the tab that slid into
 * its place, or the one before it, and closes if it's left empty, unless it's the last group.
 */
function detachTab(
    layout: Readonly<TabLayout>,
    {
        tabId,
        groupId = findTabGroupId(layout, tabId),
    }: Readonly<{tabId: string; groupId?: string | undefined}>,
): TabLayout {
    const group = groupId && layout.groups[groupId];
    if (!groupId || !group) {
        return layout;
    }
    const index = group.tabIds.indexOf(tabId);
    const tabIds = group.tabIds.toSpliced(index, 1);
    const detached: TabLayout = {
        ...layout,
        groups: {
            ...layout.groups,
            [groupId]: {
                tabIds,
                activeTabId:
                    group.activeTabId === tabId
                        ? tabIds[Math.min(index, tabIds.length - 1)] || ''
                        : group.activeTabId,
            },
        },
    };
    return tabIds.length || groupId === layout.rootId ? detached : removeGroup(detached, groupId);
}

/** Puts `newId` beside `targetId`, in the target's split when it runs the same way. */
function insertBeside(
    layout: Readonly<TabLayout>,
    {
        targetId,
        newId,
        direction,
        isAfter,
    }: Readonly<{
        targetId: string;
        newId: string;
        direction: SplitDirection;
        isAfter: boolean;
    }>,
): TabLayout {
    const parentId = findParentSplitId(layout, targetId);
    const parent = parentId && layout.splits[parentId];
    if (parentId && parent && parent.direction === direction) {
        const index = parent.childIds.indexOf(targetId);
        const halfSize = (parent.sizes[index] ?? 0) / 2;
        const insertAt = isAfter ? index + 1 : index;
        return {
            ...layout,
            splits: {
                ...layout.splits,
                [parentId]: {
                    direction,
                    childIds: parent.childIds.toSpliced(insertAt, 0, newId),
                    sizes: parent.sizes.with(index, halfSize).toSpliced(insertAt, 0, halfSize),
                },
            },
        };
    }
    const splitId = `n${layout.nextNodeId}`;
    const replaced = replaceNode(layout, {
        nodeId: targetId,
        replacementId: splitId,
    });
    return {
        ...replaced,
        splits: {
            ...replaced.splits,
            [splitId]: {
                direction,
                childIds: isAfter
                    ? [
                          targetId,
                          newId,
                      ]
                    : [
                          newId,
                          targetId,
                      ],
                sizes: [
                    0.5,
                    0.5,
                ],
            },
        },
        nextNodeId: layout.nextNodeId + 1,
    };
}

/**
 * A layout with each non-empty list of tabs in its own group, side by side, the first tab of each
 * group showing and the first group active.
 */
export function createTabLayout(groupTabs: ReadonlyArray<ReadonlyArray<PaneTab>>): TabLayout {
    const groupIds: string[] = [];
    const tabEntries: [
        PaneTab['id'],
        PaneTab,
    ][] = [];
    function collectGroup(tabs: ReadonlyArray<PaneTab>) {
        const groupId = `n${groupIds.length}`;
        groupIds.push(groupId);
        const tabIds = tabs.map((tab) => {
            tabEntries.push([
                tab.id,
                {
                    ...tab,
                },
            ]);
            return tab.id;
        });
        return [
            groupId,
            {
                tabIds,
                activeTabId: tabIds[0] || '',
            },
        ] satisfies [
            string,
            TabLayout['groups'][string],
        ];
    }
    const groupEntries = filterMap(
        groupTabs,
        (tabs) => (tabs.length ? collectGroup(tabs) : undefined),
        check.isDefined,
    );
    const groupsById = typedObjectFromEntries(
        groupEntries.length ? groupEntries : [collectGroup([])],
    );
    const splitId = `n${groupIds.length}`;
    const isSplit = groupIds.length > 1;
    return {
        tabs: typedObjectFromEntries(tabEntries),
        groups: groupsById,
        splits: isSplit
            ? {
                  [splitId]: {
                      direction: SplitDirection.Row,
                      childIds: groupIds,
                      sizes: groupIds.map(() => 1 / groupIds.length),
                  },
              }
            : {},
        rootId: isSplit ? splitId : 'n0',
        activeGroupId: 'n0',
        nextNodeId: groupIds.length + 1,
    };
}

function listSessionTabs(sessions: Readonly<FolderSessions>, kind: PaneKind) {
    return sessions[kind].map((session): PaneTab => {
        return {
            id: toSessionTabId({
                kind,
                sessionId: session.id,
            }),
            kind,
        };
    });
}

/**
 * A folder's first layout: each session kind's tabs in a group of their own, with each pane's tab
 * placed where its `defaultPlacement` says.
 */
export function createDefaultTabLayout({
    sessions,
    panes,
    extensionInputs,
}: Readonly<{
    sessions: Readonly<FolderSessions>;
    panes: ReadonlyArray<
        Readonly<SelectFrom<AnyPaneDefinition, {id: true; defaultPlacement: true}>>
    >;
    extensionInputs: PaneGroupExtensionInputs;
}>) {
    const placedTabsByGroup = new Map<PaneKind, Map<DefaultTabPosition, PaneTab[]>>();
    panes.forEach((pane) => {
        const placement = pane.defaultPlacement?.({
            extensionInputs,
        });
        if (!placement) {
            return;
        }
        const tabsByPosition = getOrSetFromMap(placedTabsByGroup, placement.group, () => new Map());
        getOrSetFromMap(tabsByPosition, placement.position, () => []).push({
            id: pane.id,
            kind: pane.id,
        });
    });

    return createTabLayout(
        sessionPaneKinds.map((group) => {
            const tabsByPosition = placedTabsByGroup.get(group);
            return [
                ...(tabsByPosition?.get(DefaultTabPosition.Start) || []),
                ...listSessionTabs(sessions, group),
                ...(tabsByPosition?.get(DefaultTabPosition.End) || []),
            ];
        }),
    );
}

/** Shows `tabId` in its group and makes that group active. */
export function selectTab(layout: Readonly<TabLayout>, tabId: string): TabLayout {
    const groupId = findTabGroupId(layout, tabId);
    const group = groupId && layout.groups[groupId];
    if (!groupId || !group || (groupId === layout.activeGroupId && group.activeTabId === tabId)) {
        return layout;
    }
    return {
        ...layout,
        activeGroupId: groupId,
        groups: {
            ...layout.groups,
            [groupId]: {
                ...group,
                activeTabId: tabId,
            },
        },
    };
}

/**
 * Adds `tab` to `groupId` (the active group by default) at `index` (the end by default) and shows
 * it. A tab already in the layout is shown where it is instead. With `splitEdge`, the tab goes in a
 * new group split off that side of `groupId` instead, like {@link splitTab}, and `groupId` keeps
 * showing what it showed.
 */
export function addTab(
    layout: Readonly<TabLayout>,
    {
        tab,
        groupId,
        index,
        splitEdge,
    }: Readonly<
        {
            tab: Readonly<PaneTab>;
        } & PartialWithUndefined<{
            groupId: string;
            index: number;
            splitEdge: SplitEdge;
        }>
    >,
): TabLayout {
    if (layout.tabs[tab.id]) {
        return splitEdge
            ? splitTab(layout, {
                  tabId: tab.id,
                  groupId,
                  edge: splitEdge,
              })
            : selectTab(layout, tab.id);
    }
    const targetGroupId =
        [
            groupId,
            layout.activeGroupId,
        ].find((id) => id != undefined && !!layout.groups[id]) ||
        listGroupIds(layout).find((id) => !!layout.groups[id]);
    const group = targetGroupId && layout.groups[targetGroupId];
    if (!targetGroupId || !group) {
        return layout;
    }
    const withTab: TabLayout = {
        ...layout,
        tabs: {
            ...layout.tabs,
            [tab.id]: {
                ...tab,
            },
        },
    };
    return splitEdge
        ? insertGroupBeside(withTab, {
              tabId: tab.id,
              targetId: targetGroupId,
              edge: splitEdge,
          })
        : {
              ...withTab,
              groups: {
                  ...layout.groups,
                  [targetGroupId]: {
                      tabIds: group.tabIds.toSpliced(index ?? group.tabIds.length, 0, tab.id),
                      activeTabId: tab.id,
                  },
              },
              activeGroupId: targetGroupId,
          };
}

/** An empty `name` removes the tab's name. Does nothing for a tab that isn't in the layout. */
export function renameTab(
    layout: Readonly<TabLayout>,
    {
        tabId,
        name,
    }: Readonly<{
        tabId: string;
        name: string;
    }>,
): TabLayout {
    const tab = layout.tabs[tabId];
    if (!tab) {
        return layout;
    }
    return {
        ...layout,
        tabs: {
            ...layout.tabs,
            [tabId]: {
                ...tab,
                name: name || undefined,
            },
        },
    };
}

/** Merges `state` into a tab's own state. Does nothing for a tab that isn't in the layout. */
export function updateTabState(
    layout: Readonly<TabLayout>,
    {
        tabId,
        state,
    }: Readonly<{
        tabId: string;
        state: Readonly<TabState>;
    }>,
): TabLayout {
    const tab = layout.tabs[tabId];
    if (!tab) {
        return layout;
    }
    const previousState = tab.state;
    if (
        previousState &&
        getObjectTypedKeys(state).every(
            (key) => Object.hasOwn(previousState, key) && Object.is(previousState[key], state[key]),
        )
    ) {
        return layout;
    }
    return {
        ...layout,
        tabs: {
            ...layout.tabs,
            [tabId]: {
                ...tab,
                state: {
                    ...previousState,
                    ...state,
                },
            },
        },
    };
}

/** Removes a tab. A group it leaves empty closes, and its space goes to its neighbors. */
export function closeTab(layout: Readonly<TabLayout>, tabId: string): TabLayout {
    if (!layout.tabs[tabId]) {
        return layout;
    }
    return {
        ...detachTab(layout, {
            tabId,
        }),
        tabs: omitObjectKeys(layout.tabs, [
            tabId,
        ]),
    };
}

/**
 * Moves a tab to `index` in `groupId`'s strip and shows it there: a reorder within its own group,
 * or a move to another group. `index` counts the target's tabs without the moved one.
 */
export function moveTab(
    layout: Readonly<TabLayout>,
    {
        tabId,
        groupId,
        index,
    }: Readonly<{
        tabId: string;
        groupId: string;
        index: number;
    }>,
): TabLayout {
    const sourceGroupId = findTabGroupId(layout, tabId);
    if (!sourceGroupId || !layout.groups[groupId]) {
        return layout;
    }
    /** Detaching first can't remove the target: it only ever removes the source group. */
    const isSameGroup = sourceGroupId === groupId;
    const detached = isSameGroup
        ? layout
        : detachTab(layout, {
              tabId,
              groupId: sourceGroupId,
          });
    const target = detached.groups[groupId];
    if (!target) {
        return layout;
    }
    const tabIds = isSameGroup ? target.tabIds.filter((id) => id !== tabId) : target.tabIds;
    return {
        ...detached,
        activeGroupId: groupId,
        groups: {
            ...detached.groups,
            [groupId]: {
                tabIds: tabIds.toSpliced(
                    clamp(index, {
                        min: 0,
                        max: tabIds.length,
                    }),
                    0,
                    tabId,
                ),
                activeTabId: tabId,
            },
        },
    };
}

/**
 * Splits `groupId` (the tab's own group by default) on `edge` and moves the tab into the new half,
 * which becomes active.
 */
export function splitTab(
    layout: Readonly<TabLayout>,
    {
        tabId,
        groupId,
        edge,
    }: Readonly<
        {
            tabId: string;
            edge: SplitEdge;
        } & PartialWithUndefined<{
            groupId: string;
        }>
    >,
): TabLayout {
    const sourceGroupId = findTabGroupId(layout, tabId);
    const targetId = groupId || sourceGroupId;
    const target = targetId && layout.groups[targetId];
    /** Splitting a group off from itself with its only tab would leave the original empty. */
    if (!sourceGroupId || !target || (sourceGroupId === targetId && target.tabIds.length === 1)) {
        return layout;
    }
    return insertGroupBeside(
        detachTab(layout, {
            tabId,
            groupId: sourceGroupId,
        }),
        {
            tabId,
            targetId,
            edge,
        },
    );
}

/**
 * Puts a tab that's in `layout.tabs` but in no group into a new active group on `edge` of
 * `targetId`.
 */
function insertGroupBeside(
    layout: Readonly<TabLayout>,
    {
        tabId,
        targetId,
        edge,
    }: Readonly<{
        tabId: string;
        targetId: string;
        edge: SplitEdge;
    }>,
): TabLayout {
    const newGroupId = `n${layout.nextNodeId}`;
    return insertBeside(
        {
            ...layout,
            groups: {
                ...layout.groups,
                [newGroupId]: {
                    tabIds: [
                        tabId,
                    ],
                    activeTabId: tabId,
                },
            },
            activeGroupId: newGroupId,
            nextNodeId: layout.nextNodeId + 1,
        },
        {
            targetId,
            newId: newGroupId,
            ...splitEdgePlacements[edge],
        },
    );
}

/** Sets a split's child shares. Ignored when the count doesn't match the split's children. */
export function resizeSplit(
    layout: Readonly<TabLayout>,
    {
        splitId,
        sizes,
    }: Readonly<{
        splitId: string;
        sizes: ReadonlyArray<number>;
    }>,
): TabLayout {
    const split = layout.splits[splitId];
    const total = sizes.reduce((sum, size) => sum + size, 0);
    if (!split || sizes.length !== split.childIds.length || total <= 0) {
        return layout;
    }
    const normalizedSizes = sizes.map((size) => size / total);
    if (check.deepEquals(split.sizes, normalizedSizes)) {
        return layout;
    }
    return {
        ...layout,
        splits: {
            ...layout.splits,
            [splitId]: {
                ...split,
                sizes: normalizedSizes,
            },
        },
    };
}

function findKindGroupId(
    layout: Readonly<TabLayout>,
    kind: string,
    groupIds: ReadonlyArray<string> = listGroupIds(layout),
) {
    return groupIds.find((groupId) => {
        return layout.groups[groupId]?.tabIds.some((tabId) => layout.tabs[tabId]?.kind === kind);
    });
}

const sessionTabsByKindByTable = new WeakMap<
    Readonly<TabLayout['tabs']>,
    ReadonlyMap<PaneKind, ReadonlyArray<Readonly<PaneTab>>>
>();

/**
 * Makes one session kind's tabs match the folder's sessions: tabs whose session is gone close, and
 * missing ones join the group already holding that kind's tabs, else the rightmost group when the
 * layout is already split, else a new group split off to the right, or with
 * `isNewKindInActiveGroup` the active group itself. A session never adds a third column. Neither
 * the active group nor any group's shown tab changes, except that a new session shows in place of a
 * closed one. Returns `layout` itself when nothing changed.
 */
export function syncSessionTabs(
    layout: Readonly<TabLayout>,
    {
        kind,
        sessionIds,
        isNewKindInActiveGroup,
    }: Readonly<
        {
            kind: PaneKind;
            sessionIds: ReadonlyArray<string>;
        } & PartialWithUndefined<{
            isNewKindInActiveGroup: boolean;
        }>
    >,
): Readonly<TabLayout> {
    const incomingIds = sessionIds.length
        ? sessionIds.map((sessionId) => {
              return toSessionTabId({
                  kind,
                  sessionId,
              });
          })
        : undefined;
    const savedTabs = getOrSetFromMap(sessionTabsByKindByTable, layout.tabs, () => {
        const sessionTabs = new Map<PaneKind, Readonly<PaneTab>[]>();
        /** Pushes straight into each kind's list, without a filtered array per kind. */
        for (const tab of getObjectTypedValues(layout.tabs)) {
            const sessionKind = findSessionPaneKind(tab.kind);
            if (sessionKind != undefined) {
                getOrSetFromMap(sessionTabs, sessionKind, () => []).push(tab);
            }
        }
        return sessionTabs;
    }).get(kind);
    const incomingIdSet = savedTabs && incomingIds ? new Set(incomingIds) : undefined;
    const closedTabIds = savedTabs?.reduce<Set<string> | undefined>((ids, tab) => {
        return !incomingIdSet?.has(tab.id) && layout.tabs[tab.id]
            ? (ids || new Set<string>()).add(tab.id)
            : ids;
    }, undefined);
    const pruned = closedTabIds
        ? {
              ...[...closedTabIds].reduce((current, tabId) => {
                  return detachTab(current, {
                      tabId,
                  });
              }, layout),
              tabs: typedObjectFromEntries(
                  filterMap(
                      getObjectTypedKeys(layout.tabs),
                      (tabId) => {
                          const tab = closedTabIds.has(tabId) ? undefined : layout.tabs[tabId];
                          return tab
                              ? ([
                                    tabId,
                                    tab,
                                ] as const)
                              : undefined;
                      },
                      check.isDefined,
                  ),
              ),
          }
        : layout;
    if (!incomingIds) {
        return pruned;
    }
    return incomingIds.reduce((current: Readonly<TabLayout>, tabId) => {
        if (current.tabs[tabId]) {
            return current;
        }
        const tab = {
            id: tabId,
            kind,
        };
        const groupIds = listGroupIds(current);
        /** A replacement can reuse the kind's group after its last session closes. */
        const groupId =
            findKindGroupId(current, kind, groupIds) ||
            (current === layout ? undefined : findKindGroupId(layout, kind));
        const placed =
            groupId && current.groups[groupId]
                ? addTab(current, {
                      tab,
                      groupId,
                  })
                : isNewKindInActiveGroup
                  ? addTab(current, {
                        tab,
                    })
                  : groupIds.length > 1
                    ? addTab(current, {
                          tab,
                          groupId: groupIds.at(-1),
                      })
                    : addTab(current, {
                          tab,
                          splitEdge: SplitEdge.Right,
                      });
        return {
            ...placed,
            /** `addTab` shows the new tab, not the one its group showed before. */
            groups: mapObjectValues(placed.groups, (groupId, group) => {
                const shownTabId = layout.groups[groupId]?.activeTabId;
                return shownTabId &&
                    shownTabId !== group.activeTabId &&
                    group.tabIds.includes(shownTabId)
                    ? {
                          ...group,
                          activeTabId: shownTabId,
                      }
                    : group;
            }),
            activeGroupId: current.activeGroupId,
        };
    }, pruned);
}

/** Whether any of `tabIds` is a tab of `kind`. */
export function hasTabOfKind(
    layout: Readonly<TabLayout>,
    {
        tabIds,
        kind,
    }: Readonly<{
        tabIds: ReadonlyArray<string>;
        kind: string;
    }>,
) {
    return tabIds.some((tabId) => layout.tabs[tabId]?.kind === kind);
}

/**
 * The tab of `kind` the user is looking at: the active group's, else any group's showing one, else
 * the first of that kind.
 */
export function findShownTabIdOfKind(layout: Readonly<TabLayout>, kind: string) {
    function matchesKind(tabId: string | undefined) {
        return !!tabId && layout.tabs[tabId]?.kind === kind;
    }

    const activeTabId = findActiveTabId(layout);
    if (matchesKind(activeTabId)) {
        return activeTabId;
    }
    const groupIds = readGroupOrder(layout);
    /** Stops at the first group that matches, where `.map().find()` read every group's tab. */
    for (const groupId of groupIds) {
        const selectedTabId = layout.groups[groupId]?.activeTabId;
        if (matchesKind(selectedTabId)) {
            return selectedTabId;
        }
    }
    return findTabIdInGroups(layout, groupIds, matchesKind);
}

/** The session of `kind` the user is looking at. See {@link findShownTabIdOfKind}. */
export function findShownSessionId(layout: Readonly<TabLayout>, kind: PaneKind) {
    const tab = layout.tabs[findShownTabIdOfKind(layout, kind) || ''];
    return tab && extractSessionId(tab);
}

/**
 * Shows the tab of `kind` the user is looking at (see {@link findShownTabIdOfKind}). With none, a
 * new tab joins the active group, unless the kind is a terminal session, which only a new session
 * can open.
 */
export function showTabKind(layout: Readonly<TabLayout>, kind: string): TabLayout {
    const tabId = findShownTabIdOfKind(layout, kind);
    if (tabId) {
        return selectTab(layout, tabId);
    }
    return findSessionPaneKind(kind)
        ? layout
        : addTab(layout, {
              tab: {
                  id: createTabId(kind),
                  kind,
              },
          });
}

/** The tab a group shows: its active tab, else its first available one. */
export function findDisplayedTabId(
    layout: Readonly<TabLayout>,
    {
        groupId,
        isAvailable,
    }: Readonly<{
        groupId: string;
        isAvailable: (tabId: string) => boolean;
    }>,
) {
    const group = layout.groups[groupId];
    return group && group.activeTabId && isAvailable(group.activeTabId)
        ? group.activeTabId
        : group?.tabIds.find((tabId) => isAvailable(tabId));
}

function findTabIdInGroups(
    layout: Readonly<SharedTabLayout>,
    groupIds: ReadonlyArray<string>,
    isMatch: (tabId: string) => boolean,
) {
    /** Stops at the first group with a match instead of reducing over every group. */
    for (const groupId of groupIds) {
        const matchingTabId = layout.groups[groupId]?.tabIds.find((tabId) => {
            return check.isDefined(tabId) && isMatch(tabId);
        });
        if (matchingTabId != undefined) {
            return matchingTabId;
        }
    }
    return undefined;
}

/** The tab mobile's single strip shows: the active tab, else the first available one. */
export function findMobileDisplayedTabId(
    layout: Readonly<TabLayout>,
    isAvailable: (tabId: string) => boolean,
) {
    const activeTabId = findActiveTabId(layout);
    return activeTabId && isAvailable(activeTabId)
        ? activeTabId
        : findTabIdInGroups(layout, readGroupOrder(layout), isAvailable);
}

/** Every tab that's on screen: one per group on desktop, one in total on mobile. */
export function listDisplayedTabIds({
    layout,
    isAvailable,
    isMobile,
}: Readonly<{
    layout: Readonly<TabLayout>;
    isAvailable: (tabId: string) => boolean;
    isMobile: boolean;
}>) {
    if (isMobile) {
        const tabId = findMobileDisplayedTabId(layout, isAvailable);
        return tabId == undefined
            ? []
            : [
                  tabId,
              ];
    }
    return filterMap(
        readGroupOrder(layout),
        (groupId) => {
            return findDisplayedTabId(layout, {
                groupId,
                isAvailable,
            });
        },
        check.isDefined,
    );
}

/**
 * Shows the available tab `offset` places to the right of `tabId` in its strip, wrapping around at
 * either end. A strip is the tab's own group on desktop, and every group's tabs on mobile.
 */
export function selectNeighborTab(
    layout: Readonly<TabLayout>,
    {
        tabId,
        offset,
        isAvailable,
        isMobile,
    }: Readonly<{
        tabId: string;
        offset: number;
        isAvailable: (tabId: string) => boolean;
        isMobile: boolean;
    }>,
) {
    const groupId = isMobile ? undefined : findTabGroupId(layout, tabId);
    const stripTabIds = isMobile
        ? listTabIds(layout)
        : (groupId && layout.groups[groupId]?.tabIds) || [];

    if (tabId && (offset === 1 || offset === -1)) {
        const currentIndex = stripTabIds.indexOf(tabId);
        if (currentIndex >= 0 && isAvailable(tabId)) {
            const tabCount = stripTabIds.length;
            for (let distance = 1; distance < tabCount; distance++) {
                const neighborTabId = stripTabIds.at((currentIndex + offset * distance) % tabCount);
                if (neighborTabId != undefined && isAvailable(neighborTabId)) {
                    return neighborTabId ? selectTab(layout, neighborTabId) : layout;
                }
            }
            return selectTab(layout, tabId);
        }
    }

    const tabIds = stripTabIds.filter((stripTabId) => isAvailable(stripTabId));
    const neighborTabId = tabIds.at((tabIds.indexOf(tabId) + offset) % tabIds.length);
    return neighborTabId ? selectTab(layout, neighborTabId) : layout;
}

/**
 * Whether a stored layout is a tree the reducers can work on: every node reachable once, every tab
 * in exactly one group, and every split with at least two sized children. A shape check alone can't
 * see any of that.
 */
export function isTabLayoutConsistent(layout: Readonly<SharedTabLayout>) {
    const collected = collectLayoutGroups(layout, layout.rootId);
    if (
        !collected ||
        collected.groupIds.length !== getObjectTypedKeys(layout.groups).length ||
        collected.splitCount !== getObjectTypedKeys(layout.splits).length
    ) {
        return false;
    }
    /** Checks and records each tab in one pass, instead of flattening every id into an array. */
    const groupedTabIds = new Set<string>();
    function claimGroupedTab(tabId: string) {
        if (groupedTabIds.has(tabId) || layout.tabs[tabId]?.id !== tabId) {
            return false;
        }
        groupedTabIds.add(tabId);
        return true;
    }

    const isConsistent =
        collected.groupIds.every((groupId) => {
            return (layout.groups[groupId]?.tabIds || []).every(claimGroupedTab);
        }) && groupedTabIds.size === getObjectTypedKeys(layout.tabs).length;
    if (isConsistent) {
        groupOrderByLayout.set(layout, collected.groupIds);
    }
    return isConsistent;
}

function findValidSelectionId(
    selections: ReadonlyArray<Readonly<TabSelection> | undefined>,
    validIds: ReadonlyArray<string>,
    groupId?: string | undefined,
) {
    for (const selection of selections) {
        const id =
            groupId == undefined
                ? selection?.activeGroupId
                : selection?.activeTabIdByGroup[groupId];
        if (id != undefined && validIds.includes(id)) {
            return id;
        }
    }
    return undefined;
}

const joinedGroupsBySharedGroup = new WeakMap<
    Readonly<SharedTabLayout['groups'][string]>,
    Readonly<TabLayout['groups'][string]>
>();

/**
 * Joins a shared layout with the first of `selections` that's valid for each group, so a selection
 * whose tab or group another window closed falls back to the next one. Past the last, each group
 * shows its first tab and the first group is active.
 */
export function joinTabLayout(
    shared: Readonly<SharedTabLayout>,
    selections: ReadonlyArray<Readonly<TabSelection> | undefined>,
): TabLayout {
    const groupIds = readGroupOrder(shared);
    const joined = {
        ...shared,
        groups: mapObjectValues(shared.groups, (groupId, group) => {
            const activeTabId =
                findValidSelectionId(selections, group.tabIds, groupId) || group.tabIds[0] || '';
            const cached = joinedGroupsBySharedGroup.get(group);
            if (cached?.activeTabId === activeTabId) {
                return cached;
            }
            const joinedGroup = {
                ...group,
                activeTabId,
            };
            joinedGroupsBySharedGroup.set(group, joinedGroup);
            return joinedGroup;
        }),
        activeGroupId: findValidSelectionId(selections, groupIds) || groupIds[0] || shared.rootId,
    };
    groupOrderByLayout.set(joined, groupIds);
    return joined;
}

export function extractTabSelection(layout: Readonly<TabLayout>) {
    return {
        activeGroupId: layout.activeGroupId,
        activeTabIdByGroup: mapObjectValues(layout.groups, (groupId, group) => group.activeTabId),
    } satisfies TabSelection;
}

const sharedGroupsByTabIds = new WeakMap<
    ReadonlyArray<string>,
    SharedTabLayout['groups'][string]
>();

/** The reverse of {@link joinTabLayout}. */
export function splitTabLayout(layout: Readonly<TabLayout>) {
    const activeTabIdByGroup: TabSelection['activeTabIdByGroup'] = {};
    const shared: SharedTabLayout = {
        ...omitObjectKeys(layout, [
            'activeGroupId',
        ]),
        groups: mapObjectValues(layout.groups, (groupId, {tabIds, activeTabId}) => {
            setOwnValue(activeTabIdByGroup, groupId, activeTabId);
            const cached = sharedGroupsByTabIds.get(tabIds);
            if (cached) {
                return cached;
            }
            const sharedGroup = {
                tabIds,
            };
            sharedGroupsByTabIds.set(tabIds, sharedGroup);
            return sharedGroup;
        }),
    };
    return {
        shared,
        selection: {
            activeGroupId: layout.activeGroupId,
            activeTabIdByGroup,
        } satisfies TabSelection,
    };
}
