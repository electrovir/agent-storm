import {aiChatPaneId, diffPaneId, type PaneTab} from '@agent-storm/common';
import {
    createTabLayout,
    findActiveTabId,
    listTabIds,
    ThreadLayoutMode,
    toTabLayoutTemplate,
    toThreadLayoutChoiceKey,
    type TabLayout,
} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    createThreadLayoutFromTemplate,
    findThreadLayoutName,
    isDraftDefaultChanged,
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

    function findFor(
        repoPath: string,
        templates: Readonly<Record<string, string>>,
        mode = ThreadLayoutMode.Build,
    ) {
        return findThreadLayoutName({
            repoPath,
            mode,
            readChoice(key) {
                return templates[key];
            },
        });
    }

    it("prefers the group's own default, else the shared one", () => {
        const templates = {
            [toThreadLayoutChoiceKey({
                mode: ThreadLayoutMode.Build,
            })]: 'shared',
            [toThreadLayoutChoiceKey({
                mode: ThreadLayoutMode.Build,
                folder: workGroup,
            })]: 'work',
            [toThreadLayoutChoiceKey({
                mode: ThreadLayoutMode.Review,
            })]: 'review',
        };

        assert.strictEquals(findFor(workGroup, templates), 'work');
        assert.strictEquals(findFor(quickGroup, templates), 'shared');
        assert.strictEquals(findFor(workGroup, templates, ThreadLayoutMode.Review), 'review');
    });

    it('finds nothing when neither is saved', () => {
        assert.isUndefined(findFor(workGroup, {}));
    });
});

describe(isDraftDefaultChanged.name, () => {
    const folder = '/repos/app.work';
    const template = toTabLayoutTemplate(
        createTabLayout([
            [
                diffTab,
            ],
        ]),
    );
    const otherTemplate = toTabLayoutTemplate(
        createTabLayout([
            [
                diffTab,
            ],
            [
                {
                    id: 'files',
                    kind: 'files',
                },
            ],
        ]),
    );
    const noDefault = {
        namedTabLayouts: {
            Build: template,
        },
        tabLayoutChoices: {},
    };
    const buildForFolder = {
        namedTabLayouts: {
            Build: template,
        },
        tabLayoutChoices: {
            [toThreadLayoutChoiceKey({
                mode: ThreadLayoutMode.Build,
                folder,
            })]: 'Build',
        },
    };

    it('restarts a draft that still shows the old default', () => {
        assert.isTrue(
            isDraftDefaultChanged({
                previous: noDefault,
                next: buildForFolder,
                folder,
                mode: ThreadLayoutMode.Build,
                draftLayoutName: undefined,
            }),
        );
    });

    it('keeps a draft the user set to another layout', () => {
        assert.isFalse(
            isDraftDefaultChanged({
                previous: noDefault,
                next: buildForFolder,
                folder,
                mode: ThreadLayoutMode.Build,
                draftLayoutName: 'Review',
            }),
        );
    });

    it("restarts a draft whose default's saved tabs changed", () => {
        assert.isTrue(
            isDraftDefaultChanged({
                previous: buildForFolder,
                next: {
                    ...buildForFolder,
                    namedTabLayouts: {
                        Build: otherTemplate,
                    },
                },
                folder,
                mode: ThreadLayoutMode.Build,
                draftLayoutName: 'Build',
            }),
        );
    });

    it('keeps a draft whose default stayed the same', () => {
        assert.isFalse(
            isDraftDefaultChanged({
                previous: buildForFolder,
                next: {
                    ...buildForFolder,
                    namedTabLayouts: {
                        ...buildForFolder.namedTabLayouts,
                        Review: otherTemplate,
                    },
                },
                folder,
                mode: ThreadLayoutMode.Build,
                draftLayoutName: 'Build',
            }),
        );
    });
});
