// cspell:words unpushed
import {
    authStatusEndpoint,
    publicUserShape,
    UserRole,
    type PluginCallResponse,
} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {removeNullishValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ThreadOrigin, threadShape, type buildApi} from '../build-api.js';
import {
    createBuildState,
    describeArchiveLoss,
    findBuildRedirect,
    loadArchivedThreads,
    loadThreads,
    markThreadArchived,
    storeThread,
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
    test,
}: Readonly<{
    response: PluginCallResponse<typeof buildApi, 'listThreads' | 'listArchivedThreads'> | Error;
    test: () => Promise<void>;
}>) {
    const originalFetch = globalThis.fetch;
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
        return Promise.resolve(
            Response.json(
                url.includes(authStatusEndpoint.path)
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
        await test();
    } finally {
        globalThis.fetch = originalFetch;
        /** Uncovers `Document.prototype`'s own `cookie` accessor again. */
        Reflect.deleteProperty(globalThis.document, 'cookie');
    }
}

describe(loadThreads.name, () => {
    it('keeps live updates and archives received during a list request', async () => {
        const thread = {
            ...baseThread,
            id: 'updated-thread',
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
            id: 'archived-thread',
        };
        const unchanged = {
            ...thread,
            id: 'unchanged-thread',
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
                sideChats: [],
                repoActivity: [
                    {
                        repoPath: thread.repoPath,
                        updatedAt: thread.updatedAt,
                    },
                ],
            },
            async test() {
                const loading = loadThreads(state);
                storeThread(state, updated);
                markThreadArchived(state, archived.id);
                const redirectWhileLoading = findBuildRedirect({
                    state,
                    subPaths: [
                        unchanged.id,
                    ],
                });
                await loading;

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
                assert.strictEquals(
                    state.repoActivityAtMs.value.get(thread.repoPath),
                    updated.updatedAt,
                );
            },
        });
    });
});

describe(loadArchivedThreads.name, () => {
    it('clears the archive load error on retry while keeping the active thread load error', async () => {
        const state = createBuildState();
        const activeError = 'The active thread list is unavailable.';
        const archiveError = 'The archived thread list is unavailable.';
        state.loadError.setValue(activeError);
        state.archivedThreads.setValue([]);

        await withThreadListResponse({
            response: new Error(archiveError),
            async test() {
                await loadArchivedThreads(state);
            },
        });
        const firstArchiveError = state.archivedLoadError.value;
        await withThreadListResponse({
            response: {
                threads: [],
            },
            async test() {
                await loadArchivedThreads(state);
            },
        });

        assert.deepEquals(
            {
                firstArchiveError,
                archiveErrorAfterRetry: state.archivedLoadError.value,
                activeErrorAfterRetry: state.loadError.value,
            },
            {
                firstArchiveError: archiveError,
                archiveErrorAfterRetry: undefined,
                activeErrorAfterRetry: activeError,
            },
        );
    });

    it('keeps archive and restore changes received during a list request', async () => {
        const state = createBuildState();
        const archived = {
            ...baseThread,
            id: 'archived-chat',
            origin: ThreadOrigin.SideChat,
        };
        const restored = {
            ...baseThread,
            id: 'restored-chat',
            origin: ThreadOrigin.PaneChat,
        };
        const unchanged = {
            ...baseThread,
            id: 'unchanged-thread',
        };
        state.archivedThreads.setValue([]);
        storeThread(state, archived);
        await withThreadListResponse({
            response: {
                threads: [
                    restored,
                    unchanged,
                ],
            },
            async test() {
                const loading = loadArchivedThreads(state);
                storeThread(state, restored);
                markThreadArchived(state, archived.id);
                await loading;

                assert.deepEquals(state.archivedThreads.value, [
                    archived,
                    unchanged,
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
