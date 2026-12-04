import {folderInfoShape, PrStatus, SidebarSorting} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {AiProvider, RuntimeMode, ThreadOrigin, ThreadStatus, type Thread} from '../build-api.js';
import {arrangeRepoGroups, moveInManualOrder} from './sidebar-groups.js';
import {type ThreadRepoGroup} from './thread-timeline.js';

function createGroup({
    name,
    threadTitle,
    updatedAt,
}: Readonly<{
    name: string;
    threadTitle: string | undefined;
    updatedAt: number;
}>): ThreadRepoGroup {
    const path = `/repos/${name}`;
    const thread: Thread = {
        id: name,
        repoPath: path,
        cwd: path,
        worktreeBranch: null,
        provider: AiProvider.Claude,
        model: '',
        runtimeMode: RuntimeMode.FullAccess,
        title: threadTitle || '',
        status: ThreadStatus.Idle,
        hasUnreadReply: false,
        isPriority: false,
        isAskingQuestion: false,
        backgroundTaskCount: 0,
        origin: ThreadOrigin.User,
        userMessageCount: 0,
        lastUserMessageAt: 0,
        createdAt: 0,
        updatedAt,
    };
    return {
        repo: {
            path,
            name,
        },
        threads: threadTitle
            ? [
                  thread,
              ]
            : [],
    };
}

const groups = [
    createGroup({
        name: 'beta',
        threadTitle: 'Fix login',
        updatedAt: 1,
    }),
    createGroup({
        name: 'alpha',
        threadTitle: 'Add search',
        updatedAt: 2,
    }),
    createGroup({
        name: 'gamma',
        threadTitle: 'Old work',
        updatedAt: 3,
    }),
    createGroup({
        name: 'hotel',
        threadTitle: undefined,
        updatedAt: 0,
    }),
    createGroup({
        name: 'echo',
        threadTitle: undefined,
        updatedAt: 0,
    }),
];

function arrangedNames(params: Readonly<Omit<Parameters<typeof arrangeRepoGroups>[0], 'groups'>>) {
    return arrangeRepoGroups({
        ...params,
        groups,
    }).map((group) => group.repo.name);
}

describe(arrangeRepoGroups.name, () => {
    it('reuses name sorting and refreshes date sorting when folder data changes', () => {
        const params = {
            groups,
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Name,
            onlyShowRecent: false,
            showHidden: true,
            searchQuery: '',
        };
        const folderInfo = new Map([
            [
                '/repos/beta',
                {
                    ...folderInfoShape.default,
                    path: '/repos/beta',
                    createdAtMs: 1,
                },
            ],
        ]);
        const byName = arrangeRepoGroups(params);
        assert.strictEquals(
            arrangeRepoGroups({
                ...params,
                folderInfo,
            }),
            byName,
        );

        const dateParams = {
            ...params,
            sorting: SidebarSorting.Date,
        };
        const before = arrangeRepoGroups(dateParams);
        const after = arrangeRepoGroups({
            ...dateParams,
            folderInfo,
        });
        assert.deepEquals(
            [
                before[0]?.repo.name,
                after[0]?.repo.name,
            ],
            [
                'alpha',
                'beta',
            ],
        );
    });
    it('hides folders without threads or recent use and sorts the rest', () => {
        assert.deepEquals(
            arrangedNames({
                folderInfo: new Map(),
                repos: [
                    {
                        path: '/repos/alpha',
                        lastInteractedAtMs: Date.now(),
                    },
                    {
                        path: '/repos/beta',
                        lastInteractedAtMs: Date.now(),
                    },
                    {
                        path: '/repos/hotel',
                        lastInteractedAtMs: Date.now(),
                    },
                    {
                        path: '/repos/echo',
                    },
                ],
                sorting: SidebarSorting.Name,
                onlyShowRecent: true,
                showHidden: false,
                searchQuery: '',
            }),
            [
                'alpha',
                'beta',
                'gamma',
                'hotel',
            ],
        );
    });
    it('rechecks inactive folders at expiry and after the clock moves back', () => {
        const lastInteractedAtMs = 1000.5;
        const expiresAtMs =
            Math.trunc(lastInteractedAtMs) +
            convertDuration(
                {
                    days: 7,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds;
        const params = {
            folderInfo: new Map(),
            repos: [
                {
                    path: '/repos/hotel',
                    lastInteractedAtMs,
                },
            ],
            sorting: SidebarSorting.Name,
            onlyShowRecent: true,
            showHidden: false,
            searchQuery: '',
        };
        const originalNow = Date.now;
        try {
            Date.now = () => expiresAtMs - 1;
            const beforeExpiry = arrangedNames(params).includes('hotel');
            Date.now = () => expiresAtMs;
            const atExpiry = arrangedNames(params).includes('hotel');
            Date.now = () => expiresAtMs - 1;

            assert.deepEquals(
                {
                    beforeExpiry,
                    atExpiry,
                    afterClockChange: arrangedNames(params).includes('hotel'),
                },
                {
                    beforeExpiry: true,
                    atExpiry: false,
                    afterClockChange: true,
                },
            );
        } finally {
            Date.now = originalNow;
        }
    });
    it('shows folders the user hid only while hidden folders are shown, or in a search', () => {
        const repos = [
            {
                path: '/repos/alpha',
                hiddenAtMs: Date.now(),
            },
            {
                path: '/repos/echo',
                hiddenAtMs: Date.now(),
            },
        ];
        const params = {
            folderInfo: new Map(),
            repos,
            sorting: SidebarSorting.Name,
            onlyShowRecent: true,
            searchQuery: '',
        };
        assert.deepEquals(
            {
                hidden: arrangedNames({
                    ...params,
                    showHidden: false,
                }),
                shown: arrangedNames({
                    ...params,
                    showHidden: true,
                }),
                searched: arrangedNames({
                    ...params,
                    showHidden: false,
                    searchQuery: 'echo',
                }),
            },
            {
                hidden: [
                    'beta',
                    'gamma',
                ],
                shown: [
                    'alpha',
                    'beta',
                    'echo',
                    'gamma',
                ],
                searched: [
                    'echo',
                ],
            },
        );
    });
    it('searches hidden folders by folder name or thread title', () => {
        assert.deepEquals(
            arrangedNames({
                folderInfo: new Map(),
                repos: [],
                sorting: SidebarSorting.Activity,
                onlyShowRecent: true,
                showHidden: false,
                searchQuery: ' A ',
            }),
            [
                'alpha',
                'beta',
                'gamma',
            ],
        );
        assert.deepEquals(
            arrangedNames({
                folderInfo: new Map(),
                repos: [],
                sorting: SidebarSorting.Activity,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery: 'login',
            }),
            [
                'beta',
            ],
        );
    });
    it('searches by branch name and PR number', () => {
        const folderInfo = new Map([
            [
                '/repos/gamma',
                {
                    ...folderInfoShape.default,
                    path: '/repos/gamma',
                    branch: 'eng-42-fix-flaky-test',
                    prUrl: 'https://github.com/owner/repo/pull/123',
                },
            ],
        ]);
        const searches = [
            'ENG-42',
            '#123',
            '123',
        ].map((searchQuery) => {
            return arrangedNames({
                folderInfo,
                repos: [],
                sorting: SidebarSorting.Name,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery,
            });
        });
        assert.deepEquals(searches, [
            [
                'gamma',
            ],
            [
                'gamma',
            ],
            [
                'gamma',
            ],
        ]);
    });
    it('reruns a cached search when folder data changes', () => {
        function searchPr(folderInfo: Parameters<typeof arrangeRepoGroups>[0]['folderInfo']) {
            return arrangedNames({
                folderInfo,
                repos: [],
                sorting: SidebarSorting.Name,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery: '#77',
            });
        }
        assert.deepEquals(
            [
                searchPr(new Map()),
                searchPr(
                    new Map([
                        [
                            '/repos/beta',
                            {
                                ...folderInfoShape.default,
                                path: '/repos/beta',
                                prUrl: 'https://github.com/owner/repo/pull/77',
                            },
                        ],
                    ]),
                ),
            ],
            [
                [],
                [
                    'beta',
                ],
            ],
        );
    });
    it('reuses sorted results when a narrower search matches the same threads', () => {
        const params = {
            groups,
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Activity,
            onlyShowRecent: true,
            showHidden: false,
            searchQuery: 'fix',
        };
        const results = arrangeRepoGroups(params);
        assert.strictEquals(
            arrangeRepoGroups({
                ...params,
                searchQuery: 'fix login',
            }),
            results,
        );
        assert.isEmpty(
            arrangeRepoGroups({
                ...params,
                searchQuery: 'fix login redirect',
            }),
        );
    });
    it('sorts folders by name with folders lacking threads last', () => {
        assert.deepEquals(
            arrangedNames({
                folderInfo: new Map(),
                repos: [],
                sorting: SidebarSorting.Activity,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery: '',
            }),
            [
                'alpha',
                'beta',
                'gamma',
                'echo',
                'hotel',
            ],
        );
    });
    it('sorts threads by status ring within alphabetical folders', () => {
        const alpha = createGroup({
            name: 'alpha',
            threadTitle: 'Approved',
            updatedAt: 1,
        });
        const threadStatuses = [
            PrStatus.Approved,
            PrStatus.Merged,
            PrStatus.ChecksFailed,
        ];
        const threads = threadStatuses.map((prStatus) => {
            return {
                ...assertWrap.isDefined(alpha.threads[0]),
                id: `thread-${prStatus}`,
                cwd: `/worktrees/${prStatus}`,
            };
        });
        const arranged = arrangeRepoGroups({
            groups: [
                ...groups.filter((group) => group.repo.name !== 'alpha'),
                {
                    ...alpha,
                    threads,
                },
            ],
            folderInfo: new Map(
                threadStatuses.map((prStatus) => {
                    const path = `/worktrees/${prStatus}`;
                    return [
                        path,
                        {
                            ...folderInfoShape.default,
                            path,
                            prUrl: `https://github.com/owner/repo/pull/${prStatus}`,
                            prStatus,
                        },
                    ];
                }),
            ),
            repos: [],
            sorting: SidebarSorting.Status,
            onlyShowRecent: false,
            showHidden: false,
            searchQuery: '',
        });
        assert.deepEquals(
            arranged.map((group) => {
                return {
                    name: group.repo.name,
                    threadIds: group.threads.map((thread) => thread.id),
                };
            }),
            [
                {
                    name: 'alpha',
                    threadIds: [
                        `thread-${PrStatus.Merged}`,
                        `thread-${PrStatus.ChecksFailed}`,
                        `thread-${PrStatus.Approved}`,
                    ],
                },
                {
                    name: 'beta',
                    threadIds: [
                        'beta',
                    ],
                },
                {
                    name: 'gamma',
                    threadIds: [
                        'gamma',
                    ],
                },
                {
                    name: 'echo',
                    threadIds: [],
                },
                {
                    name: 'hotel',
                    threadIds: [],
                },
            ],
        );
    });
    it('sorts manually with unlisted folders last and unlisted threads first', () => {
        const alpha = createGroup({
            name: 'alpha',
            threadTitle: 'Listed',
            updatedAt: 1,
        });
        const threads = [
            'unlisted',
            'second',
            'first',
        ].map((id) => {
            return {
                ...assertWrap.isDefined(alpha.threads[0]),
                id,
            };
        });
        const arranged = arrangeRepoGroups({
            groups: [
                ...groups.filter((group) => group.repo.name !== 'alpha'),
                {
                    ...alpha,
                    threads,
                },
            ],
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Manual,
            folderOrder: [
                '/repos/gamma',
                '/repos/alpha',
                '/repos/removed',
            ],
            threadOrder: [
                'first',
                'second',
            ],
            onlyShowRecent: false,
            showHidden: false,
            searchQuery: '',
        });
        assert.deepEquals(
            {
                names: arranged.map((group) => group.repo.name),
                alphaThreadIds: arranged[1]?.threads.map((thread) => thread.id),
            },
            {
                names: [
                    'gamma',
                    'alpha',
                    'beta',
                    'echo',
                    'hotel',
                ],
                alphaThreadIds: [
                    'unlisted',
                    'first',
                    'second',
                ],
            },
        );
    });
});

describe(moveInManualOrder.name, () => {
    it('moves an item among the shown ones', () => {
        assert.deepEquals(
            moveInManualOrder({
                order: [
                    'first',
                    'second',
                    'third',
                ],
                existing: [
                    'first',
                    'second',
                    'third',
                ],
                shown: [
                    'first',
                    'second',
                    'third',
                ],
                moved: 'third',
                insertIndex: 0,
            }),
            [
                'third',
                'first',
                'second',
            ],
        );
    });
    it('adds unlisted shown items, keeps hidden ones in place, and drops removed ones', () => {
        assert.deepEquals(
            moveInManualOrder({
                order: [
                    'removed',
                    'first',
                    'hidden',
                    'second',
                ],
                existing: [
                    'first',
                    'hidden',
                    'second',
                    'new',
                ],
                shown: [
                    'new',
                    'first',
                    'second',
                ],
                moved: 'first',
                insertIndex: 2,
            }),
            [
                'new',
                'hidden',
                'second',
                'first',
            ],
        );
    });
});
