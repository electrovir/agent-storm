import {aiChatPaneId, ManualReviewStatus, ThreadOrigin, threadTabNames} from '@agent-storm/common';
import {createTabLayout} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {getObjectTypedKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {isReviewBusy, upsertReviewThreadTab} from './pane-review.js';

const idleState = {
    review: {
        status: ManualReviewStatus.Started,
        isPending: false,
        lastUpdatedAt: 1,
    },
    verdictSentAt: undefined,
    isActionRunning: false,
    isReviewRunning: false,
} as const;

describe(isReviewBusy.name, () => {
    it('allows actions on an idle review', () => {
        assert.isFalse(isReviewBusy(idleState));
    });
    it('blocks actions while the server starts a review that has no recorded state yet', () => {
        assert.isTrue(
            isReviewBusy({
                ...idleState,
                review: undefined,
                isReviewRunning: true,
            }),
        );
    });
    it('blocks actions until a sent verdict changes the review', () => {
        assert.deepEquals(
            [
                1,
                0,
            ].map((verdictSentAt) => {
                return isReviewBusy({
                    ...idleState,
                    verdictSentAt,
                });
            }),
            [
                true,
                false,
            ],
        );
    });
    it('blocks actions while the review is pending or a local action runs', () => {
        assert.deepEquals(
            [
                isReviewBusy({
                    ...idleState,
                    review: {
                        ...idleState.review,
                        isPending: true,
                    },
                }),
                isReviewBusy({
                    ...idleState,
                    isActionRunning: true,
                }),
            ],
            [
                true,
                true,
            ],
        );
    });
});

describe(upsertReviewThreadTab.name, () => {
    it('adds a background Watch tab without stealing focus', () => {
        const initial = createTabLayout([
            [
                {
                    id: 'ai-chat:main',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'main',
                    },
                },
            ],
        ]);
        const updated = upsertReviewThreadTab(initial, {
            threadId: 'watch-1',
            origin: ThreadOrigin.Watch,
        });
        assert.deepEquals(getObjectTypedKeys(updated.tabs), [
            'ai-chat:main',
            'ai-chat:watch-1',
        ]);
        assert.strictEquals(
            updated.tabs['ai-chat:watch-1']?.name,
            threadTabNames[ThreadOrigin.Watch],
        );
        const activeGroup = updated.groups[updated.activeGroupId];
        assert.strictEquals(activeGroup?.activeTabId, 'ai-chat:main');
    });

    it('replaces an older Watch tab instead of adding a duplicate', () => {
        const initial = createTabLayout([
            [
                {
                    id: 'ai-chat:main',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'main',
                    },
                },
                {
                    id: 'ai-chat:watch-old',
                    kind: aiChatPaneId,
                    name: threadTabNames[ThreadOrigin.Watch],
                    state: {
                        threadId: 'watch-old',
                    },
                },
                {
                    id: 'ai-chat:review-1',
                    kind: aiChatPaneId,
                    name: threadTabNames[ThreadOrigin.Review],
                    state: {
                        threadId: 'review-1',
                    },
                },
            ],
        ]);
        const updated = upsertReviewThreadTab(initial, {
            threadId: 'watch-new',
            origin: ThreadOrigin.Watch,
        });
        assert.deepEquals(getObjectTypedKeys(updated.tabs), [
            'ai-chat:main',
            'ai-chat:review-1',
            'ai-chat:watch-new',
        ]);
        const activeGroup = updated.groups[updated.activeGroupId];
        assert.strictEquals(activeGroup?.activeTabId, 'ai-chat:main');
    });

    it('cleans up a duplicate Watch tab even when the current Watch tab already exists', () => {
        const initial = createTabLayout([
            [
                {
                    id: 'ai-chat:main',
                    kind: aiChatPaneId,
                    state: {
                        threadId: 'main',
                    },
                },
                {
                    id: 'ai-chat:watch-old',
                    kind: aiChatPaneId,
                    name: threadTabNames[ThreadOrigin.Watch],
                    state: {
                        threadId: 'watch-old',
                    },
                },
                {
                    id: 'ai-chat:watch-current',
                    kind: aiChatPaneId,
                    name: threadTabNames[ThreadOrigin.Watch],
                    state: {
                        threadId: 'watch-current',
                    },
                },
            ],
        ]);
        const updated = upsertReviewThreadTab(initial, {
            threadId: 'watch-current',
            origin: ThreadOrigin.Watch,
        });
        assert.deepEquals(getObjectTypedKeys(updated.tabs), [
            'ai-chat:main',
            'ai-chat:watch-current',
        ]);
    });
});
