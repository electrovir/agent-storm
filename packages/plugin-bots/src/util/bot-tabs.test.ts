import {aiChatPaneId, viewerPaneId, type PaneTab} from '@agent-storm/common';
import {createTabLayout, listGroupIds, type TabLayout} from '@agent-storm/core/frontend';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {botPaneId} from '../bots-api.js';
import {applyBotViewerFile, showBotThread, showBotViewerFile} from './bot-tabs.js';

const botTab: PaneTab = {
    id: botPaneId,
    kind: botPaneId,
};

function createViewerTab(path: string): PaneTab {
    return {
        id: `${viewerPaneId}:${path}`,
        kind: viewerPaneId,
        state: {
            path,
        },
    };
}

const oldReport = createViewerTab('/repos/example/old.html');
const otherFile = createViewerTab('/repos/example/notes.md');
const newReport = createViewerTab('/repos/example/new.html');
const newPath = '/repos/example/new.html';

function listColumns(layout: Readonly<TabLayout>) {
    return listGroupIds(layout).map((groupId) => layout.groups[groupId]?.tabIds);
}

/** Stands in for the saved layout of one pane group, which `updateTabLayout` replaces. */
function createUiLayoutFixture(initial: Readonly<TabLayout> | undefined) {
    const saved = {
        layout: initial,
    };
    return {
        saved,
        uiLayout: {
            getTabLayout() {
                return saved.layout;
            },
            updateTabLayout({
                update,
            }: Readonly<{
                update: (
                    current: Readonly<TabLayout> | undefined,
                ) => Readonly<TabLayout> | undefined;
            }>) {
                saved.layout = update(saved.layout);
            },
        },
    };
}

describe(applyBotViewerFile.name, () => {
    it('splits a right column off beside the Bot tab', () => {
        assert.deepEquals(
            listColumns(
                applyBotViewerFile(
                    createTabLayout([
                        [
                            botTab,
                        ],
                    ]),
                    {
                        path: newPath,
                        closePaths: [],
                    },
                ),
            ),
            [
                [
                    botTab.id,
                ],
                [
                    newReport.id,
                ],
            ],
        );
    });
    it('reuses an existing right column', () => {
        assert.deepEquals(
            listColumns(
                applyBotViewerFile(
                    createTabLayout([
                        [
                            botTab,
                        ],
                        [
                            otherFile,
                        ],
                    ]),
                    {
                        path: newPath,
                        closePaths: [],
                    },
                ),
            ),
            [
                [
                    botTab.id,
                ],
                [
                    otherFile.id,
                    newReport.id,
                ],
            ],
        );
    });
    it("opens the new tab in a closing tab's group", () => {
        assert.deepEquals(
            listColumns(
                applyBotViewerFile(
                    createTabLayout([
                        [
                            botTab,
                            oldReport,
                        ],
                        [
                            otherFile,
                        ],
                    ]),
                    {
                        path: newPath,
                        closePaths: [
                            assertWrap.isString(oldReport.state?.path),
                        ],
                    },
                ),
            ),
            [
                [
                    botTab.id,
                    newReport.id,
                ],
                [
                    otherFile.id,
                ],
            ],
        );
    });
    it('selects the tab already showing the file, even when its path is closing', () => {
        const layout = applyBotViewerFile(
            createTabLayout([
                [
                    botTab,
                    newReport,
                ],
            ]),
            {
                path: newPath,
                closePaths: [
                    newPath,
                ],
            },
        );

        assert.deepEquals(
            {
                columns: listColumns(layout),
                activeTabId:
                    layout.groups[assertWrap.isDefined(listGroupIds(layout)[0])]?.activeTabId,
            },
            {
                columns: [
                    [
                        botTab.id,
                        newReport.id,
                    ],
                ],
                activeTabId: newReport.id,
            },
        );
    });
});

describe(showBotViewerFile.name, () => {
    const target = {
        repoPath: '/repos/example',
        botId: 'example-bot',
        path: newPath,
        closePaths: [],
    };

    it('changes nothing while the pane group has no layout', () => {
        const {saved, uiLayout} = createUiLayoutFixture(undefined);

        assert.isFalse(
            showBotViewerFile({
                ...target,
                uiLayout,
            }),
        );
        assert.isUndefined(saved.layout);
    });
    it('opens the file in the saved layout', () => {
        const {saved, uiLayout} = createUiLayoutFixture(
            createTabLayout([
                [
                    botTab,
                ],
            ]),
        );

        assert.isTrue(
            showBotViewerFile({
                ...target,
                uiLayout,
            }),
        );
        assert.hasKey(assertWrap.isDefined(saved.layout).tabs, newReport.id);
    });
});

describe(showBotThread.name, () => {
    const target = {
        repoPath: '/repos/example',
        botId: 'example-bot',
    };
    const chatTabId = `${aiChatPaneId}:${target.botId}`;

    function readChat(layout: Readonly<TabLayout> | undefined) {
        const group = assertWrap.isDefined(layout?.groups[listGroupIds(layout)[0] || '']);
        return {
            activeTabId: group.activeTabId,
            threadId: layout?.tabs[chatTabId]?.state?.threadId,
        };
    }

    it('changes nothing while the pane group has no layout', () => {
        const {uiLayout} = createUiLayoutFixture(undefined);

        assert.isFalse(
            showBotThread({
                ...target,
                threadId: 'thread1',
                isShown: true,
                uiLayout,
            }),
        );
    });
    it('adds the chat in the background, then shows the next thread in the same tab', () => {
        const {saved, uiLayout} = createUiLayoutFixture(
            createTabLayout([
                [
                    botTab,
                ],
            ]),
        );
        function show(threadId: string, isShown: boolean) {
            showBotThread({
                ...target,
                threadId,
                isShown,
                uiLayout,
            });
            return readChat(saved.layout);
        }

        assert.deepEquals(
            [
                show('thread1', false),
                show('thread2', false),
                show('thread3', true),
            ],
            [
                {
                    activeTabId: botTab.id,
                    threadId: 'thread1',
                },
                {
                    activeTabId: botTab.id,
                    threadId: 'thread2',
                },
                {
                    activeTabId: chatTabId,
                    threadId: 'thread3',
                },
            ],
        );
    });
});
