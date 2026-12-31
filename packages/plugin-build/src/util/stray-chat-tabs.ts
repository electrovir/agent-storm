import {type SharedTabLayout} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap, getObjectTypedKeys, type SelectFrom} from '@augment-vir/common';
import {
    aiChatPaneId,
    ThreadOrigin,
    type ChatThreadId,
    type SidebarThreadId,
    type Thread,
} from '../build-api.js';
import {findListedThread} from './build-state.js';

/**
 * Finds AI Chat tab ids in a sidebar thread's layout that don't belong there: user chats owned by a
 * different sidebar thread, and plugin-started Review/Watch threads from a different folder (such
 * as tabs carried over when a thread moves into a worktree).
 */
export function findStrayChatTabIds({
    tabs,
    sidebarThreadId,
    folder,
    chats,
    paneThreads,
}: Readonly<{
    tabs: SharedTabLayout['tabs'];
    sidebarThreadId: SidebarThreadId;
    folder: string;
    chats: ReadonlyArray<Readonly<SelectFrom<Thread, {id: true; sidebarThreadId: true}>>>;
    paneThreads: ReadonlyArray<Readonly<SelectFrom<Thread, {id: true; cwd: true; origin: true}>>>;
}>) {
    return filterMap(
        getObjectTypedKeys(tabs),
        (tabId) => {
            const tab = tabs[tabId];
            const storedChatId = tab?.state?.threadId;
            if (tab?.kind !== aiChatPaneId || !check.isString(storedChatId) || !storedChatId) {
                return undefined;
            }
            const tabChatId = storedChatId satisfies string as ChatThreadId;
            const tabChat = findListedThread(chats, tabChatId);
            if (tabChat) {
                return tabChat.sidebarThreadId === sidebarThreadId ? undefined : tabId;
            }
            const paneThread = findListedThread(paneThreads, tabChatId);
            if (
                paneThread &&
                (paneThread.origin === ThreadOrigin.Watch ||
                    paneThread.origin === ThreadOrigin.Review) &&
                paneThread.cwd !== folder
            ) {
                return tabId;
            }
            return undefined;
        },
        check.isDefined,
    );
}
