import {toPaneGroupKey, type SharedTabLayout} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    aiChatPaneId,
    ThreadOrigin,
    toThreadScope,
    type ChatThreadId,
    type SidebarThreadId,
} from '../build-api.js';
import {newThreadScope} from './build-state.js';
import {findStrayChatTabIds, shouldArchiveChatOnTabClose} from './stray-chat-tabs.js';

function createSharedLayout(tabs: SharedTabLayout['tabs']): SharedTabLayout {
    const tabIds = Object.keys(tabs);
    return {
        tabs,
        groups: {
            g1: {
                tabIds,
            },
        },
        splits: {},
        rootId: 'g1',
        nextNodeId: 2,
    };
}

describe(findStrayChatTabIds.name, () => {
    it('flags chats from other sidebar threads and Watch/Review tabs from other folders', () => {
        const stray = findStrayChatTabIds({
            sidebarThreadId: 'thread-1' satisfies string as SidebarThreadId,
            folder: '/repos/app/worktree-1',
            tabs: {
                'tab-own-chat': {
                    id: 'tab-own-chat',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'chat-own',
                    },
                },
                'tab-other-chat': {
                    id: 'tab-other-chat',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'chat-other',
                    },
                },
                'tab-own-watch': {
                    id: 'tab-own-watch',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'watch-own',
                    },
                },
                'tab-foreign-watch': {
                    id: 'tab-foreign-watch',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'watch-foreign',
                    },
                },
                'tab-foreign-review': {
                    id: 'tab-foreign-review',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'review-foreign',
                    },
                },
                'tab-archived': {
                    id: 'tab-archived',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'chat-archived',
                    },
                },
                'tab-shell': {
                    id: 'tab-shell',
                    kind: 'shell',
                },
            },
            chats: [
                {
                    id: 'chat-own' satisfies string as ChatThreadId,
                    sidebarThreadId: 'thread-1' satisfies string as SidebarThreadId,
                },
                {
                    id: 'chat-other' satisfies string as ChatThreadId,
                    sidebarThreadId: 'thread-2' satisfies string as SidebarThreadId,
                },
            ],
            paneThreads: [
                {
                    id: 'watch-own' satisfies string as ChatThreadId,
                    cwd: '/repos/app/worktree-1',
                    origin: ThreadOrigin.Watch,
                },
                {
                    id: 'watch-foreign' satisfies string as ChatThreadId,
                    cwd: '/repos/app',
                    origin: ThreadOrigin.Watch,
                },
                {
                    id: 'review-foreign' satisfies string as ChatThreadId,
                    cwd: '/repos/app',
                    origin: ThreadOrigin.Review,
                },
            ],
            hasLoadedThreads: true,
        });

        assert.deepEquals(stray, [
            'tab-other-chat',
            'tab-foreign-watch',
            'tab-foreign-review',
            'tab-archived',
        ]);
    });

    it('keeps unknown chat tabs until the active thread lists finish loading', () => {
        const stray = findStrayChatTabIds({
            sidebarThreadId: 'thread-1' satisfies string as SidebarThreadId,
            folder: '/repos/app',
            tabs: {
                'tab-unloaded': {
                    id: 'tab-unloaded',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'chat-unloaded',
                    },
                },
            },
            chats: [],
            paneThreads: [],
            hasLoadedThreads: false,
        });

        assert.deepEquals(stray, []);
    });
});

describe(shouldArchiveChatOnTabClose.name, () => {
    const threadId = 'chat-1' satisfies string as ChatThreadId;
    const sidebarThreadId = 'sidebar-1' satisfies string as SidebarThreadId;
    const otherSidebarThreadId = 'sidebar-2' satisfies string as SidebarThreadId;
    const chats = [
        {
            id: threadId,
            sidebarThreadId,
        },
    ];

    it('archives an active chat owned by the closed tab scope when no other tab shows it', () => {
        const layoutKey = toPaneGroupKey({
            folder: '/repos/app',
            scope: toThreadScope(sidebarThreadId),
        });
        assert.isTrue(
            shouldArchiveChatOnTabClose({
                tabId: 'tab-1',
                threadId,
                scope: toThreadScope(sidebarThreadId),
                tabLayouts: {
                    [layoutKey]: createSharedLayout({
                        'tab-1': {
                            id: 'tab-1',
                            kind: aiChatPaneId,
                            state: {
                                threadId,
                            },
                        },
                    }),
                },
                chats,
            }),
        );
    });

    it('does not archive from the new-thread draft scope even when absent from tabLayouts', () => {
        assert.isFalse(
            shouldArchiveChatOnTabClose({
                tabId: 'draft-tab',
                threadId,
                scope: newThreadScope,
                tabLayouts: {},
                chats,
            }),
        );
    });

    it('does not archive a stray chat belonging to a different sidebar thread', () => {
        assert.isFalse(
            shouldArchiveChatOnTabClose({
                tabId: 'stray-tab',
                threadId,
                scope: toThreadScope(otherSidebarThreadId),
                tabLayouts: {},
                chats,
            }),
        );
    });

    it('does not archive when another non-draft tab still shows the same chat', () => {
        const layoutKey = toPaneGroupKey({
            folder: '/repos/app',
            scope: toThreadScope(sidebarThreadId),
        });
        assert.isFalse(
            shouldArchiveChatOnTabClose({
                tabId: 'tab-1',
                threadId,
                scope: toThreadScope(sidebarThreadId),
                tabLayouts: {
                    [layoutKey]: createSharedLayout({
                        'tab-1': {
                            id: 'tab-1',
                            kind: aiChatPaneId,
                            state: {
                                threadId,
                            },
                        },
                        'tab-2': {
                            id: 'tab-2',
                            kind: aiChatPaneId,
                            state: {
                                threadId,
                            },
                        },
                    }),
                },
                chats,
            }),
        );
    });
});
