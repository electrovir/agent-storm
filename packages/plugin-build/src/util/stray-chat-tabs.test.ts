import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {aiChatPaneId, ThreadOrigin, type ChatThreadId, type SidebarThreadId} from '../build-api.js';
import {findStrayChatTabIds} from './stray-chat-tabs.js';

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
        });

        assert.deepEquals(stray, [
            'tab-other-chat',
            'tab-foreign-watch',
            'tab-foreign-review',
        ]);
    });
});
