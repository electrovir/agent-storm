// cspell:words seconddone
import {assert, assertWrap} from '@augment-vir/assert';
import {createArray, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    AiProvider,
    RuntimeMode,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadOrigin,
    ThreadStatus,
    type ChatThreadId,
    type SidebarThread,
    type SidebarThreadId,
    type Thread,
    type ThreadItem,
} from '../build-api.js';
import {
    applyItemDelta,
    buildTimeline,
    findLastLiveTimelineItem,
    findPathName,
    findTurnTimings,
    groupThreadsByRepo,
    readComposerSummary,
    readMinimapTurns,
    readTimelineImagePaths,
    summarizeWork,
    TimelineEntryKind,
    upsertItems,
    upsertThread,
} from './thread-timeline.js';

describe(findPathName.name, () => {
    it('keeps roots and extracts the final segment with or without trailing separators', () => {
        assert.deepEquals(
            [
                '',
                '/',
                '///',
                'project',
                '/repos//project/',
                '/repos/project.test#draft//',
            ].map(findPathName),
            [
                '',
                '/',
                '///',
                'project',
                'project',
                'project.test#draft',
            ],
        );
    });
});

function createThread(
    overrides: Readonly<Partial<Omit<Thread, 'id'> & SelectFrom<SidebarThread, {id: true}>>>,
): Omit<Thread, 'id' | 'sidebarThreadId'> & SelectFrom<SidebarThread, {id: true}> {
    return {
        id: 'thread' satisfies string as SidebarThreadId,
        repoPath: '/repos/app',
        cwd: '/repos/app',
        worktreeBranch: null,
        provider: AiProvider.Claude,
        model: '',
        isUltracodeEnabled: false,
        runtimeMode: RuntimeMode.FullAccess,
        title: 'Thread',
        status: ThreadStatus.Idle,
        hasUnreadReply: false,
        isPriority: false,
        isAskingQuestion: false,
        backgroundTaskCount: 0,
        origin: ThreadOrigin.User,
        userMessageCount: 0,
        lastUserMessageAt: 0,
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    };
}

function createItem(overrides: Readonly<Partial<ThreadItem>>): ThreadItem {
    return {
        id: 'item',
        threadId: 'thread' satisfies string as ChatThreadId,
        turnId: 'turn',
        kind: ThreadItemKind.Command,
        status: ThreadItemStatus.Completed,
        title: '',
        text: '',
        imagePaths: [],
        order: 0,
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    };
}

describe(groupThreadsByRepo.name, () => {
    it('orders threads by latest activity and appends unlisted repos', () => {
        const groups = groupThreadsByRepo({
            repos: [
                {
                    path: '/repos/empty',
                    name: 'empty',
                },
                {
                    path: '/repos/app',
                    name: 'app',
                },
            ],
            threads: [
                createThread({
                    id: 'old' satisfies string as SidebarThreadId,
                    updatedAt: 1,
                }),
                createThread({
                    id: 'new' satisfies string as SidebarThreadId,
                    updatedAt: 3,
                }),
                createThread({
                    id: 'other' satisfies string as SidebarThreadId,
                    repoPath: '/repos/gone',
                    updatedAt: 2,
                }),
            ],
        });

        assert.deepEquals(
            groups.map((group) => {
                return {
                    name: group.repo.name,
                    threadIds: group.threads.map((thread) => thread.id),
                    latestThreadUpdate: group.latestThreadUpdate,
                };
            }),
            [
                {
                    name: 'empty',
                    threadIds: [],
                    latestThreadUpdate: 0,
                },
                {
                    name: 'app',
                    threadIds: [
                        'new' satisfies string as SidebarThreadId,
                        'old' satisfies string as SidebarThreadId,
                    ],
                    latestThreadUpdate: 3,
                },
                {
                    name: 'gone',
                    threadIds: [
                        'other' satisfies string as SidebarThreadId,
                    ],
                    latestThreadUpdate: 2,
                },
            ],
        );
    });

    it('gives duplicate repo entries independent sorted thread lists', () => {
        const threads = [
            createThread({
                id: 'older' satisfies string as SidebarThreadId,
                updatedAt: 1,
            }),
            createThread({
                id: 'newer' satisfies string as SidebarThreadId,
                updatedAt: 2,
            }),
        ];
        const groups = groupThreadsByRepo({
            repos: [
                {
                    path: '/repos/app',
                    name: 'First',
                },
                {
                    path: '/repos/app',
                    name: 'Second',
                },
            ],
            threads,
        });
        assert.isLengthExactly(groups, 2);
        assert.notStrictEquals(groups[0].threads, groups[1].threads);
        assert.deepEquals(
            groups.map(({threads: groupThreads}) => groupThreads.map(({id}) => id)),
            [
                [
                    'newer' satisfies string as SidebarThreadId,
                    'older' satisfies string as SidebarThreadId,
                ],
                [
                    'newer' satisfies string as SidebarThreadId,
                    'older' satisfies string as SidebarThreadId,
                ],
            ],
        );
    });

    it('groups threads with a blank repo path once', () => {
        const threads = [
            createThread({
                id: 'first' satisfies string as SidebarThreadId,
                repoPath: '',
            }),
            createThread({
                id: 'second' satisfies string as SidebarThreadId,
                repoPath: '',
            }),
        ];
        assert.deepEquals(
            groupThreadsByRepo({
                repos: [],
                threads,
            }),
            [
                {
                    repo: {
                        path: '',
                        name: '',
                    },
                    threads,
                    latestThreadUpdate: 0,
                },
            ],
        );
    });
});

describe(upsertThread.name, () => {
    it('replaces each occurrence of a known thread and prepends a new one', () => {
        const threads = [
            createThread({
                id: 'a' satisfies string as SidebarThreadId,
            }),
            createThread({
                id: 'c' satisfies string as SidebarThreadId,
            }),
            createThread({
                id: 'a' satisfies string as SidebarThreadId,
            }),
        ];

        assert.deepEquals(
            upsertThread(
                upsertThread(
                    threads,
                    createThread({
                        id: 'a' satisfies string as SidebarThreadId,
                        title: 'Renamed',
                    }),
                ),
                createThread({
                    id: 'b' satisfies string as SidebarThreadId,
                }),
            ).map((thread) => thread.id + thread.title),
            [
                'bThread',
                'aRenamed',
                'cThread',
                'aRenamed',
            ],
        );
    });
});

describe(upsertItems.name, () => {
    it('replaces changed items and keeps timeline order', () => {
        const merged = upsertItems({
            items: [
                createItem({
                    id: 'first',
                    order: 1,
                }),
                createItem({
                    id: 'second',
                    order: 2,
                }),
            ],
            changedItems: [
                createItem({
                    id: 'zeroth',
                    order: 0,
                }),
                createItem({
                    id: 'second',
                    order: 2,
                    text: 'done',
                }),
            ],
        });

        assert.deepEquals(
            merged.map((item) => item.id + item.text),
            [
                'zeroth',
                'first',
                'seconddone',
            ],
        );
    });

    it('replaces the last saved item without scanning earlier IDs', () => {
        const reads = {
            ids: 0,
        };
        const earlier = new Proxy(
            createItem({
                id: 'earlier',
                order: 1,
            }),
            {
                get(target, key, receiver) {
                    if (key === 'id') {
                        reads.ids++;
                    }
                    return Reflect.get(target, key, receiver);
                },
            },
        );
        const prompt = createItem({
            id: 'prompt',
            kind: ThreadItemKind.UserMessage,
            order: 2,
            text: 'Request.',
        });
        const items = upsertItems({
            items: [earlier],
            changedItems: [prompt],
        });
        const streamed = applyItemDelta(items, {
            itemId: prompt.id,
            delta: ' More text.',
        }).items;
        readComposerSummary(streamed);
        const readsBeforeSave = reads.ids;
        const replacement = {
            ...prompt,
            kind: ThreadItemKind.Command,
            order: 0,
        };
        const saved = upsertItems({
            items: streamed,
            changedItems: [replacement],
        });

        assert.strictEquals(reads.ids, readsBeforeSave);
        assert.deepEquals(
            {
                items: saved,
                history: readComposerSummary(saved).history,
            },
            {
                items: [
                    replacement,
                    earlier,
                ],
                history: [],
            },
        );
    });

    it('sorts again when an item receives a valid order', () => {
        const items = upsertItems({
            items: [],
            changedItems: [
                3,
                NaN,
                1,
                4,
            ].map((order, index) => {
                return createItem({
                    id: `item-${index}`,
                    order,
                });
            }),
        });
        assert.deepEquals(
            upsertItems({
                items,
                changedItems: [
                    createItem({
                        id: 'item-1',
                        order: 5,
                    }),
                ],
            }).map(({order}) => order),
            [
                1,
                3,
                4,
                5,
            ],
        );
    });

    it('reuses timeline order after sorting a replacement for an older item', () => {
        const reads = {
            firstOrder: 0,
        };
        const first = new Proxy(
            createItem({
                id: 'first',
                order: 1,
            }),
            {
                get(target, key, receiver) {
                    if (key === 'order') {
                        reads.firstOrder++;
                    }
                    return Reflect.get(target, key, receiver);
                },
            },
        );
        const second = createItem({
            id: 'second',
            order: 2,
        });
        const third = createItem({
            id: 'third',
            order: 3,
        });
        const items = upsertItems({
            items: [],
            changedItems: [
                first,
                second,
                third,
            ],
        });
        const updated = {
            ...second,
            text: 'Updated output.',
        };
        const reordered = upsertItems({
            items,
            changedItems: [
                updated,
            ],
        });
        const fourth = createItem({
            id: 'fourth',
            order: 4,
        });
        const readsBeforeAppend = reads.firstOrder;
        const appended = upsertItems({
            items: reordered,
            changedItems: [
                fourth,
            ],
        });

        assert.strictEquals(reads.firstOrder, readsBeforeAppend);
        assert.deepEquals(appended, [
            first,
            updated,
            third,
            fourth,
        ]);
    });
});

describe(readComposerSummary.name, () => {
    it('reuses composer history and minimap turns through tool changes', () => {
        const tool = createItem({
            id: 'first-tool',
            kind: ThreadItemKind.ToolCall,
            order: 2,
        });
        const items = [
            createItem({
                id: 'prompt',
                kind: ThreadItemKind.UserMessage,
                order: 1,
                text: 'First request.',
            }),
            tool,
            createItem({
                id: 'reply',
                kind: ThreadItemKind.AssistantMessage,
                order: 3,
            }),
        ];
        const summary = readComposerSummary(items);
        const turns = readMinimapTurns(items);
        const added = upsertItems({
            items,
            changedItems: [
                {
                    ...tool,
                    id: 'next-tool',
                    order: 4,
                },
            ],
        });
        const replaced = upsertItems({
            items: added,
            changedItems: [
                {
                    ...tool,
                    text: 'Updated output.',
                },
            ],
        });
        assert.strictEquals(readComposerSummary(added), summary);
        assert.strictEquals(readComposerSummary(replaced), summary);
        assert.strictEquals(readMinimapTurns(added), turns);
        assert.strictEquals(readMinimapTurns(replaced), turns);
    });

    it('rebuilds history after a reorder or replacement of a contributing item', () => {
        const earlier = createItem({
            id: 'earlier',
            kind: ThreadItemKind.UserMessage,
            order: 1,
            text: 'Earlier request.',
        });
        const later = {
            ...earlier,
            id: 'later',
            order: 3,
            text: 'Later request.',
        };
        const reply = createItem({
            id: 'reply',
            kind: ThreadItemKind.AssistantMessage,
            order: 2,
        });
        const items = [
            later,
            earlier,
            reply,
        ];
        readComposerSummary(items);
        readMinimapTurns(items);
        const sorted = upsertItems({
            items,
            changedItems: [
                createItem({
                    id: 'tool',
                    kind: ThreadItemKind.ToolCall,
                    order: 4,
                }),
            ],
        });
        const replaced = upsertItems({
            items: sorted,
            changedItems: [
                earlier,
                reply,
            ].map((item) => {
                return {
                    ...item,
                    kind: ThreadItemKind.ToolCall,
                };
            }),
        });
        assert.deepEquals(
            [
                sorted,
                replaced,
            ].map(readComposerSummary),
            [
                {
                    history: [
                        'Earlier request.',
                        'Later request.',
                    ],
                    hasReply: true,
                },
                {
                    history: ['Later request.'],
                    hasReply: false,
                },
            ],
        );
        assert.deepEquals(
            [
                sorted,
                replaced,
            ].map((timeline) => readMinimapTurns(timeline).map(({id}) => id)),
            [
                [
                    'earlier',
                    'later',
                ],
                ['later'],
            ],
        );
    });
});

describe(applyItemDelta.name, () => {
    it('keeps the previous command lookup through a delta to the last item', () => {
        const command = createItem({
            id: 'command',
            text: 'start',
        });
        const reply = createItem({
            id: 'reply',
            kind: ThreadItemKind.AssistantMessage,
            text: 'hello',
        });
        const firstDelta = applyItemDelta(
            [
                command,
                reply,
            ],
            {
                itemId: command.id,
                delta: ' next',
            },
        );
        const secondDelta = applyItemDelta(firstDelta.items, {
            itemId: reply.id,
            delta: ' world',
        });
        Object.assign(secondDelta.items, {
            findLastIndex() {
                throw new Error('Searched the timeline again.');
            },
        });
        const lastDelta = applyItemDelta(secondDelta.items, {
            itemId: command.id,
            delta: ' done',
        });
        assert.deepEquals(
            lastDelta.items.map(({text}) => text),
            [
                'start next done',
                'hello world',
            ],
        );
    });

    it('appends to the matching item only', () => {
        assert.deepEquals(
            applyItemDelta(
                [
                    createItem({
                        id: 'a',
                        text: 'Hel',
                    }),
                    createItem({
                        id: 'b',
                        text: 'x',
                    }),
                ],
                {
                    itemId: 'a',
                    delta: 'lo',
                },
            ).items.map((item) => item.text),
            [
                'Hello',
                'x',
            ],
        );
    });

    it('keeps the current item list when the streamed item is missing', () => {
        const items = [
            createItem({
                id: 'existing',
            }),
        ];
        assert.strictEquals(
            applyItemDelta(items, {
                itemId: 'missing',
                delta: 'text',
            }).items,
            items,
        );
    });
});

describe(buildTimeline.name, () => {
    it('folds consecutive work items into one entry', () => {
        const timeline = buildTimeline([
            createItem({
                id: 'ask',
                kind: ThreadItemKind.UserMessage,
            }),
            createItem({
                id: 'think',
                kind: ThreadItemKind.Reasoning,
            }),
            createItem({
                id: 'run',
                kind: ThreadItemKind.Command,
            }),
            createItem({
                id: 'answer',
                kind: ThreadItemKind.AssistantMessage,
            }),
            createItem({
                id: 'edit',
                kind: ThreadItemKind.FileChange,
            }),
        ]);

        assert.deepEquals(
            timeline.map((entry) => {
                return {
                    kind: entry.kind,
                    key: entry.key,
                    itemCount: entry.items.length,
                };
            }),
            [
                {
                    kind: TimelineEntryKind.UserMessage,
                    key: 'ask',
                    itemCount: 1,
                },
                {
                    kind: TimelineEntryKind.Work,
                    key: 'think',
                    itemCount: 2,
                },
                {
                    kind: TimelineEntryKind.AssistantMessage,
                    key: 'answer',
                    itemCount: 1,
                },
                {
                    kind: TimelineEntryKind.Work,
                    key: 'edit',
                    itemCount: 1,
                },
            ],
        );
    });

    it('reuses a work row with the same gap and rebuilds it when the gap fills or returns', () => {
        const first = createItem({
            id: 'first',
        });
        const second = createItem({
            id: 'second',
        });
        const reply = createItem({
            id: 'reply',
            kind: ThreadItemKind.AssistantMessage,
        });
        const items = [
            first,
            second,
        ].concat(new Array<ThreadItem>(1), reply);
        const initial = assertWrap.isDefined(buildTimeline(items)[0]);
        assert.strictEquals(buildTimeline(items.slice())[0], initial);

        const replacement = createItem({
            id: 'replacement',
        });
        const filled = assertWrap.isDefined(buildTimeline(items.with(2, replacement))[0]);
        assert.deepEquals(filled.items, [
            first,
            second,
            replacement,
        ]);
        assert.isFalse(2 in assertWrap.isDefined(buildTimeline(items.slice())[0]).items);
    });

    it('reuses row groupings when text streams into older rows', () => {
        const reads = {
            kind: 0,
        };
        const items = [
            new Proxy(
                createItem({
                    id: 'think',
                    kind: ThreadItemKind.Reasoning,
                }),
                {
                    get(target, key, receiver) {
                        if (key === 'kind') {
                            reads.kind++;
                        }
                        return Reflect.get(target, key, receiver);
                    },
                },
            ),
            createItem({
                id: 'run',
                text: 'Running',
            }),
            createItem({
                id: 'reply',
                kind: ThreadItemKind.AssistantMessage,
            }),
            createItem({
                id: 'notice',
                kind: ThreadItemKind.Notice,
            }),
        ];
        const original = buildTimeline(items);
        const afterReplyDelta = buildTimeline(
            applyItemDelta(items, {
                itemId: 'reply',
                delta: 'Answer',
            }).items,
        );
        const afterWorkDelta = buildTimeline(
            applyItemDelta(items, {
                itemId: 'run',
                delta: ' checks',
            }).items,
        );
        assert.strictEquals(afterReplyDelta[0], assertWrap.isDefined(original[0]));
        assert.strictEquals(afterWorkDelta[1], assertWrap.isDefined(original[1]));
        assert.strictEquals(reads.kind, 1);
        assert.deepEquals(
            {
                work: afterWorkDelta[0]?.items.map(({text}) => text),
                reply: afterReplyDelta[1]?.items[0]?.text,
            },
            {
                work: [
                    '',
                    'Running checks',
                ],
                reply: 'Answer',
            },
        );
    });

    it('reuses row groupings when two items in one work log stream before rendering', () => {
        let promptKindReads = 0;
        const items = [
            {
                ...createItem({
                    id: 'prompt',
                }),
                get kind() {
                    promptKindReads++;
                    return ThreadItemKind.UserMessage;
                },
            },
            createItem({
                id: 'thinking',
                kind: ThreadItemKind.Reasoning,
            }),
            createItem({
                id: 'running',
            }),
        ];
        const previous = buildTimeline(items);
        const afterThinking = applyItemDelta(items, {
            itemId: 'thinking',
            delta: 'Reviewing the change.',
        }).items;
        const afterRunning = applyItemDelta(afterThinking, {
            itemId: 'running',
            delta: 'Running checks.',
        }).items;
        const timeline = buildTimeline(afterRunning);
        assert.strictEquals(promptKindReads, 1);
        assert.strictEquals(timeline[0], assertWrap.isDefined(previous[0]));
        assert.deepEquals(
            timeline[1]?.items.map(({text}) => text),
            [
                'Reviewing the change.',
                'Running checks.',
            ],
        );
    });
    it('reuses earlier rows when the final work item is saved', () => {
        const reads = {
            promptKind: 0,
        };
        const command = createItem({
            id: 'command',
            order: 2,
            text: 'Running',
        });
        const tool = createItem({
            id: 'tool',
            order: 3,
            kind: ThreadItemKind.ToolCall,
            status: ThreadItemStatus.InProgress,
            imagePaths: [
                '/work/old.png',
            ],
        });
        const items = upsertItems({
            items: [],
            changedItems: [
                {
                    ...createItem({
                        id: 'prompt',
                        order: 1,
                    }),
                    get kind() {
                        reads.promptKind++;
                        return ThreadItemKind.UserMessage;
                    },
                },
                command,
                tool,
            ],
        });
        const initial = buildTimeline(items);
        const work = assertWrap.isDefined(initial[1]);
        readTimelineImagePaths(work.items);
        findLastLiveTimelineItem(work.items);
        summarizeWork(work.items);

        const streamed = applyItemDelta(items, {
            itemId: command.id,
            delta: ' checks',
        });
        const saved = buildTimeline(
            upsertItems({
                items: streamed.items,
                changedItems: [
                    {
                        ...tool,
                        kind: ThreadItemKind.FileChange,
                        status: ThreadItemStatus.Completed,
                        imagePaths: [
                            '/work/new.png',
                        ],
                    },
                ],
            }),
        );
        const savedWork = assertWrap.isDefined(saved[1]);
        assert.strictEquals(saved[0], assertWrap.isDefined(initial[0]));
        assert.deepEquals(
            {
                promptKindReads: reads.promptKind,
                commandText: savedWork.items[0]?.text,
                images: readTimelineImagePaths(savedWork.items),
                liveItem: findLastLiveTimelineItem(savedWork.items),
                summary: summarizeWork(savedWork.items),
            },
            {
                promptKindReads: 1,
                commandText: 'Running checks',
                images: [
                    '/work/new.png',
                ],
                liveItem: undefined,
                summary: 'Ran 1 command, Changed 1 file',
            },
        );
    });

    it('reuses earlier rows when a new item extends the final work log', () => {
        const reads = {
            promptKind: 0,
        };
        const items = upsertItems({
            items: [],
            changedItems: [
                {
                    ...createItem({
                        id: 'prompt',
                        order: 1,
                    }),
                    get kind() {
                        reads.promptKind++;
                        return ThreadItemKind.UserMessage;
                    },
                },
                createItem({
                    id: 'command',
                    order: 2,
                    text: 'Running',
                }),
            ],
        });
        const previous = buildTimeline(items);
        const work = assertWrap.isDefined(previous[1]);
        readTimelineImagePaths(work.items);
        findLastLiveTimelineItem(work.items);

        const appended = upsertItems({
            items,
            changedItems: [
                createItem({
                    id: 'tool',
                    order: 3,
                    kind: ThreadItemKind.ToolCall,
                    status: ThreadItemStatus.InProgress,
                    imagePaths: [
                        '/work/new.png',
                    ],
                }),
            ],
        });
        const streamed = applyItemDelta(appended, {
            itemId: 'command',
            delta: ' checks',
        });
        const timeline = buildTimeline(streamed.items);
        const updatedWork = assertWrap.isDefined(timeline[1]);
        assert.strictEquals(timeline[0], assertWrap.isDefined(previous[0]));
        assert.deepEquals(
            {
                promptKindReads: reads.promptKind,
                commandText: updatedWork.items[0]?.text,
                images: readTimelineImagePaths(updatedWork.items),
                liveItemId: findLastLiveTimelineItem(updatedWork.items)?.id,
                summary: summarizeWork(updatedWork.items),
            },
            {
                promptKindReads: 1,
                commandText: 'Running checks',
                images: [
                    '/work/new.png',
                ],
                liveItemId: 'tool',
                summary: 'Ran 1 command, Used 1 tool',
            },
        );
    });

    it('rebuilds every row when two rows stream before rendering', () => {
        const items = [
            createItem({
                id: 'running',
            }),
            createItem({
                id: 'reply',
                kind: ThreadItemKind.AssistantMessage,
            }),
        ];
        buildTimeline(items);
        const afterWork = applyItemDelta(items, {
            itemId: 'running',
            delta: 'Running checks.',
        }).items;
        const afterReply = applyItemDelta(afterWork, {
            itemId: 'reply',
            delta: 'Answer',
        }).items;
        assert.deepEquals(
            buildTimeline(afterReply).map((entry) => entry.items[0]?.text),
            [
                'Running checks.',
                'Answer',
            ],
        );
    });
});

describe(findLastLiveTimelineItem.name, () => {
    it('reads the streamed item at the cached position and refreshes after a status change', () => {
        const running = createItem({
            id: 'running',
            status: ThreadItemStatus.InProgress,
            text: 'Running',
        });
        const items = [
            running,
            createItem({
                id: 'completed',
                order: 1,
            }),
        ];
        const [original] = buildTimeline(items);
        assert.strictEquals(
            findLastLiveTimelineItem(assertWrap.isDefined(original).items),
            running,
        );

        const streamed = applyItemDelta(items, {
            itemId: running.id,
            delta: ' checks',
        });
        const [afterDelta] = buildTimeline(streamed.items);
        assert.deepEquals(findLastLiveTimelineItem(assertWrap.isDefined(afterDelta).items), {
            ...running,
            text: 'Running checks',
        });

        const [afterSave] = buildTimeline(
            upsertItems({
                items: streamed.items,
                changedItems: [
                    {
                        ...running,
                        status: ThreadItemStatus.Completed,
                    },
                ],
            }),
        );
        assert.isUndefined(findLastLiveTimelineItem(assertWrap.isDefined(afterSave).items));
    });
});

describe(readTimelineImagePaths.name, () => {
    it('keeps work log images across text deltas and refreshes them after an item save', () => {
        const command = createItem({
            id: 'command',
            imagePaths: [
                '/work/before.png',
            ],
        });
        const items = [
            command,
            createItem({
                id: 'tool',
                kind: ThreadItemKind.ToolCall,
                order: 1,
                imagePaths: [
                    '/work/after.png',
                ],
            }),
        ];
        const original = assertWrap.isDefined(buildTimeline(items)[0]);
        const originalPaths = readTimelineImagePaths(original.items);
        const streamed = applyItemDelta(items, {
            itemId: command.id,
            delta: 'Done.',
        });
        const afterDelta = assertWrap.isDefined(buildTimeline(streamed.items)[0]);
        assert.strictEquals(readTimelineImagePaths(afterDelta.items), originalPaths);

        const saved = upsertItems({
            items: streamed.items,
            changedItems: [
                {
                    ...command,
                    imagePaths: [
                        '/work/replacement.png',
                    ],
                },
            ],
        });
        const afterSave = assertWrap.isDefined(buildTimeline(saved)[0]);
        assert.deepEquals(readTimelineImagePaths(afterSave.items), [
            '/work/replacement.png',
            '/work/after.png',
        ]);
    });
});

describe(summarizeWork.name, () => {
    it('names the first two kinds of work and counts the remaining kinds with labels', () => {
        assert.strictEquals(
            summarizeWork([
                createItem({
                    kind: ThreadItemKind.Notice,
                }),
                createItem({
                    kind: ThreadItemKind.Command,
                }),
                createItem({
                    kind: ThreadItemKind.ShellCommand,
                }),
                createItem({
                    kind: ThreadItemKind.FileChange,
                }),
                createItem({
                    kind: ThreadItemKind.Command,
                }),
                createItem({
                    kind: ThreadItemKind.Reasoning,
                }),
                createItem({
                    kind: ThreadItemKind.ToolCall,
                }),
            ]),
            'Ran 2 commands, Changed 1 file +2 more',
        );
    });
    it('counts repeated reasoning', () => {
        assert.strictEquals(
            summarizeWork([
                createItem({
                    kind: ThreadItemKind.Reasoning,
                }),
                createItem({
                    kind: ThreadItemKind.Reasoning,
                }),
            ]),
            'Thought ×2',
        );
    });
});

describe(findTurnTimings.name, () => {
    const items = [
        createItem({
            id: 'first-message',
            turnId: 'first',
            kind: ThreadItemKind.UserMessage,
            createdAt: 1000,
            updatedAt: 1000,
        }),
        createItem({
            id: 'first-command',
            turnId: 'first',
            createdAt: 2000,
            updatedAt: 9000,
        }),
        createItem({
            id: 'first-reply',
            turnId: 'first',
            kind: ThreadItemKind.AssistantMessage,
            createdAt: 3000,
            updatedAt: 4000,
        }),
        createItem({
            id: 'second-message',
            turnId: 'second',
            kind: ThreadItemKind.UserMessage,
            createdAt: 20_000,
            updatedAt: 20_000,
        }),
        createItem({
            id: 'second-reply',
            turnId: 'second',
            kind: ThreadItemKind.AssistantMessage,
            createdAt: 21_000,
            updatedAt: 25_000,
        }),
    ];

    it("times each turn from its first item to its latest change, under the turn's last item", () => {
        assert.deepEquals(
            findTurnTimings({
                items,
                isLatestTurnOpen: false,
            }),
            {
                'first-reply': {
                    startedAt: 1000,
                    endedAt: 9000,
                },
                'second-reply': {
                    startedAt: 20_000,
                    endedAt: 25_000,
                },
            },
        );
    });

    it('times a large finished turn', () => {
        const middleItem = createItem({
            createdAt: 2000,
            updatedAt: 9000,
        });
        assert.deepEquals(
            findTurnTimings({
                items: [
                    createItem({
                        id: 'first',
                        createdAt: 1000,
                        updatedAt: 1000,
                    }),
                    ...createArray(200_000, () => middleItem),
                    createItem({
                        id: 'last',
                        createdAt: 3000,
                        updatedAt: 4000,
                    }),
                ],
                isLatestTurnOpen: false,
            }),
            {
                last: {
                    startedAt: 1000,
                    endedAt: 9000,
                },
            },
        );
    });

    it('reuses timings for streamed text and reads saved timestamps again', () => {
        const lastItem = assertWrap.isDefined(items.at(-1));
        const timings = findTurnTimings({
            items,
            isLatestTurnOpen: false,
        });
        const streamed = applyItemDelta(items, {
            itemId: lastItem.id,
            delta: 'More of the reply.',
        });
        assert.strictEquals(
            findTurnTimings({
                items: streamed.items,
                isLatestTurnOpen: false,
            }),
            timings,
        );

        const updatedAt = 30_000;
        const saved = upsertItems({
            items: streamed.items,
            changedItems: [
                {
                    ...lastItem,
                    updatedAt,
                },
            ],
        });
        assert.strictEquals(
            findTurnTimings({
                items: saved,
                isLatestTurnOpen: false,
            })[lastItem.id]?.endedAt,
            updatedAt,
        );
    });

    it('reuses finished-turn timings for saves in the same open turn', () => {
        const orderedItems = upsertItems({
            items: [],
            changedItems: items,
        });
        buildTimeline(orderedItems);
        const lastItem = assertWrap.isDefined(orderedItems.at(-1));
        const priorTimings = findTurnTimings({
            items: orderedItems,
            isLatestTurnOpen: true,
        });
        findTurnTimings({
            items: orderedItems,
            isLatestTurnOpen: false,
        });

        const savedItem = {
            ...lastItem,
            updatedAt: 30_000,
        };
        const saved = upsertItems({
            items: orderedItems,
            changedItems: [
                savedItem,
            ],
        });
        assert.strictEquals(
            findTurnTimings({
                items: saved,
                isLatestTurnOpen: true,
            }),
            priorTimings,
        );
        assert.strictEquals(
            findTurnTimings({
                items: saved,
                isLatestTurnOpen: false,
            })[lastItem.id]?.endedAt,
            savedItem.updatedAt,
        );

        const reassigned = upsertItems({
            items: saved,
            changedItems: [
                {
                    ...savedItem,
                    turnId: 'first',
                },
            ],
        });
        assert.deepEquals(
            findTurnTimings({
                items: reassigned,
                isLatestTurnOpen: true,
            }),
            {
                'second-message': {
                    startedAt: 20_000,
                    endedAt: 20_000,
                },
            },
        );
    });

    it('keeps finished-turn timings when work is appended to the open turn', () => {
        const firstCommand = createItem({
            id: 'second-command',
            turnId: 'second',
            createdAt: 26_000,
            updatedAt: 27_000,
        });
        const orderedItems = upsertItems({
            items,
            changedItems: [
                firstCommand,
            ],
        });
        buildTimeline(orderedItems);
        const finishedTimings = findTurnTimings({
            items: orderedItems,
            isLatestTurnOpen: true,
        });
        const appendedCommand = {
            ...firstCommand,
            id: 'final-command',
            updatedAt: 30_000,
        };
        const appended = upsertItems({
            items: orderedItems,
            changedItems: [
                appendedCommand,
            ],
        });

        assert.strictEquals(
            findTurnTimings({
                items: appended,
                isLatestTurnOpen: true,
            }),
            finishedTimings,
        );
        assert.deepEquals(
            findTurnTimings({
                items: appended,
                isLatestTurnOpen: false,
            })[appendedCommand.id],
            {
                startedAt: 20_000,
                endedAt: appendedCommand.updatedAt,
            },
        );
    });

    it('leaves out the latest turn while it is open', () => {
        assert.deepEquals(
            findTurnTimings({
                items,
                isLatestTurnOpen: true,
            }),
            {
                'first-reply': {
                    startedAt: 1000,
                    endedAt: 9000,
                },
            },
        );
    });

    it('times the first turn when it closes without any new items', () => {
        const firstTurnItems = items.filter(({turnId}) => turnId === 'first');
        assert.deepEquals(
            [
                findTurnTimings({
                    items: firstTurnItems,
                    isLatestTurnOpen: true,
                }),
                findTurnTimings({
                    items: firstTurnItems,
                    isLatestTurnOpen: false,
                }),
            ],
            [
                {},
                {
                    'first-reply': {
                        startedAt: 1000,
                        endedAt: 9000,
                    },
                },
            ],
        );
    });
});
