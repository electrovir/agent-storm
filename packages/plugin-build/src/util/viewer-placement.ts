import {aiChatPaneId, type SharedTabLayout} from '@agent-storm/common';
import {
    getObjectTypedEntries,
    getObjectTypedValues,
    type PartialWithUndefined,
} from '@augment-vir/common';

/**
 * The layout holding `threadId`'s AI Chat tab, and that tab. Undefined when no layout holds it.
 * `preferredLayoutKey` wins when it holds the tab too, since a thread that moved into a worktree
 * leaves a copy of its tabs behind in its previous folder's layout.
 */
export function findChatTab({
    tabLayouts,
    threadId,
    preferredLayoutKey,
}: Readonly<
    {
        tabLayouts: Readonly<Record<string, Readonly<SharedTabLayout>>>;
        threadId: string;
    } & PartialWithUndefined<{
        preferredLayoutKey: string;
    }>
>) {
    for (const [
        layoutKey,
        layout,
    ] of getObjectTypedEntries(tabLayouts).toSorted(([keyA], [keyB]) => {
        return Number(keyB === preferredLayoutKey) - Number(keyA === preferredLayoutKey);
    })) {
        const tabId = getObjectTypedValues(layout.tabs).find((tab) => {
            return tab.kind === aiChatPaneId && tab.state?.threadId === threadId;
        })?.id;
        if (tabId) {
            return {
                layoutKey,
                tabId,
            };
        }
    }
    return undefined;
}
