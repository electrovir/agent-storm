import {parsePaneGroupKey, type SharedTabLayout} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    filterMap,
    getObjectTypedEntries,
    getObjectTypedKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {
    aiChatPaneId,
    parseThreadScope,
    ThreadOrigin,
    type ChatThreadId,
    type SidebarThreadId,
    type Thread,
} from '../build-api.js';
import {findListedThread, newThreadScope} from './build-state.js';

/**
 * Finds AI Chat tab ids in a sidebar thread's layout that don't belong there: user chats owned by a
 * different sidebar thread, plugin-started Review/Watch threads from a different folder (such as
 * tabs carried over when a thread moves into a worktree), and chats that were archived once the
 * active lists have loaded.
 */
export function findStrayChatTabIds({
    tabs,
    sidebarThreadId,
    folder,
    chats,
    paneThreads,
    hasLoadedThreads,
}: Readonly<{
    tabs: SharedTabLayout['tabs'];
    sidebarThreadId: SidebarThreadId;
    folder: string;
    chats: ReadonlyArray<Readonly<SelectFrom<Thread, {id: true; sidebarThreadId: true}>>>;
    paneThreads: ReadonlyArray<Readonly<SelectFrom<Thread, {id: true; cwd: true; origin: true}>>>;
    hasLoadedThreads?: boolean | undefined;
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
            if (paneThread) {
                return (paneThread.origin === ThreadOrigin.Watch ||
                    paneThread.origin === ThreadOrigin.Review) &&
                    paneThread.cwd !== folder
                    ? tabId
                    : undefined;
            }
            return hasLoadedThreads ? tabId : undefined;
        },
        check.isDefined,
    );
}

/**
 * Whether closing `tabId` should archive `threadId`. Never archives from the new-thread draft
 * screen, from a stray tab in another sidebar thread, or while another non-draft tab still shows
 * the same chat.
 */
export function shouldArchiveChatOnTabClose({
    tabId,
    threadId,
    scope,
    tabLayouts,
    chats,
}: Readonly<{
    tabId: string;
    threadId: ChatThreadId | '';
    scope: string | undefined;
    tabLayouts: Readonly<Record<string, Readonly<SharedTabLayout>>>;
    chats: ReadonlyArray<Readonly<SelectFrom<Thread, {id: true; sidebarThreadId: true}>>>;
}>): boolean {
    if (!threadId || scope === newThreadScope) {
        return false;
    }
    const scopeThreadId = parseThreadScope(scope);
    if (!scopeThreadId) {
        return false;
    }
    const chat = findListedThread(chats, threadId);
    if (!chat || chat.sidebarThreadId !== scopeThreadId) {
        return false;
    }
    const isShownInAnotherTab = getObjectTypedEntries(tabLayouts).some(
        ([
            layoutKey,
            layout,
        ]) => {
            if (parsePaneGroupKey(layoutKey).scope === newThreadScope) {
                return false;
            }
            return getObjectTypedEntries(layout.tabs).some(
                ([
                    otherTabId,
                    tab,
                ]) => {
                    return (
                        otherTabId !== tabId &&
                        tab.kind === aiChatPaneId &&
                        tab.state?.threadId === threadId
                    );
                },
            );
        },
    );
    return !isShownInAnotherTab;
}
