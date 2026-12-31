import {folderInfoShape, PrStatus, SidebarSorting} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {
    AiProvider,
    RuntimeMode,
    ThreadOrigin,
    ThreadStatus,
    type SidebarThread,
    type SidebarThreadId,
    type Thread,
} from '../build-api.js';
import {arrangeRepoGroups, moveInManualOrder} from './sidebar-groups.js';
import {groupThreadsByRepo, type ThreadRepoGroup} from './thread-timeline.js';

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
    const thread: Omit<Thread, 'id' | 'sidebarThreadId'> & SelectFrom<SidebarThread, {id: true}> = {
        id: name satisfies string as SidebarThreadId,
        repoPath: path,
        cwd: path,
        worktreeBranch: null,
        provider: AiProvider.Claude,
        model: '',
        isUltracodeEnabled: false,
        runtimeMode: RuntimeMode.FullAccess,
        title: threadTitle || '',
        status: ThreadStatus.Idle,
        hasUnreadReply: false,
        isPriority: false,
        isAskingQuestion: false,
        backgroundTaskCount: 0,
        origin: ThreadOrigin.User,
        userMessageCount: 0,
        lastUserMessageAt: updatedAt,
        createdAt: updatedAt,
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
        latestThreadUpdate: threadTitle ? updatedAt : 0,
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
    it('reuses alphabetical sorting and refreshes date ranking when enabled', () => {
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
            sortFolders: true,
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
        const alphabeticalDateParams = {
            ...dateParams,
            sortFolders: false,
        };
        const alphabetical = arrangeRepoGroups(alphabeticalDateParams);
        assert.strictEquals(
            arrangeRepoGroups({
                ...alphabeticalDateParams,
                folderInfo,
            }),
            alphabetical,
        );
    });
    it('reuses alphabetical sorting while status ranking cannot change the order', () => {
        const params = {
            groups,
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Status,
            onlyShowRecent: false,
            showHidden: true,
            searchQuery: '',
        };
        const alphabetical = arrangeRepoGroups(params);
        const withStatus = {
            ...params,
            folderInfo: new Map([
                [
                    '/repos/beta',
                    {
                        ...folderInfoShape.default,
                        path: '/repos/beta',
                        prStatus: PrStatus.Merged,
                    },
                ],
            ]),
        };
        assert.strictEquals(arrangeRepoGroups(withStatus), alphabetical);
        assert.strictEquals(
            arrangeRepoGroups({
                ...withStatus,
                sortFolders: true,
            })[0]?.repo.name,
            'beta',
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
    it('breaks equal folder names by activity across all their threads during search', () => {
        const olderMatch = createGroup({
            name: 'App',
            threadTitle: 'Fix parser',
            updatedAt: 1,
        });
        const newerMatch = createGroup({
            name: 'app',
            threadTitle: 'Fix parser',
            updatedAt: 2,
        });
        const result = arrangeRepoGroups({
            groups: groupThreadsByRepo({
                repos: [
                    olderMatch.repo,
                    newerMatch.repo,
                ],
                threads: [
                    ...olderMatch.threads,
                    ...newerMatch.threads,
                    {
                        ...assertWrap.isDefined(olderMatch.threads[0]),
                        id: 'latest' satisfies string as SidebarThreadId,
                        title: 'Update docs',
                        updatedAt: 3,
                    },
                ],
            }),
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Name,
            onlyShowRecent: false,
            showHidden: true,
            searchQuery: 'Fix parser',
        });
        assert.deepEquals(
            result.map(({repo, threads}) => {
                return {
                    path: repo.path,
                    titles: threads.map(({title}) => title),
                };
            }),
            [
                {
                    path: olderMatch.repo.path,
                    titles: ['Fix parser'],
                },
                {
                    path: newerMatch.repo.path,
                    titles: ['Fix parser'],
                },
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
    it('searches threads by worktree folder name', () => {
        const beta = assertWrap.isDefined(groups.find((group) => group.repo.name === 'beta'));
        const baseThread = assertWrap.isDefined(beta.threads[0]);
        const namedWorktreeThread = {
            ...baseThread,
            id: 'named-worktree' satisfies string as SidebarThreadId,
            title: 'Refactor auth',
            cwd: '/repos/beta-worktrees/clever-fox',
            worktreeBranch: 'feat/auth-cleanup',
        };
        const otherWorktreeThread = {
            ...baseThread,
            id: 'other-worktree' satisfies string as SidebarThreadId,
            title: 'Fix styles',
            cwd: '/repos/beta-worktrees/quiet-owl',
            worktreeBranch: 'fix/button-padding',
        };
        const searchGroups = [
            {
                ...beta,
                threads: [
                    baseThread,
                    namedWorktreeThread,
                    otherWorktreeThread,
                ],
            },
        ];
        const folderInfo = new Map([
            [
                namedWorktreeThread.cwd,
                {
                    ...folderInfoShape.default,
                    path: namedWorktreeThread.cwd,
                    name: 'clever-fox',
                    parentRepoPath: beta.repo.path,
                    branch: 'feat/auth-cleanup',
                },
            ],
        ]);

        function matchedThreadIds(searchQuery: string) {
            return arrangeRepoGroups({
                groups: searchGroups,
                folderInfo,
                repos: [],
                sorting: SidebarSorting.Name,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery,
            }).flatMap((group) => group.threads.map((thread) => thread.id));
        }

        assert.deepEquals(
            [
                matchedThreadIds('CLEVER-FOX'),
                matchedThreadIds('quiet-owl'),
                matchedThreadIds('auth-cleanup'),
            ],
            [
                [
                    'named-worktree' satisfies string as SidebarThreadId,
                ],
                [
                    'other-worktree' satisfies string as SidebarThreadId,
                ],
                [
                    'named-worktree' satisfies string as SidebarThreadId,
                ],
            ],
        );
    });
    it('reruns a cached search when folder data changes', () => {
        function folderInfoWithPr(prNumber: number) {
            return new Map([
                [
                    '/repos/beta',
                    {
                        ...folderInfoShape.default,
                        path: '/repos/beta',
                        prUrl: `https://github.com/owner/repo/pull/${prNumber}`,
                    },
                ],
            ]);
        }
        function searchPr(
            folderInfo: Parameters<typeof arrangeRepoGroups>[0]['folderInfo'],
            searchQuery: string,
        ) {
            return arrangedNames({
                folderInfo,
                repos: [],
                sorting: SidebarSorting.Name,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery,
            });
        }
        const updatedFolderInfo = folderInfoWithPr(88);
        assert.deepEquals(
            [
                searchPr(new Map(), '#77'),
                searchPr(folderInfoWithPr(77), '#77'),
                searchPr(updatedFolderInfo, '#77'),
                searchPr(updatedFolderInfo, '#88'),
            ],
            [
                [],
                [
                    'beta',
                ],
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
    it('sorts folders by name unless folder sorting is on', () => {
        const params = {
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Activity,
            onlyShowRecent: false,
            showHidden: false,
            searchQuery: '',
        };
        assert.deepEquals(
            [
                arrangedNames(params),
                arrangedNames({
                    ...params,
                    sortFolders: true,
                }),
            ],
            [
                [
                    'alpha',
                    'beta',
                    'echo',
                    'gamma',
                    'hotel',
                ],
                [
                    'gamma',
                    'alpha',
                    'beta',
                    'echo',
                    'hotel',
                ],
            ],
        );
    });
    it('sorts threads by status ring, and folders by their best ring when folder sorting is on', () => {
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
                id: `thread-${prStatus}` satisfies string as SidebarThreadId,
                cwd: `/worktrees/${prStatus}`,
            };
        });
        const params = {
            groups: [
                ...groups.filter((group) => group.repo.name !== 'beta'),
                {
                    ...alpha,
                    repo: {
                        path: '/repos/beta',
                        name: 'beta',
                    },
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
        };
        assert.deepEquals(
            {
                threadIdsByFolder: arrangeRepoGroups(params).map((group) => {
                    return {
                        name: group.repo.name,
                        threadIds: group.threads.map((thread) => thread.id),
                    };
                }),
                sortedFolderNames: arrangeRepoGroups({
                    ...params,
                    sortFolders: true,
                }).map((group) => group.repo.name),
            },
            {
                threadIdsByFolder: [
                    {
                        name: 'alpha',
                        threadIds: [
                            'alpha' satisfies string as SidebarThreadId,
                        ],
                    },
                    {
                        name: 'beta',
                        threadIds: [
                            `thread-${PrStatus.Merged}` satisfies string as SidebarThreadId,
                            `thread-${PrStatus.ChecksFailed}` satisfies string as SidebarThreadId,
                            `thread-${PrStatus.Approved}` satisfies string as SidebarThreadId,
                        ],
                    },
                    {
                        name: 'echo',
                        threadIds: [],
                    },
                    {
                        name: 'gamma',
                        threadIds: [
                            'gamma' satisfies string as SidebarThreadId,
                        ],
                    },
                    {
                        name: 'hotel',
                        threadIds: [],
                    },
                ],
                sortedFolderNames: [
                    'beta',
                    'alpha',
                    'echo',
                    'gamma',
                    'hotel',
                ],
            },
        );
    });
    it('sorts threads that share a status by latest activity', () => {
        const beta = assertWrap.isDefined(groups.find((group) => group.repo.name === 'beta'));
        const betaThread = assertWrap.isDefined(beta.threads[0]);
        assert.deepEquals(
            arrangeRepoGroups({
                groups: [
                    {
                        ...beta,
                        threads: [
                            betaThread,
                            {
                                ...betaThread,
                                id: 'newer' satisfies string as SidebarThreadId,
                                createdAt: 2,
                            },
                        ],
                    },
                ],
                folderInfo: new Map(),
                repos: [],
                sorting: SidebarSorting.Status,
                onlyShowRecent: false,
                showHidden: false,
                searchQuery: '',
            }).map((group) => group.threads.map((thread) => thread.id)),
            [
                [
                    'newer' satisfies string as SidebarThreadId,
                    'beta' satisfies string as SidebarThreadId,
                ],
            ],
        );
    });
    it("counts messages in any of a thread's chats as activity in that thread", () => {
        const beta = assertWrap.isDefined(groups.find((group) => group.repo.name === 'beta'));
        const betaThread = assertWrap.isDefined(beta.threads[0]);
        const params = {
            groups: [
                ...groups.filter((group) => group !== beta),
                {
                    ...beta,
                    threads: [
                        {
                            ...betaThread,
                            id: 'newer' satisfies string as SidebarThreadId,
                            lastUserMessageAt: 2,
                        },
                        betaThread,
                    ],
                },
            ],
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Activity,
            sortFolders: true,
            chatMessageAt: new Map([
                [
                    betaThread.id,
                    4,
                ],
            ]),
            onlyShowRecent: true,
            showHidden: false,
            searchQuery: '',
        };
        assert.deepEquals(
            arrangeRepoGroups(params).map((group) => {
                return {
                    name: group.repo.name,
                    threadIds: group.threads.map((thread) => thread.id),
                };
            }),
            [
                {
                    name: 'beta',
                    threadIds: [
                        betaThread.id,
                        'newer' satisfies string as SidebarThreadId,
                    ],
                },
                {
                    name: 'gamma',
                    threadIds: [
                        'gamma' satisfies string as SidebarThreadId,
                    ],
                },
                {
                    name: 'alpha',
                    threadIds: [
                        'alpha' satisfies string as SidebarThreadId,
                    ],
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
                id: id satisfies string as SidebarThreadId,
            };
        });
        const alphaWithThreads = {
            ...alpha,
            threads,
        };
        const params = {
            groups: [
                ...groups.filter((group) => group.repo.name !== 'alpha'),
                alphaWithThreads,
            ],
            folderInfo: new Map(),
            repos: [],
            sorting: SidebarSorting.Manual,
            sortFolders: true,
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
        };
        const arranged = arrangeRepoGroups(params);
        assert.strictEquals(
            arrangeRepoGroups({
                ...params,
                threadOrder: [
                    'second',
                    'first',
                ],
            })[1],
            alphaWithThreads,
        );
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
                    'unlisted' satisfies string as SidebarThreadId,
                    'first' satisfies string as SidebarThreadId,
                    'second' satisfies string as SidebarThreadId,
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
    it('uses only the last saved slot for each id when dropping a row', () => {
        assert.deepEquals(
            moveInManualOrder({
                order: [
                    'first',
                    'hidden',
                    'first',
                    'second',
                    'other-hidden',
                    'hidden',
                ],
                existing: [
                    'first',
                    'second',
                    'other-hidden',
                    'hidden',
                ],
                shown: [
                    'first',
                    'second',
                ],
                moved: 'second',
                insertIndex: 0,
            }),
            [
                'second',
                'first',
                'other-hidden',
                'hidden',
            ],
        );
    });
});
