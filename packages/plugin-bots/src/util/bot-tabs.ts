import {aiChatPaneId, aiChatTabLabel, toPaneGroupKey, viewerPaneId} from '@agent-storm/common';
import {
    addTab,
    closeTab,
    findShownTabIdOfKind,
    findTabGroupId,
    showViewerTab,
    updateTabState,
    type TabLayout,
    type UiLayoutObservable,
} from '@agent-storm/core/frontend';
import {getObjectTypedValues, mapObjectValues, type SelectFrom} from '@augment-vir/common';
import {botPaneId, toBotScope} from '../bots-api.js';

/**
 * Opens `path` in a Viewer tab in a bot's pane group layout and closes any Viewer tabs showing a
 * path in `closePaths`. Places the new tab in the same group as a closing Viewer tab when one
 * exists (keeping any split ratio intact), else in the right column beside the Bot tab.
 */
export function applyBotViewerFile(
    layout: Readonly<TabLayout>,
    {
        path,
        closePaths,
    }: Readonly<{
        path: string;
        closePaths: ReadonlyArray<string>;
    }>,
): TabLayout {
    const closingTabs = getObjectTypedValues(layout.tabs).filter((tab) => {
        return (
            tab.kind === viewerPaneId &&
            typeof tab.state?.path === 'string' &&
            tab.state.path !== path &&
            closePaths.includes(tab.state.path)
        );
    });
    const withOpened = showViewerTab(layout, {
        path,
        anchorTabId: findShownTabIdOfKind(layout, botPaneId),
        groupId: closingTabs[0] && findTabGroupId(layout, closingTabs[0].id),
    });

    return closingTabs.reduce((current, tab) => closeTab(current, tab.id), withOpened);
}

/**
 * Opens `path` in a Viewer tab in the bot's pane group and closes any Viewer tabs in `closePaths`.
 * Returns false without changing anything while the pane group has no saved layout yet.
 */
export function showBotViewerFile({
    uiLayout,
    repoPath,
    botId,
    path,
    closePaths,
}: Readonly<{
    uiLayout: SelectFrom<UiLayoutObservable, {getTabLayout: true; updateTabLayout: true}>;
    repoPath: string;
    botId: string;
    path: string;
    closePaths: ReadonlyArray<string>;
}>) {
    const layoutKey = toPaneGroupKey({
        folder: repoPath,
        scope: toBotScope(botId),
    });
    if (!uiLayout.getTabLayout(layoutKey)) {
        return false;
    }
    uiLayout.updateTabLayout({
        folder: layoutKey,
        update(layout) {
            return (
                layout &&
                applyBotViewerFile(layout, {
                    path,
                    closePaths,
                })
            );
        },
    });
    return true;
}

/**
 * Shows a bot's thread in the bot's one AI Chat tab, in place of the thread it showed before. Adds
 * the tab beside the Bot tab when it's missing, in the background unless `isShown`. False, without
 * changing anything, while the pane group has no layout yet, which it gets the first time it
 * shows.
 */
export function showBotThread({
    uiLayout,
    repoPath,
    botId,
    threadId,
    isShown,
}: Readonly<{
    uiLayout: SelectFrom<UiLayoutObservable, {getTabLayout: true; updateTabLayout: true}>;
    repoPath: string;
    botId: string;
    threadId: string;
    isShown: boolean;
}>) {
    const layoutKey = toPaneGroupKey({
        folder: repoPath,
        scope: toBotScope(botId),
    });
    if (!uiLayout.getTabLayout(layoutKey)) {
        return false;
    }
    const tabId = `${aiChatPaneId}:${botId}`;
    const state = {
        threadId,
    };
    uiLayout.updateTabLayout({
        folder: layoutKey,
        update(layout) {
            if (!layout) {
                return layout;
            }
            const current = updateTabState(layout, {
                tabId,
                state,
            });
            if (!isShown && current.tabs[tabId]) {
                return current;
            }
            const added = addTab(current, {
                tab: {
                    id: tabId,
                    kind: aiChatPaneId,
                    name: aiChatTabLabel,
                    state,
                },
                groupId: findTabGroupId(current, findShownTabIdOfKind(current, botPaneId) || ''),
            });
            return isShown
                ? added
                : {
                      ...added,
                      groups: mapObjectValues(added.groups, (groupId, group) => {
                          return {
                              ...group,
                              activeTabId:
                                  current.groups[groupId]?.activeTabId || group.activeTabId,
                          };
                      }),
                      activeGroupId: current.activeGroupId,
                  };
        },
    });
    return true;
}
