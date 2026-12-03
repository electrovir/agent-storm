import {aiChatPaneId, diffPaneId, type PaneTab} from '@agent-storm/common';
import {
    createTabLayout,
    findActiveTabId,
    listTabIds,
    toTabLayoutTemplate,
    type TabLayout,
} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    createThreadLayoutFromTemplate,
    defaultThreadLayoutKey,
    findThreadLayoutName,
    toGroupName,
    toGroupThreadLayoutKey,
} from './default-thread-layout.js';

const diffTab: PaneTab = {
    id: 'diff',
    kind: diffPaneId,
};

function listChatThreadIds(layout: Readonly<TabLayout>) {
    return listTabIds(layout)
        .map((tabId) => layout.tabs[tabId])
        .filter((tab) => tab?.kind === aiChatPaneId)
        .map((tab) => tab?.state?.threadId);
}

describe(createThreadLayoutFromTemplate.name, () => {
    it('points the first chat tab at the thread and shows it, leaving side chats empty', () => {
        const template = toTabLayoutTemplate(
            createTabLayout([
                [
                    diffTab,
                    {
                        id: 'chat',
                        kind: aiChatPaneId,
                        state: {
                            threadId: 'old-thread',
                        },
                    },
                ],
                [
                    {
                        id: 'side-chat',
                        kind: aiChatPaneId,
                        state: {
                            threadId: 'side-thread',
                        },
                    },
                ],
            ]),
        );
        const layout = createThreadLayoutFromTemplate({
            template,
            threadId: 'new-thread',
            layoutName: 'Build',
        });

        assert.strictEquals(layout.layoutName, 'Build');

        assert.deepEquals(listChatThreadIds(layout), [
            'new-thread',
            undefined,
        ]);
        assert.strictEquals(
            layout.tabs[findActiveTabId(layout) || '']?.state?.threadId,
            'new-thread',
        );
    });

    it('adds a chat tab to a template without one', () => {
        const layout = createThreadLayoutFromTemplate({
            template: toTabLayoutTemplate(
                createTabLayout([
                    [
                        diffTab,
                    ],
                ]),
            ),
            threadId: 'new-thread',
            layoutName: 'Build',
        });

        assert.deepEquals(listChatThreadIds(layout), [
            'new-thread',
        ]);
    });
});

describe(findThreadLayoutName.name, () => {
    const workGroup = '/repos/app.work';
    const quickGroup = '/repos/app.quick';

    function findFor(repoPath: string, templates: Readonly<Record<string, string>>) {
        return findThreadLayoutName({
            repoPath,
            readChoice(key) {
                return templates[key];
            },
        });
    }

    it("prefers the group's own default, else the shared one", () => {
        const templates = {
            [defaultThreadLayoutKey]: 'shared',
            [toGroupThreadLayoutKey(workGroup)]: 'work',
        };

        assert.strictEquals(findFor(workGroup, templates), 'work');
        assert.strictEquals(findFor(quickGroup, templates), 'shared');
    });

    it('finds nothing when neither is saved', () => {
        assert.isUndefined(findFor(workGroup, {}));
    });
});

describe(toGroupName.name, () => {
    it("names a group by its folder's name", () => {
        assert.strictEquals(toGroupName('/repos/app.work/'), 'app.work');
        assert.strictEquals(toGroupName(String.raw`C:\repos\app.quick`), 'app.quick');
    });
});
