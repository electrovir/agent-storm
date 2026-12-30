import {aiChatPaneId, aiChatTabLabel, toPaneGroupKey} from '@agent-storm/common';
import {
    addTab,
    findShownTabIdOfKind,
    findTabGroupId,
    updateTabState,
    type UiLayoutObservable,
} from '@agent-storm/core/frontend';
import {mapObjectValues, type SelectFrom} from '@augment-vir/common';
import {botPaneId, toBotScope} from '../bots-api.js';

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
