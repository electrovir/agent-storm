import {aiChatPaneId, type SharedTabLayout} from '@agent-storm/common';
import {
    addTab,
    createTabId,
    createTabLayoutFromTemplate,
    listTabIds,
    selectTab,
    updateTabState,
    type TabLayout,
} from '@agent-storm/core/frontend';

/** The key of the named layout new threads in every sidebar group start from. */
export const defaultThreadLayoutKey = 'build-new-thread';

/**
 * The key of the named layout new threads in one sidebar group start from. A group is keyed by its
 * folder, so groups that are checkouts of the same repo keep separate choices.
 */
export function toGroupThreadLayoutKey(repoPath: string) {
    return `${defaultThreadLayoutKey}:${repoPath}`;
}

/**
 * The named layout a new thread in `repoPath`'s group starts from: the group's own choice, else the
 * one for every group.
 */
export function findThreadLayoutName({
    repoPath,
    readChoice,
}: Readonly<{
    repoPath: string;
    readChoice: (key: string) => string | undefined;
}>) {
    return readChoice(toGroupThreadLayoutKey(repoPath)) || readChoice(defaultThreadLayoutKey);
}

/** The name a sidebar group shows: its folder's name. */
export function toGroupName(repoPath: string) {
    return repoPath.split(/[\\/]/).findLast(Boolean) || repoPath;
}

/**
 * A thread's layout from the named layout `layoutName`: its first AI Chat tab shows `threadId`, and
 * a template without one gets one, since a thread can't go without its chat. The chat tab is
 * selected, so the thread opens ready to type in.
 */
export function createThreadLayoutFromTemplate({
    template,
    threadId,
    layoutName,
}: Readonly<{
    template: Readonly<SharedTabLayout>;
    threadId: string;
    layoutName: string;
}>): TabLayout {
    const layout: TabLayout = {
        ...createTabLayoutFromTemplate(template),
        layoutName,
    };
    const chatTabId = listTabIds(layout).find((tabId) => {
        return layout.tabs[tabId]?.kind === aiChatPaneId;
    });
    if (!chatTabId) {
        return addTab(layout, {
            tab: {
                id: createTabId(aiChatPaneId),
                kind: aiChatPaneId,
                state: {
                    threadId,
                },
            },
        });
    }
    return selectTab(
        updateTabState(layout, {
            tabId: chatTabId,
            state: {
                threadId,
            },
        }),
        chatTabId,
    );
}
