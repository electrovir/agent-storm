import {aiChatPaneId, diffPaneId, type PaneTab} from '@agent-storm/common';
import {createTabLayout} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findChatTab} from './viewer-placement.js';

const chatTab: PaneTab = {
    id: 'chat',
    kind: aiChatPaneId,
    state: {
        threadId: 'thread1',
    },
};

const diffTab: PaneTab = {
    id: 'diff',
    kind: diffPaneId,
};

describe(findChatTab.name, () => {
    it("finds the layout holding the thread's chat", () => {
        assert.deepEquals(
            findChatTab({
                tabLayouts: {
                    other: createTabLayout([
                        [
                            diffTab,
                        ],
                    ]),
                    mine: createTabLayout([
                        [
                            chatTab,
                        ],
                    ]),
                },
                threadId: 'thread1',
            }),
            {
                layoutKey: 'mine',
                tabId: chatTab.id,
            },
        );
    });
    it('prefers the preferred layout when several hold the chat', () => {
        assert.deepEquals(
            findChatTab({
                tabLayouts: {
                    previous: createTabLayout([
                        [
                            chatTab,
                        ],
                    ]),
                    current: createTabLayout([
                        [
                            chatTab,
                        ],
                    ]),
                },
                threadId: 'thread1',
                preferredLayoutKey: 'current',
            }),
            {
                layoutKey: 'current',
                tabId: chatTab.id,
            },
        );
    });
});
