// cspell:words unpushed
import {
    authStatusEndpoint,
    folderInfoShape,
    publicUserShape,
    UserRole,
    type PluginCallResponse,
} from '@agent-storm/common';
import {createFolderData, type AppContext} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries, removeNullishValues, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    RuntimeMode,
    ThreadOrigin,
    threadShape,
    type buildApi,
    type ChatThreadId,
    type SidebarThreadId,
} from '../build-api.js';
import {buildClient} from './build-client.js';
import {buildMemory, toComposerDraftKey} from './build-memory.js';
import {
    buildActivityId,
    createBuildState,
    describeArchiveLoss,
    findActiveThread,
    findBuildRedirect,
    findListedThread,
    findSidebarThread,
    findThreadRepos,
    loadThreads,
    openThreadDraft,
    removeChat,
    removeSidebarThread,
    startThreadSync,
    storeChat,
    storeSidebarThread,
} from './build-state.js';

const baseParams = {
    branch: 'feature',
    cwd: '/repos/name/feature',
};

const baseThread = {
    ...removeNullishValues(threadShape.default),
    repoPath: '/repo',
    cwd: '/repo',
};

async function withThreadListResponse({
    response,
    verify,
}: Readonly<{
    response: PluginCallResponse<typeof buildApi, 'listThreads'> | Error;
    verify: (readRequestCount: () => number) => Promise<void>;
}>) {
    const originalFetch = globalThis.fetch;
    let requestCount = 0;
    /**
     * Every request but the login check needs the login's CSRF token, which lives in this cookie.
     * WebKit has no `cookieStore`, so the cookie is stubbed on this document instead.
     */
    Object.defineProperty(globalThis.document, 'cookie', {
        configurable: true,
        get() {
            return 'auth-vir-csrf=fixture-csrf';
        },
    });
    globalThis.fetch = (input) => {
        const url = input instanceof Request ? input.url : String(input);
        const isLoginCheck = url.includes(authStatusEndpoint.path);
        if (!isLoginCheck) {
            requestCount++;
        }
        return Promise.resolve(
            Response.json(
                isLoginCheck
                    ? {
                          hasUsers: true,
                          user: {
                              ...publicUserShape.default,
                              username: 'fixture',
                              role: UserRole.Admin,
                          },
                      }
                    : response instanceof Error
                      ? {
                            errorMessage: response.message,
                        }
                      : {
                            response,
                        },
            ),
        );
    };
    try {
        await verify(() => requestCount);
    } finally {
        globalThis.fetch = originalFetch;
        /** Uncovers `Document.prototype`'s own `cookie` accessor again. */
        Reflect.deleteProperty(globalThis.document, 'cookie');
    }
}

describe(findListedThread.name, () => {
    it('reads later thread IDs only when a lookup reaches them', () => {
        let laterReads = 0;
        const matchingThread = {
            ...baseThread,
            id: 'match',
        };
        const laterThread = {
            ...baseThread,
            get id() {
                laterReads++;
                return 'later';
            },
        };
        const threads = [
            {
                ...baseThread,
                id: 'first',
            },
            matchingThread,
            {
                ...matchingThread,
                title: 'Duplicate',
            },
            laterThread,
        ];

        assert.strictEquals(findListedThread(threads, 'match'), matchingThread);
        const readsBeforeLaterLookup = laterReads;
        assert.strictEquals(findListedThread(threads, 'later'), laterThread);
        assert.strictEquals(findListedThread(threads, 'match'), matchingThread);
        assert.isUndefined(findListedThread(threads, 'missing'));
        assert.deepEquals(
            [
                readsBeforeLaterLookup,
                laterReads,
            ],
            [
                0,
                1,
            ],
        );
    });
});

describe(findActiveThread.name, () => {
    it('finds the first match in the current thread lists', () => {
        const state = createBuildState();
        const thread = {
            ...baseThread,
            id: 'shared' satisfies string as ChatThreadId,
            title: 'Sidebar thread',
            origin: ThreadOrigin.User,
        };
        /** A sidebar thread whose id one of its chats shares. */
        const sidebarEntry = {
            ...thread,
            id: 'shared' satisfies string as SidebarThreadId,
        };
        const sideChat = {
            ...thread,
            title: 'Side chat',
            origin: ThreadOrigin.SideChat,
        };
        const paneThread = {
            ...thread,
            title: 'Pane thread',
            origin: ThreadOrigin.PaneChat,
        };
        state.paneThreads.setValue([
            paneThread,
        ]);
        const fromPane = findActiveThread(state, thread.id);
        state.chats.setValue([
            sideChat,
        ]);
        const fromSideChat = findActiveThread(state, thread.id);
        const unloadedSidebar = findSidebarThread(state, sidebarEntry.id);
        state.threads.setValue([
            {
                ...thread,
                id: 'other' satisfies string as SidebarThreadId,
            },
            sidebarEntry,
            {
                ...sidebarEntry,
                title: 'Duplicate',
            },
        ]);
        assert.deepEquals(
            {
                fromPane,
                fromSideChat,
                unloadedSidebar,
                fromSidebar: findActiveThread(state, thread.id),
                fromBuild: findSidebarThread(state, sidebarEntry.id),
            },
            {
                fromPane: paneThread,
                fromSideChat: sideChat,
                unloadedSidebar: undefined,
                fromSidebar: sideChat,
                fromBuild: sidebarEntry,
            },
        );

        const updated = {
            ...sideChat,
            sidebarThreadId: sidebarEntry.id,
            title: 'Updated side chat',
        };
        storeChat(state, updated);
        const afterUpdate = findActiveThread(state, thread.id);
        removeChat(state, thread.id);
        assert.deepEquals(
            {
                afterUpdate,
                afterRemove: findActiveThread(state, thread.id),
                fromBuild: findSidebarThread(state, sidebarEntry.id),
            },
            {
                afterUpdate: updated,
                afterRemove: undefined,
                fromBuild: sidebarEntry,
            },
        );
    });
});

describe(storeChat.name, () => {
    it('drops a thread that changed after it was archived', () => {
        const state = createBuildState();
        const sidebarId = 'archiving' satisfies string as SidebarThreadId;
        const thread = {
            ...baseThread,
            id: 'archiving' satisfies string as ChatThreadId,
            origin: ThreadOrigin.User,
        };
        storeChat(state, thread);
        storeChat(state, {
            ...thread,
            archivedAt: 1,
        });
        assert.isUndefined(findSidebarThread(state, sidebarId));
    });
});

describe(loadThreads.name, () => {
    it('shares concurrent list requests and keeps live updates and archives', async () => {
        const thread = {
            ...baseThread,
            id: 'updated-thread' satisfies string as SidebarThreadId,
            title: 'Old title',
            updatedAt: 1,
        };
        const updated = {
            ...thread,
            title: 'New title',
            updatedAt: 2,
        };
        const archived = {
            ...thread,
            id: 'archived-thread' satisfies string as SidebarThreadId,
        };
        const unchanged = {
            ...thread,
            id: 'unchanged-thread' satisfies string as SidebarThreadId,
        };
        const state = createBuildState();
        await withThreadListResponse({
            response: {
                threads: [
                    unchanged,
                    thread,
                    archived,
                ],
                paneThreads: [],
                chats: [],
            },
            async verify(readRequestCount) {
                const loading = loadThreads(state);
                storeSidebarThread(state, updated);
                removeSidebarThread(state, archived.id);
                const overlapping = loadThreads(state);
                const redirectWhileLoading = findBuildRedirect({
                    state,
                    subPaths: [
                        unchanged.id,
                    ],
                });
                await loading;
                await overlapping;
                assert.strictEquals(readRequestCount(), 1);

                assert.deepEquals(
                    {
                        redirectWhileLoading,
                        loadedThreadRedirect: findBuildRedirect({
                            state,
                            subPaths: [
                                unchanged.id,
                            ],
                        }),
                        archivedThreadRedirect: findBuildRedirect({
                            state,
                            subPaths: [
                                archived.id,
                            ],
                        }),
                    },
                    {
                        redirectWhileLoading: undefined,
                        loadedThreadRedirect: undefined,
                        archivedThreadRedirect: [],
                    },
                );
                assert.deepEquals(state.threads.value, [
                    unchanged,
                    updated,
                ]);
            },
        });
    });
});

describe(describeArchiveLoss.name, () => {
    it('says nothing is lost for a clean branch with no commits of its own', () => {
        assert.strictEquals(
            describeArchiveLoss({
                ...baseParams,
                changes: {
                    hasUncommittedChanges: false,
                    branchCommitCount: 0,
                    unpushedCommitCount: 0,
                },
            }),
            'Archiving this thread also deletes its worktree.\n\n/repos/name/feature\n\nNothing will be lost: there are no uncommitted changes, and the branch "feature" has no commits of its own. Archive?',
        );
    });
    it('counts local-only commits and uncommitted changes', () => {
        assert.strictEquals(
            describeArchiveLoss({
                ...baseParams,
                changes: {
                    hasUncommittedChanges: true,
                    branchCommitCount: 3,
                    unpushedCommitCount: 2,
                },
            }),
            'Archiving this thread also deletes its worktree, but its branch "feature" hasn\'t been merged yet.\n\n/repos/name/feature\n\nIts uncommitted changes will be lost. The branch stays, but 2 of its commits only exist locally. Archive anyway?',
        );
    });
    it('says pushed commits stay', () => {
        assert.strictEquals(
            describeArchiveLoss({
                ...baseParams,
                changes: {
                    hasUncommittedChanges: false,
                    branchCommitCount: 3,
                    unpushedCommitCount: 0,
                },
            }),
            'Archiving this thread also deletes its worktree, but its branch "feature" hasn\'t been merged yet.\n\n/repos/name/feature\n\nThe branch stays, and its commits are pushed. Archive anyway?',
        );
    });
});

describe(openThreadDraft.name, () => {
    const repoPath = '/repos/open-draft-fixture';
    const draftKey = toComposerDraftKey({
        threadId: undefined,
        repoPath,
    });
    function openDraft({text, title}: Readonly<{text: string; title: string}>) {
        openThreadDraft({
            context: {
                activityStates: {
                    [buildActivityId]: createBuildState(),
                },
                navigate() {},
            } satisfies unknown as SelectFrom<AppContext, {activityStates: true; navigate: true}>,
            repoPath,
            text,
            title,
        });
        return {
            draft: buildMemory.composerDrafts.readFolder(draftKey),
            title: buildMemory.newThreadSettings.readFolder(draftKey)?.title,
        };
    }
    function clearDraft() {
        buildMemory.composerDrafts.writeFolder({
            folder: draftKey,
            value: undefined,
        });
        buildMemory.newThreadSettings.writeFolder({
            folder: draftKey,
            value: undefined,
        });
    }

    it('appends new text after a blank line, without repeating text already in the draft', () => {
        try {
            buildMemory.composerDrafts.writeFolder({
                folder: draftKey,
                value: 'Existing',
            });
            const first = openDraft({
                text: 'Added',
                title: 'Title',
            });
            const second = openDraft({
                text: 'Added',
                title: 'Title',
            });
            assert.deepEquals(
                [
                    first,
                    second,
                ],
                [
                    {
                        draft: 'Existing\n\nAdded',
                        title: 'Title',
                    },
                    {
                        draft: 'Existing\n\nAdded',
                        title: 'Title',
                    },
                ],
            );
        } finally {
            clearDraft();
        }
    });
    it('keeps a title the user already typed', () => {
        try {
            buildMemory.newThreadSettings.writeFolder({
                folder: draftKey,
                value: {
                    title: 'Typed',
                    runtimeMode: RuntimeMode.FullAccess,
                    isPriority: false,
                },
            });
            assert.deepEquals(
                openDraft({
                    text: 'Text',
                    title: 'Generated',
                }),
                {
                    draft: 'Text',
                    title: 'Typed',
                },
            );
        } finally {
            clearDraft();
        }
    });
});

describe(findThreadRepos.name, () => {
    function setRepoNames(
        folderData: ReturnType<typeof createFolderData>,
        names: Readonly<Record<string, string>>,
    ) {
        folderData.setValue({
            ...folderData.value,
            folderInfo: new Map(
                getObjectTypedEntries(names).map(
                    ([
                        path,
                        name,
                    ]) => {
                        return [
                            path,
                            {
                                ...folderInfoShape.default,
                                path,
                                name,
                            },
                        ];
                    },
                ),
            ),
        });
    }

    it('keeps the same array while paths and names are unchanged', () => {
        const folderData = createFolderData();
        try {
            setRepoNames(folderData, {
                '/repo': 'repo',
            });
            const first = findThreadRepos({
                folderData,
            });
            setRepoNames(folderData, {
                '/repo': 'repo',
            });

            assert.strictEquals(
                findThreadRepos({
                    folderData,
                }),
                first,
            );
        } finally {
            folderData.destroy();
        }
    });
    it('returns a new array after a rename', () => {
        const folderData = createFolderData();
        try {
            setRepoNames(folderData, {
                '/repo': 'repo',
            });
            const first = findThreadRepos({
                folderData,
            });
            setRepoNames(folderData, {
                '/repo': 'renamed',
            });

            assert.deepEquals(
                findThreadRepos({
                    folderData,
                }),
                [
                    {
                        path: '/repo',
                        name: 'renamed',
                    },
                ],
            );
            assert.notStrictEquals(
                findThreadRepos({
                    folderData,
                }),
                first,
            );
        } finally {
            folderData.destroy();
        }
    });
    it('drops removed repos after an unchanged prefix', () => {
        const folderData = createFolderData();
        try {
            setRepoNames(folderData, {
                '/repo': 'repo',
                '/removed': 'removed',
            });
            const first = findThreadRepos({
                folderData,
            });
            setRepoNames(folderData, {
                '/repo': 'repo',
            });

            assert.deepEquals(
                findThreadRepos({
                    folderData,
                }),
                first.slice(0, 1),
            );
        } finally {
            folderData.destroy();
        }
    });
});

describe(startThreadSync.name, () => {
    it('reads the threads again after a reconnect during a read', async () => {
        const state = createBuildState();
        const originalClient = {
            ...buildClient,
        };
        const reconnectListeners: (() => void)[] = [];
        buildClient.listen = () => () => Promise.resolve();
        buildClient.listenToReconnect = (listener) => {
            reconnectListeners.push(listener);
            return () => undefined;
        };
        try {
            await withThreadListResponse({
                response: {
                    threads: [],
                    paneThreads: [],
                    chats: [],
                },
                async verify(readRequestCount) {
                    const stop = startThreadSync(state);
                    reconnectListeners.forEach((listener) => listener());
                    await loadThreads(state);
                    stop();

                    assert.strictEquals(readRequestCount(), 2);
                },
            });
        } finally {
            Object.assign(buildClient, originalClient);
        }
    });
});
