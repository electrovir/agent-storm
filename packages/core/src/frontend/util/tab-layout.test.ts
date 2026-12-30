import {DiffView, PaneKind, SplitDirection, SplitEdge} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {
    getObjectTypedKeys,
    getObjectTypedValues,
    mapObjectValues,
    selectFrom,
    type SelectFrom,
} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {DefaultTabPosition, type PaneGroupView} from './plugin-api.js';
import {
    addTab,
    closeTab,
    createDefaultTabLayout,
    createTabLayout,
    findActiveTabId,
    findMobileDisplayedTabId,
    findShownTabIdOfKind,
    findTabGroupId,
    isTabLayoutConsistent,
    joinTabLayout,
    listDisplayedTabIds,
    listGroupIds,
    listTabIds,
    moveTab,
    renameTab,
    resizeSplit,
    selectNeighborTab,
    selectTab,
    showTabKind,
    splitTab,
    splitTabLayout,
    syncSessionTabs,
    updateTabState,
    type TabLayout,
} from './tab-layout.js';

function createTab(id: string) {
    return {
        id,
        kind: 'chat',
    };
}

/** Two groups side by side: `[a, b]` and `[c]`. */
function createTwoGroups() {
    return createTabLayout([
        [
            createTab('a'),
            createTab('b'),
        ],
        [
            createTab('c'),
        ],
    ]);
}

function listGroupTabs(layout: Readonly<TabLayout>) {
    return listGroupIds(layout).map((groupId) => layout.groups[groupId]?.tabIds);
}

function createSession(id: string) {
    return {
        id,
        name: '',
    };
}

const firstPaneId = 'first-pane';
const secondPaneId = 'second-pane';

/** Panes that put a tab at the end of a group, or at its start when `isStartPlaced` is passed. */
const testPanes = [
    {
        id: firstPaneId,
        defaultPlacement({
            extensionInputs,
        }: Readonly<SelectFrom<PaneGroupView, {extensionInputs: true}>>) {
            return {
                group: PaneKind.Shell,
                position: extensionInputs.isStartPlaced
                    ? DefaultTabPosition.Start
                    : DefaultTabPosition.End,
            };
        },
    },
    {
        id: secondPaneId,
        defaultPlacement({
            extensionInputs,
        }: Readonly<SelectFrom<PaneGroupView, {extensionInputs: true}>>) {
            return {
                group: PaneKind.Shell,
                position: extensionInputs.isStartPlaced
                    ? DefaultTabPosition.Start
                    : DefaultTabPosition.End,
            };
        },
    },
    {
        id: 'unplaced-pane',
    },
];

function createDefaultLayout(isStartPlaced = false) {
    return createDefaultTabLayout({
        sessions: {
            [PaneKind.Shell]: [
                createSession('sh1'),
                createSession('sh2'),
            ],
        },
        panes: testPanes,
        extensionInputs: {
            isStartPlaced,
        },
    });
}

/** Two chat tabs and a pane's tab beside a group with one shell and another pane's tab. */
function createFolderLayout() {
    return createTabLayout([
        [
            createTab('chat1'),
            createTab('chat2'),
            {
                id: firstPaneId,
                kind: firstPaneId,
            },
        ],
        [
            {
                id: 'shell:sh1',
                kind: PaneKind.Shell,
            },
            {
                id: secondPaneId,
                kind: secondPaneId,
            },
        ],
    ]);
}

describe(createTabLayout.name, () => {
    it('puts each tab list in its own group under a row split', () => {
        const layout = createTwoGroups();
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                activeTabId: findActiveTabId(layout),
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'a',
                        'b',
                    ],
                    [
                        'c',
                    ],
                ],
                activeTabId: 'a',
                isConsistent: true,
            },
        );
    });
    it('makes one empty root group when there are no tabs', () => {
        const layout = createTabLayout([]);
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                splitCount: getObjectTypedKeys(layout.splits).length,
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [],
                ],
                splitCount: 0,
                isConsistent: true,
            },
        );
    });
});

describe(createDefaultTabLayout.name, () => {
    it('puts the sessions in a group, with placed tabs at the end', () => {
        assert.deepEquals(listGroupTabs(createDefaultLayout()), [
            [
                'shell:sh1',
                'shell:sh2',
                firstPaneId,
                secondPaneId,
            ],
        ]);
    });
    it('puts placed tabs at the start when their placement says so', () => {
        assert.deepEquals(listGroupTabs(createDefaultLayout(true)), [
            [
                firstPaneId,
                secondPaneId,
                'shell:sh1',
                'shell:sh2',
            ],
        ]);
    });
});

describe(selectTab.name, () => {
    it('keeps the layout when selecting the active tab in the active group', () => {
        const layout = createTwoGroups();
        assert.strictEquals(selectTab(layout, 'a'), layout);
    });
});

describe(addTab.name, () => {
    it('adds to the active group and shows the tab', () => {
        const layout = addTab(createTwoGroups(), {
            tab: createTab('d'),
            index: 1,
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                activeTabId: findActiveTabId(layout),
            },
            {
                groupTabs: [
                    [
                        'a',
                        'd',
                        'b',
                    ],
                    [
                        'c',
                    ],
                ],
                activeTabId: 'd',
            },
        );
    });
    it('only selects a tab that is already in the layout', () => {
        const layout = addTab(createTwoGroups(), {
            tab: createTab('c'),
        });
        assert.deepEquals(
            {
                tabCount: listTabIds(layout).length,
                activeTabId: findActiveTabId(layout),
            },
            {
                tabCount: 3,
                activeTabId: 'c',
            },
        );
    });
    it('splits a new tab off without changing what its group shows', () => {
        const start = createTwoGroups();
        const groupId = assertWrap.isDefined(listGroupIds(start)[0]);
        const layout = addTab(start, {
            tab: createTab('d'),
            groupId,
            splitEdge: SplitEdge.Right,
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                shownTabId: layout.groups[groupId]?.activeTabId,
                activeTabId: findActiveTabId(layout),
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'a',
                        'b',
                    ],
                    [
                        'd',
                    ],
                    [
                        'c',
                    ],
                ],
                shownTabId: 'a',
                activeTabId: 'd',
                isConsistent: true,
            },
        );
    });
});

describe(closeTab.name, () => {
    it('shows the next tab in the group', () => {
        const layout = closeTab(selectTab(createTwoGroups(), 'a'), 'a');
        assert.strictEquals(findActiveTabId(layout), 'b');
    });
    it('removes an emptied group and collapses its split', () => {
        const layout = closeTab(selectTab(createTwoGroups(), 'c'), 'c');
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                splitCount: getObjectTypedKeys(layout.splits).length,
                activeTabId: findActiveTabId(layout),
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'a',
                        'b',
                    ],
                ],
                splitCount: 0,
                activeTabId: 'a',
                isConsistent: true,
            },
        );
    });
    it('keeps the surviving group attached when a nested split collapses', () => {
        const start = createTwoGroups();
        const nested = splitTab(start, {
            tabId: 'b',
            groupId: start.activeGroupId,
            edge: SplitEdge.Bottom,
        });
        const layout = closeTab(nested, 'b');

        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                activeTabId: findActiveTabId(layout),
                sizes: layout.splits[layout.rootId]?.sizes,
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'a',
                    ],
                    [
                        'c',
                    ],
                ],
                activeTabId: 'a',
                sizes: [
                    0.5,
                    0.5,
                ],
                isConsistent: true,
            },
        );
    });
});

describe(moveTab.name, () => {
    it('reorders within a group', () => {
        const layout = moveTab(createTwoGroups(), {
            tabId: 'a',
            groupId: assertWrap.isDefined(findTabGroupId(createTwoGroups(), 'a')),
            index: 1,
        });
        assert.deepEquals(listGroupTabs(layout), [
            [
                'b',
                'a',
            ],
            [
                'c',
            ],
        ]);
    });
    it('moves to another group and closes the emptied source', () => {
        const start = createTwoGroups();
        const layout = moveTab(start, {
            tabId: 'c',
            groupId: start.activeGroupId,
            index: 0,
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                activeTabId: findActiveTabId(layout),
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'c',
                        'a',
                        'b',
                    ],
                ],
                activeTabId: 'c',
                isConsistent: true,
            },
        );
    });
});

describe(splitTab.name, () => {
    it('adds a group beside the target in a split running the same way', () => {
        const start = createTwoGroups();
        const layout = splitTab(start, {
            tabId: 'b',
            groupId: start.activeGroupId,
            edge: SplitEdge.Right,
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                sizes: layout.splits[layout.rootId]?.sizes,
                activeTabId: findActiveTabId(layout),
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'a',
                    ],
                    [
                        'b',
                    ],
                    [
                        'c',
                    ],
                ],
                sizes: [
                    0.25,
                    0.25,
                    0.5,
                ],
                activeTabId: 'b',
                isConsistent: true,
            },
        );
    });
    it('nests a split running the other way', () => {
        const start = createTwoGroups();
        const layout = splitTab(start, {
            tabId: 'a',
            groupId: assertWrap.isDefined(findTabGroupId(start, 'c')),
            edge: SplitEdge.Top,
        });
        const nested = getObjectTypedValues(layout.splits).find((split) => {
            return split.direction === SplitDirection.Column;
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                nested:
                    nested &&
                    selectFrom(nested, {
                        sizes: true,
                    }),
                isConsistent: isTabLayoutConsistent(layout),
            },
            {
                groupTabs: [
                    [
                        'b',
                    ],
                    [
                        'a',
                    ],
                    [
                        'c',
                    ],
                ],
                nested: {
                    sizes: [
                        0.5,
                        0.5,
                    ],
                },
                isConsistent: true,
            },
        );
    });
    it("splits a tab off its own group when there's no other", () => {
        assert.deepEquals(
            listGroupTabs(
                splitTab(createTwoGroups(), {
                    tabId: 'b',
                    edge: SplitEdge.Right,
                }),
            ),
            [
                [
                    'a',
                ],
                [
                    'b',
                ],
                [
                    'c',
                ],
            ],
        );
    });
    it("ignores splitting a group's only tab off itself", () => {
        const start = createTwoGroups();
        const groupId = assertWrap.isDefined(findTabGroupId(start, 'c'));
        assert.strictEquals(
            splitTab(start, {
                tabId: 'c',
                groupId,
                edge: SplitEdge.Bottom,
            }),
            start,
        );
    });
});

describe(resizeSplit.name, () => {
    it('keeps the layout when the split already has the requested proportions', () => {
        const layout = createTwoGroups();
        assert.strictEquals(
            resizeSplit(layout, {
                splitId: layout.rootId,
                sizes: [
                    4,
                    4,
                ],
            }),
            layout,
        );
    });

    it('normalizes sizes', () => {
        const start = createTwoGroups();
        const layout = resizeSplit(start, {
            splitId: start.rootId,
            sizes: [
                3,
                1,
            ],
        });
        assert.deepEquals(
            layout.splits[start.rootId]?.sizes,
            [
                0.75,
                0.25,
            ],
        );
    });
});

describe(syncSessionTabs.name, () => {
    it('returns the same layout when nothing changed', () => {
        const start = createFolderLayout();
        assert.strictEquals(
            syncSessionTabs(start, {
                kind: PaneKind.Shell,
                sessionIds: [
                    'sh1',
                ],
            }),
            start,
        );
    });
    it("closes gone sessions and shows new ones beside that kind's tabs", () => {
        const layout = syncSessionTabs(createFolderLayout(), {
            kind: PaneKind.Shell,
            sessionIds: [
                'sh2',
            ],
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                shownTabIds: listGroupIds(layout).map(
                    (groupId) => layout.groups[groupId]?.activeTabId,
                ),
                activeTabId: findActiveTabId(layout),
            },
            {
                groupTabs: [
                    [
                        'chat1',
                        'chat2',
                        firstPaneId,
                    ],
                    [
                        secondPaneId,
                        'shell:sh2',
                    ],
                ],
                shownTabIds: [
                    'chat1',
                    'shell:sh2',
                ],
                activeTabId: 'chat1',
            },
        );
    });
    it('preserves split sizes and focus when missing sessions close several groups', () => {
        const start = selectTab(
            createTabLayout([
                [
                    {
                        id: 'shell:left',
                        kind: PaneKind.Shell,
                    },
                ],
                [
                    createTab('editor'),
                ],
                [
                    {
                        id: 'shell:focused',
                        kind: PaneKind.Shell,
                    },
                ],
                [
                    {
                        id: 'shell:kept',
                        kind: PaneKind.Shell,
                    },
                ],
            ]),
            'shell:focused',
        );
        assert.deepEquals(
            syncSessionTabs(start, {
                kind: PaneKind.Shell,
                sessionIds: [
                    'kept',
                ],
            }),
            closeTab(closeTab(start, 'shell:left'), 'shell:focused'),
        );
    });
    it('keeps a replacement in its surviving group when another group is farther right', () => {
        const start = createTabLayout([
            [
                createTab('left'),
            ],
            [
                {
                    id: 'shell:old',
                    kind: PaneKind.Shell,
                },
                createTab('middle'),
            ],
            [
                createTab('right'),
            ],
        ]);
        const updated = syncSessionTabs(start, {
            kind: PaneKind.Shell,
            sessionIds: [
                'replacement',
            ],
        });

        assert.deepEquals(listGroupTabs(updated), [
            [
                'left',
            ],
            [
                'middle',
                'shell:replacement',
            ],
            [
                'right',
            ],
        ]);
    });
    it('adds a session to its group without changing the tab the group shows', () => {
        const layout = syncSessionTabs(createFolderLayout(), {
            kind: PaneKind.Shell,
            sessionIds: [
                'sh1',
                'sh2',
            ],
        });
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                shownTabIds: listGroupIds(layout).map(
                    (groupId) => layout.groups[groupId]?.activeTabId,
                ),
            },
            {
                groupTabs: [
                    [
                        'chat1',
                        'chat2',
                        firstPaneId,
                    ],
                    [
                        'shell:sh1',
                        secondPaneId,
                        'shell:sh2',
                    ],
                ],
                shownTabIds: [
                    'chat1',
                    'shell:sh1',
                ],
            },
        );
    });
    it('splits a session with no group of its kind off to the right, without focusing it', () => {
        const layout = syncSessionTabs(
            createTabLayout([
                [
                    {
                        id: 'chat',
                        kind: 'ai-chat',
                    },
                    {
                        id: 'notes',
                        kind: 'notes',
                    },
                ],
            ]),
            {
                kind: PaneKind.Shell,
                sessionIds: [
                    'sh1',
                ],
            },
        );
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                shownTabIds: listGroupIds(layout).map(
                    (groupId) => layout.groups[groupId]?.activeTabId,
                ),
                activeTabId: findActiveTabId(layout),
            },
            {
                groupTabs: [
                    [
                        'chat',
                        'notes',
                    ],
                    [
                        'shell:sh1',
                    ],
                ],
                shownTabIds: [
                    'chat',
                    'shell:sh1',
                ],
                activeTabId: 'chat',
            },
        );
    });
    it('puts a session with no group of its kind in the rightmost group of a split layout', () => {
        const layout = syncSessionTabs(
            createTabLayout([
                [
                    {
                        id: 'chat',
                        kind: 'ai-chat',
                    },
                ],
                [
                    {
                        id: 'notes',
                        kind: 'notes',
                    },
                ],
            ]),
            {
                kind: PaneKind.Shell,
                sessionIds: [
                    'sh1',
                ],
            },
        );
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                shownTabIds: listGroupIds(layout).map(
                    (groupId) => layout.groups[groupId]?.activeTabId,
                ),
                activeTabId: findActiveTabId(layout),
            },
            {
                groupTabs: [
                    [
                        'chat',
                    ],
                    [
                        'notes',
                        'shell:sh1',
                    ],
                ],
                shownTabIds: [
                    'chat',
                    'notes',
                ],
                activeTabId: 'chat',
            },
        );
    });
    it('puts a session with no group of its kind in the active group when asked', () => {
        const layout = syncSessionTabs(
            createTabLayout([
                [
                    {
                        id: 'chat',
                        kind: 'ai-chat',
                    },
                ],
            ]),
            {
                kind: PaneKind.Shell,
                sessionIds: [
                    'sh1',
                ],
                isNewKindInActiveGroup: true,
            },
        );
        assert.deepEquals(
            {
                groupTabs: listGroupTabs(layout),
                activeTabId: findActiveTabId(layout),
            },
            {
                groupTabs: [
                    [
                        'chat',
                        'shell:sh1',
                    ],
                ],
                activeTabId: 'chat',
            },
        );
    });
});

describe(findShownTabIdOfKind.name, () => {
    it('prefers the active tab, then shown tabs, then the first tab of the kind', () => {
        const layout = createTabLayout([
            [
                {
                    id: 'notes',
                    kind: 'notes',
                },
                createTab('first-chat'),
            ],
            [
                createTab('second-chat'),
                {
                    id: 'more-notes',
                    kind: 'notes',
                },
            ],
        ]);
        assert.deepEquals(
            {
                active: findShownTabIdOfKind(
                    selectTab(selectTab(layout, 'first-chat'), 'second-chat'),
                    'chat',
                ),
                shownElsewhere: findShownTabIdOfKind(layout, 'chat'),
                firstInOrder: findShownTabIdOfKind(selectTab(layout, 'more-notes'), 'chat'),
                missing: findShownTabIdOfKind(layout, 'missing'),
            },
            {
                active: 'second-chat',
                shownElsewhere: 'second-chat',
                firstInOrder: 'first-chat',
                missing: undefined,
            },
        );
    });
});

describe(showTabKind.name, () => {
    it('shows the session the user last looked at, and adds a missing tab of a kind', () => {
        const start = closeTab(selectTab(createFolderLayout(), 'chat2'), firstPaneId);
        const shownShell = showTabKind(start, PaneKind.Shell);
        const shownDiff = showTabKind(shownShell, firstPaneId);
        const diffTabId = assertWrap.isDefined(findActiveTabId(shownDiff));
        assert.deepEquals(
            {
                shownChat: findShownTabIdOfKind(shownShell, 'chat'),
                shellActive: findActiveTabId(shownShell),
                diffKind: shownDiff.tabs[diffTabId]?.kind,
                diffGroupTabs: listGroupTabs(shownDiff),
                diffAfterReturning: findActiveTabId(
                    showTabKind(showTabKind(shownDiff, PaneKind.Shell), firstPaneId),
                ),
            },
            {
                shownChat: 'chat2',
                shellActive: 'shell:sh1',
                diffKind: firstPaneId,
                diffAfterReturning: diffTabId,
                diffGroupTabs: [
                    [
                        'chat1',
                        'chat2',
                    ],
                    [
                        'shell:sh1',
                        secondPaneId,
                        diffTabId,
                    ],
                ],
            },
        );
    });
});

describe(findMobileDisplayedTabId.name, () => {
    it('stops reading tab IDs after the first available match', () => {
        const layout = selectTab(createTwoGroups(), 'c');
        const lastGroup = assertWrap.isDefined(layout.groups[layout.activeGroupId]);
        assert.strictEquals(
            findMobileDisplayedTabId(
                {
                    ...layout,
                    groups: {
                        ...layout.groups,
                        [layout.activeGroupId]: new Proxy(lastGroup, {
                            get(group, property, receiver) {
                                if (property === 'tabIds') {
                                    throw new Error(
                                        'Mobile fallback read tabs after finding an available tab.',
                                    );
                                }
                                return Reflect.get(group, property, receiver);
                            },
                        }),
                    },
                },
                (tabId) => tabId === 'a',
            ),
            'a',
        );
    });
});

describe(selectNeighborTab.name, () => {
    function switchTab({
        tabId,
        offset,
        isMobile,
    }: Readonly<{tabId: string; offset: number; isMobile: boolean}>) {
        const layout = createTabLayout([
            [
                createTab('a'),
                createTab('unavailable'),
                createTab('b'),
            ],
            [
                createTab('c'),
            ],
        ]);
        return findActiveTabId(
            selectNeighborTab(selectTab(layout, tabId), {
                tabId,
                offset,
                isAvailable(id) {
                    return id !== 'unavailable';
                },
                isMobile,
            }),
        );
    }

    it('skips unavailable tabs and wraps around within a split', () => {
        assert.deepEquals(
            [
                switchTab({
                    tabId: 'a',
                    offset: 1,
                    isMobile: false,
                }),
                switchTab({
                    tabId: 'b',
                    offset: 1,
                    isMobile: false,
                }),
                switchTab({
                    tabId: 'a',
                    offset: -1,
                    isMobile: false,
                }),
            ],
            [
                'b',
                'a',
                'b',
            ],
        );
    });

    it('stops checking availability at the next visible tab', () => {
        const layout = createTabLayout([
            [
                createTab('a'),
                createTab('unavailable'),
                createTab('b'),
                createTab('later'),
            ],
        ]);
        const selected = selectNeighborTab(layout, {
            tabId: 'a',
            offset: 1,
            isAvailable(id) {
                assert.notStrictEquals(id, 'later');
                return id !== 'unavailable';
            },
            isMobile: false,
        });

        assert.strictEquals(findActiveTabId(selected), 'b');
    });

    it("runs through every split's tabs on mobile", () => {
        assert.strictEquals(
            switchTab({
                tabId: 'b',
                offset: 1,
                isMobile: true,
            }),
            'c',
        );
    });
});

describe(listDisplayedTabIds.name, () => {
    it('checks availability again on the same layout', () => {
        const layout = createTwoGroups();
        const available = new Set([
            'a',
            'b',
            'c',
        ]);
        function readDisplayed(isMobile: boolean) {
            return listDisplayedTabIds({
                layout,
                isAvailable(tabId) {
                    return available.has(tabId);
                },
                isMobile,
            });
        }
        const first = [
            readDisplayed(false),
            readDisplayed(true),
        ];
        available.delete('a');

        assert.deepEquals(
            {
                first,
                desktop: readDisplayed(false),
                mobile: readDisplayed(true),
            },
            {
                first: [
                    [
                        'a',
                        'c',
                    ],
                    ['a'],
                ],
                desktop: [
                    'b',
                    'c',
                ],
                mobile: ['b'],
            },
        );
    });

    it('falls back to the first available tab per group, or across groups on mobile', () => {
        const layout = selectTab(createFolderLayout(), 'shell:sh1');
        function isAvailable(tabId: string) {
            return tabId !== 'shell:sh1';
        }
        assert.deepEquals(
            [
                listDisplayedTabIds({
                    layout,
                    isAvailable,
                    isMobile: false,
                }),
                listDisplayedTabIds({
                    layout,
                    isAvailable,
                    isMobile: true,
                }),
            ],
            [
                [
                    'chat1',
                    secondPaneId,
                ],
                [
                    'chat1',
                ],
            ],
        );
    });
});

describe(listGroupIds.name, () => {
    it('reads an unsplit root group only from the layout itself', () => {
        const layout = {
            ...createTabLayout([]),
            rootId: 'constructor',
        };
        assert.deepEquals(
            {
                inherited: listGroupIds(layout),
                saved: listGroupIds({
                    ...layout,
                    groups: {
                        constructor: {
                            tabIds: [],
                        },
                    },
                }),
            },
            {
                inherited: [],
                saved: [
                    'constructor',
                ],
            },
        );
    });
});

describe(isTabLayoutConsistent.name, () => {
    it('rejects missing or cyclic split children', () => {
        const start = createTabLayout([
            [
                createTab('chat'),
            ],
        ]);
        const layout = {
            ...start,
            rootId: 'row',
            splits: {
                row: {
                    direction: SplitDirection.Row,
                    childIds: [
                        start.rootId,
                        'other',
                    ],
                    sizes: [
                        0.5,
                        0.5,
                    ],
                },
            },
        };
        assert.deepEquals(
            [
                isTabLayoutConsistent(layout),
                isTabLayoutConsistent({
                    ...layout,
                    splits: {
                        ...layout.splits,
                        other: {
                            ...layout.splits.row,
                            childIds: [
                                'other',
                                'other',
                            ],
                        },
                    },
                }),
            ],
            [
                false,
                false,
            ],
        );
    });

    it('rejects a tab listed in two groups', () => {
        const start = createTwoGroups();
        const secondGroupId = assertWrap.isDefined(listGroupIds(start)[1]);
        assert.isFalse(
            isTabLayoutConsistent({
                ...start,
                groups: {
                    ...start.groups,
                    [secondGroupId]: {
                        tabIds: [
                            'c',
                            'a',
                        ],
                    },
                },
            }),
        );
    });
});

describe(joinTabLayout.name, () => {
    it('reuses groups whose selections stay the same', () => {
        const start = createTwoGroups();
        const {shared, selection} = splitTabLayout(selectTab(start, 'b'));
        const original = joinTabLayout(shared, []);
        const joined = joinTabLayout(shared, [
            selection,
        ]);
        const unchangedGroupId = assertWrap.isDefined(listGroupIds(shared)[1]);

        assert.strictEquals(joined.groups[unchangedGroupId], original.groups[unchangedGroupId]);
        assert.deepEquals(
            [
                findActiveTabId(original),
                findActiveTabId(joined),
            ],
            [
                'a',
                'b',
            ],
        );
    });

    it('shares tab order across selections and reads it again after a tab closes', () => {
        const start = createTwoGroups();
        const {shared, selection} = splitTabLayout(selectTab(start, 'c'));
        const originalOrder = listTabIds(joinTabLayout(shared, []));
        const joined = joinTabLayout(shared, [
            selection,
        ]);

        assert.strictEquals(listTabIds(joined), originalOrder);
        assert.deepEquals(listTabIds(closeTab(joined, 'b')), [
            'a',
            'c',
        ]);

        const collapsed = closeTab(joined, 'c');
        assert.strictEquals(
            listTabIds(collapsed),
            assertWrap.isDefined(collapsed.groups[collapsed.rootId]).tabIds,
        );
    });

    it('restores the selection that was split off', () => {
        const start = selectTab(createTwoGroups(), 'b');
        const {shared, selection} = splitTabLayout(start);
        assert.deepEquals(
            joinTabLayout(shared, [
                selection,
            ]),
            start,
        );
    });

    it('falls back when the selected tab and group are gone', () => {
        const start = selectTab(createTwoGroups(), 'c');
        const {selection} = splitTabLayout(start);
        const {shared} = splitTabLayout(closeTab(start, 'c'));
        const joined = joinTabLayout(shared, [
            selection,
        ]);
        assert.deepEquals(
            {
                activeGroupId: joined.activeGroupId,
                activeTabId: findActiveTabId(joined),
            },
            {
                activeGroupId: assertWrap.isDefined(listGroupIds(shared)[0]),
                activeTabId: 'a',
            },
        );
    });

    it('falls back to the next selection that is still valid', () => {
        const {shared, selection} = splitTabLayout(selectTab(createTwoGroups(), 'b'));
        const stale = {
            ...selection,
            activeTabIdByGroup: mapObjectValues(selection.activeTabIdByGroup, () => 'closed'),
        };
        assert.strictEquals(
            findActiveTabId(
                joinTabLayout(shared, [
                    stale,
                    selection,
                ]),
            ),
            'b',
        );
    });
});

describe(updateTabState.name, () => {
    it('merges into a tab’s own state and skips a missing tab', () => {
        const start = createTwoGroups();
        const updated = updateTabState(
            updateTabState(start, {
                tabId: 'a',
                state: {
                    selectedFolder: '/repos/copy',
                },
            }),
            {
                tabId: 'a',
                state: {
                    diffView: DiffView.ManualReview,
                },
            },
        );
        assert.deepEquals(
            {
                state: updated.tabs.a?.state,
                missing: updateTabState(start, {
                    tabId: 'missing',
                    state: {
                        diffView: DiffView.Source,
                    },
                }),
            },
            {
                state: {
                    selectedFolder: '/repos/copy',
                    diffView: DiffView.ManualReview,
                },
                missing: start,
            },
        );
    });

    it('keeps the layout when a patch repeats saved state', () => {
        const layout = updateTabState(createTwoGroups(), {
            tabId: 'a',
            state: {
                selectedFolder: '/repos/copy',
                diffView: DiffView.ManualReview,
            },
        });

        assert.strictEquals(
            updateTabState(layout, {
                tabId: 'a',
                state: {
                    diffView: DiffView.ManualReview,
                },
            }),
            layout,
        );
    });

    it('adds an explicit undefined field that was missing', () => {
        const layout = updateTabState(createTwoGroups(), {
            tabId: 'a',
            state: {
                selectedFolder: '/repos/copy',
            },
        });

        assert.deepEquals(
            updateTabState(layout, {
                tabId: 'a',
                state: {
                    diffView: undefined,
                },
            }).tabs.a?.state,
            {
                selectedFolder: '/repos/copy',
                diffView: undefined,
            },
        );
    });
});

describe(renameTab.name, () => {
    it('names a tab, clears the name when empty, and skips a missing tab', () => {
        const start = createTwoGroups();
        const named = renameTab(start, {
            tabId: 'a',
            name: 'Before refactor',
        });
        assert.deepEquals(
            {
                name: named.tabs.a?.name,
                cleared: renameTab(named, {
                    tabId: 'a',
                    name: '',
                }).tabs.a?.name,
                missing: renameTab(start, {
                    tabId: 'missing',
                    name: 'Unused',
                }),
            },
            {
                name: 'Before refactor',
                cleared: undefined,
                missing: start,
            },
        );
    });
});
