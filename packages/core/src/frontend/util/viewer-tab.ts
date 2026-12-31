import {SplitDirection, SplitEdge, viewerPaneId} from '@agent-storm/common';
import {getObjectTypedValues, type PartialWithUndefined} from '@augment-vir/common';
import {addTab, findTabGroupId, listGroupIds, selectTab, type TabLayout} from './tab-layout.js';

/** The top group of the layout's rightmost column. Undefined while the layout has one column. */
function findRightColumnGroupId(layout: Readonly<TabLayout>) {
    const root = layout.splits[layout.rootId];
    const rightColumnId = root?.direction === SplitDirection.Row ? root.childIds.at(-1) : undefined;
    return rightColumnId
        ? listGroupIds({
              ...layout,
              rootId: rightColumnId,
          })[0]
        : undefined;
}

/**
 * Shows `path` in a Viewer tab in `groupId`, or else in the layout's right column. A new column
 * splits off to the right of `anchorTabId` (a chat or bot tab) when the layout has one column or
 * that tab is in the right column. A Viewer tab already showing `path` is shown where it is
 * instead.
 *
 * @category Internal
 */
export function showViewerTab(
    layout: Readonly<TabLayout>,
    {
        path,
        anchorTabId,
        groupId,
    }: Readonly<
        {
            path: string;
        } & PartialWithUndefined<{
            anchorTabId: string;
            groupId: string;
        }>
    >,
) {
    const existingTab = getObjectTypedValues(layout.tabs).find((tab) => {
        return tab.kind === viewerPaneId && tab.state?.path === path;
    });
    if (existingTab) {
        return selectTab(layout, existingTab.id);
    }
    /**
     * Every open window applies the same request to the same layout, so the tab id comes from the
     * request instead of randomness: each window saves the same tab rather than adding its own.
     */
    const pathTabId = `${viewerPaneId}:${path}`;
    const tab = {
        id: layout.tabs[pathTabId] ? `${pathTabId}:${layout.nextNodeId}` : pathTabId,
        kind: viewerPaneId,
        state: {
            path,
        },
    };
    if (groupId) {
        return addTab(layout, {
            tab,
            groupId,
        });
    }
    const rightGroupId = findRightColumnGroupId(layout);
    const anchorGroupId = anchorTabId ? findTabGroupId(layout, anchorTabId) : undefined;
    if (rightGroupId && rightGroupId !== anchorGroupId) {
        return addTab(layout, {
            tab,
            groupId: rightGroupId,
        });
    }
    const besideGroupId = anchorGroupId || rightGroupId || listGroupIds(layout).at(-1);
    return besideGroupId
        ? addTab(layout, {
              tab,
              groupId: besideGroupId,
              splitEdge: SplitEdge.Right,
          })
        : layout;
}
