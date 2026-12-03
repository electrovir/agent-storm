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

/** The key the user's default layout for new threads is saved under. */
export const defaultThreadLayoutKey = 'build-new-thread';

/**
 * A thread's first layout from the user's saved default: its first AI Chat tab shows `threadId`,
 * and a template without one gets one, since a thread can't go without its chat. The chat tab is
 * selected, so a new thread opens ready to type in.
 */
export function createThreadLayoutFromTemplate({
    template,
    threadId,
}: Readonly<{
    template: Readonly<SharedTabLayout>;
    threadId: string;
}>): TabLayout {
    const layout = createTabLayoutFromTemplate(template);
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
