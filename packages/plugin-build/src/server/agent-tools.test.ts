import {
    botsPluginId,
    defaultSettings,
    type FolderInfo,
    folderInfoShape,
    PrStatus,
    WatchModeStatus,
} from '@agent-storm/common';
import {type PluginCallHandlers} from '@agent-storm/core/server';
import {assert, assertWrap} from '@augment-vir/assert';
import {type PartialWithUndefined, selectFrom, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    AiProvider,
    ApprovalDecision,
    type buildApi,
    type ProviderModel,
    ReasoningEffort,
    RuntimeMode,
    type Thread,
    ThreadItemKind,
    ThreadItemStatus,
    ThreadOrigin,
    ThreadStatus,
} from '../build-api.js';
import {
    type AgentToolContext,
    agentTools,
    type CheckoutState,
    MoveToWorktreeOutcome,
} from './agent-tools.js';

const baseThread: Thread = {
    id: 'caller',
    repoPath: '/repos/example',
    cwd: '/repos/example',
    worktreeBranch: null,
    provider: AiProvider.Claude,
    model: 'claude-opus-5',
    effort: ReasoningEffort.High,
    speedTier: null,
    isUltracodeEnabled: false,
    runtimeMode: RuntimeMode.AutoAcceptEdits,
    title: 'Caller',
    status: ThreadStatus.Running,
    hasUnreadReply: false,
    isPriority: false,
    isAskingQuestion: false,
    backgroundTaskCount: 0,
    origin: ThreadOrigin.User,
    userMessageCount: 0,
    lastUserMessageAt: 0,
    createdAt: 0,
    updatedAt: 0,
};

const baseSession = {
    ...baseThread,
    effort: ReasoningEffort.High,
    speedTier: undefined,
    customProviderId: null,
    authMethodId: null,
    providerSessionId: null,
    pluginLaunch: undefined,
};

const otherThread: Thread = {
    ...baseThread,
    id: 'other',
    runtimeMode: RuntimeMode.FullAccess,
};

function createModel({
    id,
    supportsUltracode,
}: Readonly<SelectFrom<ProviderModel, {id: true; supportsUltracode: true}>>): ProviderModel {
    return {
        id,
        name: id,
        description: '',
        isDefault: false,
        isLegacy: false,
        supportedEfforts: [],
        defaultEffort: undefined,
        speedTiers: [],
        supportsUltracode,
    };
}

/** A context whose calls record their requests, with every after-turn action held for the test. */
function createTestContext(
    threads: ReadonlyArray<Thread> = [
        baseThread,
        otherThread,
    ],
) {
    const requests: {call: string; request: unknown}[] = [];
    const afterTurnActions: (() => Promise<void>)[] = [];
    const calls: Partial<PluginCallHandlers<typeof buildApi>> = {
        listThreads() {
            return {
                threads: threads.filter((thread) => !thread.parentThreadId),
                sideChats: threads.filter((thread) => !!thread.parentThreadId),
                paneThreads: [],
            };
        },
        readThread({threadId}) {
            return {
                thread: assertWrap.isDefined(threads.find(({id}) => id === threadId)),
                items: [],
                requests: [],
                hasEarlierItems: false,
            };
        },
        interrupt(request) {
            requests.push({
                call: 'interrupt',
                request,
            });
            return {
                ok: true,
                withdrawnText: '',
            };
        },
        archiveThread(request) {
            requests.push({
                call: 'archiveThread',
                request,
            });
            return {
                ok: true,
            };
        },
        createThread(request) {
            requests.push({
                call: 'createThread',
                request,
            });
            return {
                thread: {
                    ...baseThread,
                    id: 'created',
                    cwd: '/repos/created-worktree',
                    worktreeBranch: request.branchName || 'created-worktree',
                },
            };
        },
        listModels() {
            return {
                models: [
                    createModel({
                        id: 'claude-opus-5',
                        supportsUltracode: true,
                    }),
                    createModel({
                        id: 'claude-sonnet-4-6',
                        supportsUltracode: false,
                    }),
                ],
            };
        },
        setThreadModel(request) {
            requests.push({
                call: 'setThreadModel',
                request,
            });
            return {
                thread: baseThread,
            };
        },
        moveToWorktree(request) {
            requests.push({
                call: 'moveToWorktree',
                request,
            });
            return {
                thread: {
                    ...baseThread,
                    cwd: '/repos/example-worktree',
                },
            };
        },
        moveToExistingWorktree(request) {
            requests.push({
                call: 'moveToExistingWorktree',
                request,
            });
            return {
                thread: {
                    ...baseThread,
                    cwd: request.folder,
                },
            };
        },
        sendMessage(request) {
            requests.push({
                call: 'sendMessage',
                request,
            });
            return {
                ok: true,
            };
        },
    };
    const context: AgentToolContext = {
        calls: calls satisfies Partial<PluginCallHandlers<typeof buildApi>> as PluginCallHandlers<
            typeof buildApi
        >,
        findThread(threadId) {
            return Promise.resolve(assertWrap.isDefined(threads.find(({id}) => id === threadId)));
        },
        isThreadActive(threadId) {
            return Promise.resolve(threads.some(({id}) => id === threadId));
        },
        assertThreadVisible() {
            return Promise.resolve();
        },
        async runAsOwner(ownerUserId, callback) {
            return await callback();
        },
        setThreadKeywords({keywords}) {
            return Promise.resolve([
                ...keywords,
            ]);
        },
        listFolders() {
            return Promise.resolve([]);
        },
        canCreateWorktree() {
            return Promise.resolve(true);
        },
        findAuthMethodName({authMethodId}) {
            return Promise.resolve(authMethodId ? 'Work plan' : '');
        },
        setWatchMode(request) {
            requests.push({
                call: 'setWatchMode',
                request,
            });
            return Promise.resolve();
        },
        requestApproval({signal, ...request}) {
            requests.push({
                call: 'requestApproval',
                request,
            });
            return Promise.resolve(ApprovalDecision.Approve);
        },
        askQuestions(request) {
            requests.push({
                call: 'askQuestions',
                request,
            });
            return Promise.resolve(true);
        },
        showImages(request) {
            requests.push({
                call: 'showImages',
                request,
            });
            return Promise.resolve();
        },
        showFile(request) {
            requests.push({
                call: 'showFile',
                request,
            });
            return Promise.resolve(request.path);
        },
        showSideChat(request) {
            requests.push({
                call: 'showSideChat',
                request,
            });
        },
        findSessionDetails() {
            return Promise.resolve(baseSession);
        },
        loadSettings() {
            return Promise.resolve(defaultSettings);
        },
        loadFolderSettings() {
            return Promise.resolve([]);
        },
        readCheckoutState() {
            return Promise.resolve({
                isLinkedWorktree: false,
                branch: 'main',
                isOnDefaultBranch: true,
                hasUncommittedChanges: false,
                commitsPastDefaultBranch: 0,
            });
        },
        isBranchNameTaken() {
            return Promise.resolve(false);
        },
        renamePlaceholderBranch(request) {
            requests.push({
                call: 'renamePlaceholderBranch',
                request,
            });
            return Promise.resolve(true);
        },
        createBranch(request) {
            requests.push({
                call: 'createBranch',
                request,
            });
            return Promise.resolve();
        },
        resetBranch(request) {
            requests.push({
                call: 'resetBranch',
                request,
            });
            return Promise.resolve();
        },
        runAfterTurn(threadId, action) {
            afterTurnActions.push(action);
        },
    };
    return {
        context,
        requests,
        afterTurnActions,
    };
}

async function runTool({
    name,
    input,
    context,
}: Readonly<{name: string; input: unknown; context: AgentToolContext}>) {
    return await assertWrap.isDefined(agentTools.find((tool) => tool.name === name)).run({
        callerId: baseThread.id,
        input,
        context,
        signal: new AbortController().signal,
    });
}

function readUltracodeRequests(requests: ReadonlyArray<{request: unknown}>) {
    return requests.map(({request}) => {
        assert.hasKeys(request, [
            'model',
            'isUltracodeEnabled',
        ]);
        return selectFrom(request, {
            model: true,
            isUltracodeEnabled: true,
        });
    });
}

describe('list_folders', () => {
    const worktree = {
        ...folderInfoShape.default,
        path: '/repos/feature',
        parentRepoPath: baseThread.repoPath,
        prUrl: 'https://github.com/example/example/pull/1',
        prStatus: PrStatus.Approved,
        watchMode: {
            ...folderInfoShape.default.watchMode,
            status: WatchModeStatus.Watching,
        },
    };

    async function readInstructions({
        session = {},
        settings = defaultSettings,
    }: Readonly<
        PartialWithUndefined<{
            session: Partial<Awaited<ReturnType<AgentToolContext['findSessionDetails']>>>;
            settings: typeof defaultSettings;
        }>
    > = {}) {
        const result = await runTool({
            name: 'list_folders',
            input: {},
            context: {
                ...createTestContext().context,
                findSessionDetails() {
                    return Promise.resolve({
                        ...baseSession,
                        cwd: worktree.path,
                        ...session,
                    });
                },
                listFolders() {
                    return Promise.resolve([
                        worktree,
                        {
                            ...worktree,
                            path: '/repos/other',
                        },
                        {
                            ...worktree,
                            path: '/repos/merged',
                            prStatus: PrStatus.Merged,
                        },
                    ]);
                },
                loadSettings() {
                    return Promise.resolve(settings);
                },
            },
        });
        return assertWrap
            .isArray(assertWrap.hasKey(result, 'folders').folders)
            .map((folder) => assertWrap.hasKey(folder, 'onWorkComplete').onWorkComplete)
            .filter(Boolean);
    }

    it('only prompts for the current worktree, even before edits with watch mode on', async () => {
        const prompts = await readInstructions();
        assert.isLengthExactly(prompts, 1);
        assert.isTrue(assertWrap.isString(prompts[0]).includes('ask_user'));
    });

    it('omits the prompt when unchecked', async () => {
        assert.isEmpty(
            await readInstructions({
                settings: {
                    ...defaultSettings,
                    askToPushPrChanges: false,
                },
            }),
        );
    });

    it('keeps the configured review before a push even when the question is disabled', async () => {
        const prompts = await readInstructions({
            settings: {
                ...defaultSettings,
                reviewSkill: '/review-branch local',
                askToPushPrChanges: false,
            },
        });
        assert.isLengthExactly(prompts, 1);
        const instructions = assertWrap.isString(prompts[0]);
        assert.isTrue(instructions.includes('reviewSkill'));
        assert.isFalse(instructions.includes('ask_user'));
    });

    it('prompts in a sidebar chat a bot opened for the user', async () => {
        const prompts = await readInstructions({
            session: {
                pluginLaunch: {
                    pluginId: botsPluginId,
                    ownerId: 'example',
                    isUnattended: false,
                },
            },
        });
        assert.isLengthExactly(prompts, 1);
        assert.isTrue(assertWrap.isString(prompts[0]).includes('ask_user'));
    });

    it('skips finished PRs, automation, and unattended chats', async () => {
        await Promise.all(
            [
                {
                    cwd: '/repos/merged',
                },
                {
                    origin: ThreadOrigin.Watch,
                },
                {
                    origin: ThreadOrigin.Review,
                },
                {
                    origin: ThreadOrigin.Bot,
                },
                {
                    pluginLaunch: {
                        pluginId: botsPluginId,
                        ownerId: 'example',
                        isUnattended: true,
                    },
                },
            ].map(async (session) => {
                assert.isEmpty(
                    await readInstructions({
                        session,
                    }),
                );
            }),
        );
    });
});

describe('create_thread', () => {
    it("defaults to the caller's checkout, model, and runtime mode", async () => {
        const {context, requests} = createTestContext();
        await runTool({
            name: 'create_thread',
            input: {
                text: 'Fix the build.',
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'createThread',
                request: {
                    folder: baseThread.repoPath,
                    provider: baseThread.provider,
                    customProviderId: baseThread.customProviderId,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: baseThread.speedTier,
                    isUltracodeEnabled: false,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Fix the build.',
                    isInWorktree: false,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
                    parentThreadId: undefined,
                    isSidebarThread: true,
                },
            },
        ]);
    });

    it('starts at standard speed even when the caller is in fast mode', async () => {
        const {context, requests} = createTestContext([
            {
                ...baseThread,
                speedTier: 'fast',
            },
        ]);
        await runTool({
            name: 'create_thread',
            input: {
                text: 'Fix the build.',
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'createThread',
                request: {
                    folder: baseThread.repoPath,
                    provider: baseThread.provider,
                    customProviderId: baseThread.customProviderId,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: null,
                    isUltracodeEnabled: false,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Fix the build.',
                    isInWorktree: false,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
                    parentThreadId: undefined,
                    isSidebarThread: true,
                },
            },
        ]);
    });

    it("starts a side chat in its parent's folder and opens its tab", async () => {
        const {context, requests} = createTestContext([
            baseThread,
            {
                ...otherThread,
                cwd: '/repos/example-worktree',
            },
        ]);
        await runTool({
            name: 'create_thread',
            input: {
                text: 'Rebase onto the hotfix.',
                parentThreadId: otherThread.id,
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'createThread',
                request: {
                    folder: '/repos/example-worktree',
                    provider: baseThread.provider,
                    customProviderId: baseThread.customProviderId,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: null,
                    isUltracodeEnabled: false,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Rebase onto the hotfix.',
                    isInWorktree: false,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
                    parentThreadId: otherThread.id,
                    isSidebarThread: false,
                },
            },
            {
                call: 'showSideChat',
                request: {
                    threadId: 'created',
                    parentThreadId: otherThread.id,
                },
            },
        ]);
    });

    it("starts a thread in the caller's own worktree as the caller's side chat", async () => {
        const worktreeCaller: Thread = {
            ...baseThread,
            cwd: '/repos/example-worktree',
        };
        const {context, requests} = createTestContext([
            worktreeCaller,
            otherThread,
        ]);
        await runTool({
            name: 'create_thread',
            input: {
                text: 'Review the translations.',
                repoPath: worktreeCaller.cwd,
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        {
                            ...folderInfoShape.default,
                            path: worktreeCaller.cwd,
                            parentRepoPath: worktreeCaller.repoPath,
                        },
                    ]);
                },
            },
        });
        assert.deepEquals(requests, [
            {
                call: 'createThread',
                request: {
                    folder: worktreeCaller.cwd,
                    provider: baseThread.provider,
                    customProviderId: baseThread.customProviderId,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: null,
                    isUltracodeEnabled: false,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Review the translations.',
                    isInWorktree: false,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
                    parentThreadId: worktreeCaller.id,
                    isSidebarThread: false,
                },
            },
            {
                call: 'showSideChat',
                request: {
                    threadId: 'created',
                    parentThreadId: worktreeCaller.id,
                },
            },
        ]);
    });

    it("starts a new worktree from the caller's own worktree as a sidebar thread", async () => {
        const worktreeCaller: Thread = {
            ...baseThread,
            cwd: '/repos/example-worktree',
        };
        const {context, requests} = createTestContext([
            worktreeCaller,
            otherThread,
        ]);
        await runTool({
            name: 'create_thread',
            input: {
                text: 'Review the translations.',
                repoPath: worktreeCaller.cwd,
                isInWorktree: true,
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        {
                            ...folderInfoShape.default,
                            path: worktreeCaller.cwd,
                            parentRepoPath: worktreeCaller.repoPath,
                        },
                    ]);
                },
            },
        });
        assert.deepEquals(requests, [
            {
                call: 'createThread',
                request: {
                    folder: worktreeCaller.cwd,
                    provider: baseThread.provider,
                    customProviderId: baseThread.customProviderId,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: null,
                    isUltracodeEnabled: false,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Review the translations.',
                    isInWorktree: true,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
                    parentThreadId: undefined,
                    isSidebarThread: true,
                },
            },
        ]);
    });

    it("starts without ultracode even when the caller's is on", async () => {
        const {context, requests} = createTestContext([
            {
                ...baseThread,
                isUltracodeEnabled: true,
            },
        ]);
        await runTool({
            name: 'create_thread',
            input: {
                text: 'Fix the build.',
            },
            context,
        });
        assert.deepEquals(readUltracodeRequests(requests), [
            {
                model: baseThread.model,
                isUltracodeEnabled: false,
            },
        ]);
    });

    it('refuses ultracode on a model that does not support it', async () => {
        const {context, requests} = createTestContext();
        await assert.throws(
            runTool({
                name: 'create_thread',
                input: {
                    text: 'Fix the build.',
                    model: 'claude-sonnet-4-6',
                    isUltracodeEnabled: true,
                },
                context,
            }),
            {
                matchMessage: "doesn't support ultracode",
            },
        );
        assert.isEmpty(requests);
    });

    it("refuses a folder that isn't in the sidebar", async () => {
        const {context, requests} = createTestContext();
        await assert.throws(
            runTool({
                name: 'create_thread',
                input: {
                    text: 'Post the review.',
                    repoPath: '/review-copies/example/6600',
                },
                context,
            }),
            {
                matchMessage: "isn't a folder in Agent Storm's sidebar",
            },
        );
        assert.isEmpty(requests);
    });

    it("refuses a runtime mode above the caller's", async () => {
        const {context, requests} = createTestContext();
        await assert.throws(
            runTool({
                name: 'create_thread',
                input: {
                    text: 'Fix the build.',
                    runtimeMode: RuntimeMode.FullAccess,
                },
                context,
            }),
            {
                matchMessage: 'asks the user less',
            },
        );
        assert.isEmpty(requests);
    });
});

describe('configure_thread', () => {
    it("moves an AI Chat tab's thread into the folder", async () => {
        const {context, requests} = createTestContext([
            {
                ...baseThread,
                parentThreadId: otherThread.id,
            },
            otherThread,
        ]);
        await runTool({
            name: 'configure_thread',
            input: {
                folder: '/repos/example/feature',
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'moveToExistingWorktree',
                request: {
                    threadId: otherThread.id,
                    folder: '/repos/example/feature',
                },
            },
        ]);
    });

    it('keeps ultracode while the model stays the same', async () => {
        const {context, requests} = createTestContext([
            baseThread,
            {
                ...otherThread,
                isUltracodeEnabled: true,
            },
        ]);
        await runTool({
            name: 'configure_thread',
            input: {
                threadId: otherThread.id,
                effort: ReasoningEffort.Low,
            },
            context,
        });
        assert.deepEquals(readUltracodeRequests(requests), [
            {
                model: otherThread.model,
                isUltracodeEnabled: true,
            },
        ]);
    });

    it('turns ultracode off when the model changes', async () => {
        const {context, requests} = createTestContext([
            baseThread,
            {
                ...otherThread,
                isUltracodeEnabled: true,
            },
        ]);
        await runTool({
            name: 'configure_thread',
            input: {
                threadId: otherThread.id,
                model: 'claude-sonnet-4-6',
            },
            context,
        });
        assert.deepEquals(readUltracodeRequests(requests), [
            {
                model: 'claude-sonnet-4-6',
                isUltracodeEnabled: false,
            },
        ]);
    });

    it('refuses ultracode on a model that does not support it', async () => {
        const {context, requests} = createTestContext();
        await assert.throws(
            runTool({
                name: 'configure_thread',
                input: {
                    threadId: otherThread.id,
                    model: 'claude-sonnet-4-6',
                    isUltracodeEnabled: true,
                },
                context,
            }),
            {
                matchMessage: "doesn't support ultracode",
            },
        );
        assert.isEmpty(requests);
    });
});

describe('list_threads', () => {
    it("names each thread's auth method", async () => {
        const {context} = createTestContext([
            baseThread,
            {
                ...otherThread,
                authMethodId: 'work-plan',
            },
        ]);
        const result = await runTool({
            name: 'list_threads',
            input: {},
            context,
        });
        assert.deepEquals(
            assertWrap.isArray(assertWrap.hasKey(result, 'threads').threads).map((thread) => {
                return assertWrap.hasKey(thread, 'authMethodName').authMethodName;
            }),
            [
                '',
                'Work plan',
            ],
        );
    });

    it('nests active AI Chat tabs under their parent threads', async () => {
        const childTab: Thread = {
            ...baseThread,
            id: 'side-chat-1',
            parentThreadId: otherThread.id,
            origin: ThreadOrigin.SideChat,
            title: 'Review Tab',
            provider: AiProvider.Codex,
            model: 'gpt-5.4',
            status: ThreadStatus.Idle,
            authMethodId: 'work-plan',
        };
        const orphanedTab: Thread = {
            ...childTab,
            id: 'orphaned-tab',
            parentThreadId: 'archived-parent',
        };
        const {context} = createTestContext([
            baseThread,
            otherThread,
            childTab,
            orphanedTab,
        ]);
        const result = await runTool({
            name: 'list_threads',
            input: {},
            context,
        });
        const listedThreads = assertWrap.isArray(assertWrap.hasKey(result, 'threads').threads);
        assert.deepEquals(
            listedThreads.map((thread) => {
                const entry = assertWrap.hasKeys(thread, [
                    'id',
                    'aiChatTabs',
                ]);
                return {
                    id: entry.id,
                    aiChatTabs: assertWrap.isArray(entry.aiChatTabs).map((tab) => {
                        return selectFrom(
                            assertWrap.hasKeys(tab, [
                                'id',
                                'parentThreadId',
                                'title',
                                'status',
                                'provider',
                                'model',
                                'authMethodName',
                            ]),
                            {
                                id: true,
                                parentThreadId: true,
                                title: true,
                                status: true,
                                provider: true,
                                model: true,
                                authMethodName: true,
                            },
                        );
                    }),
                };
            }),
            [
                {
                    id: baseThread.id,
                    aiChatTabs: [],
                },
                {
                    id: otherThread.id,
                    aiChatTabs: [
                        {
                            id: childTab.id,
                            parentThreadId: otherThread.id,
                            title: 'Review Tab',
                            status: ThreadStatus.Idle,
                            provider: AiProvider.Codex,
                            model: 'gpt-5.4',
                            authMethodName: 'Work plan',
                        },
                    ],
                },
            ],
        );
    });
});

describe('read_thread', () => {
    const childTab: Thread = {
        ...baseThread,
        id: 'side-chat-1',
        parentThreadId: otherThread.id,
        origin: ThreadOrigin.SideChat,
        title: 'Helper Tab',
        status: ThreadStatus.Idle,
    };

    it("lists a parent thread's nested AI Chat tabs", async () => {
        const {context} = createTestContext([
            baseThread,
            otherThread,
            childTab,
            {
                ...childTab,
                id: 'caller-tab',
                parentThreadId: baseThread.id,
            },
        ]);
        const result = await runTool({
            name: 'read_thread',
            input: {
                threadId: otherThread.id,
            },
            context,
        });
        assert.deepEquals(
            assertWrap.isArray(assertWrap.hasKey(result, 'aiChatTabs').aiChatTabs).map((tab) => {
                return selectFrom(
                    assertWrap.hasKeys(tab, [
                        'id',
                        'parentThreadId',
                        'title',
                    ]),
                    {
                        id: true,
                        parentThreadId: true,
                        title: true,
                    },
                );
            }),
            [
                {
                    id: childTab.id,
                    parentThreadId: otherThread.id,
                    title: 'Helper Tab',
                },
            ],
        );
    });

    it('reads an individual AI Chat tab by its id', async () => {
        const {context} = createTestContext([
            baseThread,
            otherThread,
            childTab,
        ]);
        const result = await runTool({
            name: 'read_thread',
            input: {
                threadId: childTab.id,
            },
            context: {
                ...context,
                calls: {
                    ...context.calls,
                    readThread({threadId}) {
                        assert.strictEquals(threadId, childTab.id);
                        return {
                            thread: childTab,
                            items: [
                                {
                                    id: 'item-1',
                                    threadId: childTab.id,
                                    turnId: 'turn-1',
                                    kind: ThreadItemKind.AssistantMessage,
                                    status: ThreadItemStatus.Completed,
                                    title: '',
                                    text: 'Tab reply.',
                                    order: 1,
                                    imagePaths: [],
                                    createdAt: 0,
                                    updatedAt: 0,
                                },
                            ],
                            requests: [],
                            hasEarlierItems: false,
                        };
                    },
                },
            },
        });
        const thread = assertWrap.hasKeys(assertWrap.hasKey(result, 'thread').thread, [
            'id',
            'parentThreadId',
            'title',
        ]);
        assert.deepEquals(
            {
                id: thread.id,
                parentThreadId: thread.parentThreadId,
                title: thread.title,
                aiChatTabs: assertWrap.hasKey(result, 'aiChatTabs').aiChatTabs,
                items: assertWrap.hasKey(result, 'items').items,
            },
            {
                id: childTab.id,
                parentThreadId: otherThread.id,
                title: 'Helper Tab',
                aiChatTabs: [],
                items: [
                    {
                        kind: ThreadItemKind.AssistantMessage,
                        status: ThreadItemStatus.Completed,
                        title: '',
                        text: 'Tab reply.',
                    },
                ],
            },
        );
    });

    it('omits nested AI Chat tabs when reading an archived thread', async () => {
        const archivedParent: Thread = {
            ...otherThread,
            archivedAt: 123,
        };
        const {context} = createTestContext([
            baseThread,
            archivedParent,
            childTab,
        ]);
        const result = await runTool({
            name: 'read_thread',
            input: {
                threadId: archivedParent.id,
            },
            context,
        });
        assert.deepEquals(assertWrap.hasKey(result, 'aiChatTabs').aiChatTabs, []);
    });
});

describe('send_to_thread', () => {
    it('names this thread and adds data as a JSON block', async () => {
        const {context, requests} = createTestContext([
            baseThread,
            {
                ...otherThread,
                runtimeMode: baseThread.runtimeMode,
            },
        ]);
        await runTool({
            name: 'send_to_thread',
            input: {
                threadId: otherThread.id,
                text: 'Review these files.',
                data: {
                    files: [
                        'login.ts',
                    ],
                },
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'sendMessage',
                request: {
                    threadId: otherThread.id,
                    text: [
                        'From thread caller, "Caller", which send_to_thread reaches.',
                        'Review these files.',
                        '```json\n{\n    "files": [\n        "login.ts"\n    ]\n}\n```',
                    ].join('\n\n'),
                },
            },
        ]);
    });

    it('refuses the calling thread', async () => {
        const {context} = createTestContext();
        await assert.throws(
            runTool({
                name: 'send_to_thread',
                input: {
                    threadId: baseThread.id,
                    text: 'Hello.',
                },
                context,
            }),
            {
                matchMessage: 'other threads only',
            },
        );
    });

    it('sends a message to a nested AI Chat tab by its id', async () => {
        const childTab: Thread = {
            ...baseThread,
            id: 'side-chat-1',
            parentThreadId: otherThread.id,
            origin: ThreadOrigin.SideChat,
            title: 'Helper Tab',
        };
        const {context, requests} = createTestContext([
            baseThread,
            otherThread,
            childTab,
        ]);
        await runTool({
            name: 'send_to_thread',
            input: {
                threadId: childTab.id,
                text: 'Check the diff.',
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'sendMessage',
                request: {
                    threadId: childTab.id,
                    text: [
                        'From thread caller, "Caller", which send_to_thread reaches.',
                        'Check the diff.',
                    ].join('\n\n'),
                },
            },
        ]);
    });

    it("refuses a thread in a mode above the caller's", async () => {
        const {context} = createTestContext();
        await assert.throws(
            runTool({
                name: 'send_to_thread',
                input: {
                    threadId: otherThread.id,
                    text: 'Hello.',
                },
                context,
            }),
            {
                matchMessage: 'asks the user less',
            },
        );
    });
});

describe('ask_user', () => {
    const applyOption = {
        label: 'Apply',
        description: 'Copy it into the live checkout.',
        preview: '```diff\n+fixed\n```',
    };
    const skipOption = {
        label: 'Skip',
        description: 'Leave the live checkout alone.',
    };
    const question = {
        header: 'Apply',
        question: 'Apply the patch?',
        options: [
            applyOption,
            skipOption,
        ],
    };

    it('shows the questions without waiting for answers', async () => {
        const {context, requests} = createTestContext();
        const result = await runTool({
            name: 'ask_user',
            input: {
                questions: [
                    question,
                ],
            },
            context,
        });
        assert.deepEquals(
            {
                ok: assertWrap.hasKey(result, 'ok').ok,
                requests,
            },
            {
                ok: true,
                requests: [
                    {
                        call: 'askQuestions',
                        request: {
                            threadId: baseThread.id,
                            questions: [
                                {
                                    ...question,
                                    isMultiSelect: false,
                                    options: [
                                        applyOption,
                                        {
                                            ...skipOption,
                                            preview: '',
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                ],
            },
        );
    });

    it('tells the agent to decide for itself when nobody watches the thread', async () => {
        const {context} = createTestContext();
        const result = await runTool({
            name: 'ask_user',
            input: {
                questions: [
                    question,
                ],
            },
            context: {
                ...context,
                askQuestions() {
                    return Promise.resolve(false);
                },
            },
        });
        assert.isFalse(assertWrap.hasKey(result, 'ok').ok);
    });
});

describe('interrupt_thread', () => {
    it('interrupts a nested AI Chat tab by its id', async () => {
        const childTab: Thread = {
            ...baseThread,
            id: 'side-chat-1',
            parentThreadId: otherThread.id,
            origin: ThreadOrigin.SideChat,
            title: 'Helper Tab',
        };
        const {context, requests} = createTestContext([
            baseThread,
            otherThread,
            childTab,
        ]);
        await runTool({
            name: 'interrupt_thread',
            input: {
                threadId: childTab.id,
            },
            context,
        });
        assert.deepEquals(requests, [
            {
                call: 'interrupt',
                request: {
                    threadId: childTab.id,
                },
            },
        ]);
    });

    it("refuses a thread in a mode above the caller's", async () => {
        const {context} = createTestContext();
        await assert.throws(
            runTool({
                name: 'interrupt_thread',
                input: {
                    threadId: otherThread.id,
                },
                context,
            }),
            {
                matchMessage: 'asks the user less',
            },
        );
    });
});

describe('set_watch_mode', () => {
    it('turns watch mode on for a sidebar folder', async () => {
        const {context, requests} = createTestContext();
        await runTool({
            name: 'set_watch_mode',
            input: {
                folder: baseThread.cwd,
                isEnabled: true,
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        {
                            ...folderInfoShape.default,
                            path: baseThread.cwd,
                        },
                    ]);
                },
            },
        });
        assert.deepEquals(requests, [
            {
                call: 'setWatchMode',
                request: {
                    folder: baseThread.cwd,
                    isEnabled: true,
                },
            },
        ]);
    });

    it("refuses a folder that isn't in the sidebar", async () => {
        const {context, requests} = createTestContext();
        await assert.throws(
            runTool({
                name: 'set_watch_mode',
                input: {
                    folder: '/review-copies/example/6600',
                    isEnabled: true,
                },
                context,
            }),
            {
                matchMessage: "isn't a folder in Agent Storm's sidebar",
            },
        );
        assert.isEmpty(requests);
    });
});

describe('move_to_worktree', () => {
    it('asks the user, moves only once the turn ends, then sends the continuation prompt', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await runTool({
            name: 'move_to_worktree',
            input: {
                isFreshThread: true,
                continuationPrompt: 'Carry on.',
            },
            context,
        });
        const callsDuringTurn = requests.map(({call}) => call);
        await Promise.all(afterTurnActions.map(async (action) => await action()));
        assert.deepEquals(
            {
                callsDuringTurn,
                callsAfterTurn: requests.map(({call}) => call),
            },
            {
                callsDuringTurn: [
                    'requestApproval',
                ],
                callsAfterTurn: [
                    'requestApproval',
                    'moveToWorktree',
                    'sendMessage',
                ],
            },
        );
    });

    it("starts a new thread from a plain checkout when this thread isn't fresh", async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        const result = await runTool({
            name: 'move_to_worktree',
            input: {
                isFreshThread: false,
                isRequestedByUser: true,
                continuationPrompt: 'Fix the login page.',
            },
            context,
        });
        assert.deepEquals(
            {
                outcome: assertWrap.hasKey(result, 'outcome').outcome,
                calls: requests.map(({call}) => call),
                afterTurnActionCount: afterTurnActions.length,
            },
            {
                outcome: MoveToWorktreeOutcome.StartedNewThread,
                calls: [
                    'createThread',
                ],
                afterTurnActionCount: 0,
            },
        );
    });

    it('leaves a thread in a plain checkout that worktrees are off for', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        const result = await runTool({
            name: 'move_to_worktree',
            input: {
                isFreshThread: true,
                isRequestedByUser: true,
                continuationPrompt: 'Fix the login page.',
            },
            context: {
                ...context,
                canCreateWorktree() {
                    return Promise.resolve(false);
                },
            },
        });
        assert.deepEquals(
            {
                outcome: assertWrap.hasKey(result, 'outcome').outcome,
                requests,
                afterTurnActionCount: afterTurnActions.length,
            },
            {
                outcome: MoveToWorktreeOutcome.StaysInCheckout,
                requests: [],
                afterTurnActionCount: 0,
            },
        );
    });

    it('skips asking when the user already asked for a worktree', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await runTool({
            name: 'move_to_worktree',
            input: {
                isFreshThread: true,
                isRequestedByUser: true,
            },
            context,
        });
        await Promise.all(afterTurnActions.map(async (action) => await action()));
        assert.deepEquals(
            requests.map(({call}) => call),
            [
                'moveToWorktree',
            ],
        );
    });

    it('branches from a worktree of the same repo when given a base folder', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await runTool({
            name: 'move_to_worktree',
            input: {
                isFreshThread: true,
                isRequestedByUser: true,
                baseFolder: '/repos/example-stacked',
                branchName: 'eng-12-fix-login',
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        {
                            ...folderInfoShape.default,
                            path: '/repos/example-stacked',
                            parentRepoPath: baseThread.repoPath,
                        },
                    ]);
                },
            },
        });
        await Promise.all(afterTurnActions.map(async (action) => await action()));
        assert.deepEquals(requests, [
            {
                call: 'moveToWorktree',
                request: {
                    threadId: baseThread.id,
                    folder: '/repos/example-stacked',
                    branchName: 'eng-12-fix-login',
                },
            },
        ]);
    });

    it("refuses a base folder that isn't a worktree of this repo", async () => {
        const {context, afterTurnActions} = createTestContext();
        await assert.throws(
            runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: true,
                    isRequestedByUser: true,
                    baseFolder: '/repos/unknown',
                },
                context,
            }),
            {
                matchMessage: "isn't a worktree",
            },
        );
        assert.isEmpty(afterTurnActions);
    });

    it('stays put when the user declines', async () => {
        const {context, afterTurnActions} = createTestContext();
        await assert.throws(
            runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: true,
                },
                context: {
                    ...context,
                    requestApproval() {
                        return Promise.resolve(ApprovalDecision.Decline);
                    },
                },
            }),
            {
                matchMessage: 'declined',
            },
        );
        assert.isEmpty(afterTurnActions);
    });

    it("refuses a branchName that isn't a single folder name", async () => {
        const {context, afterTurnActions} = createTestContext();
        await assert.throws(
            runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: true,
                    isRequestedByUser: true,
                    branchName: 'someone/eng-12-fix-login',
                },
                context,
            }),
            {
                matchMessage: 'only letters, digits',
            },
        );
        assert.isEmpty(afterTurnActions);
    });

    it('refuses a branchName that git already has a branch or worktree for', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await assert.throws(
            runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: true,
                    isRequestedByUser: true,
                    branchName: 'eng-12-fix-login',
                },
                context: {
                    ...context,
                    isBranchNameTaken({name}) {
                        return Promise.resolve(name === 'eng-12-fix-login');
                    },
                },
            }),
            {
                matchMessage: 'already has a branch or worktree named eng-12-fix-login',
            },
        );
        assert.isEmpty(requests);
        assert.isEmpty(afterTurnActions);
    });

    it('checks the branch and moves from a worktree root when isFreshThread is omitted', async () => {
        const {context, requests, afterTurnActions} = createTestContext([
            {
                ...baseThread,
                userMessageCount: 2,
            },
        ]);
        const checkedFolders: string[] = [];
        await runTool({
            name: 'move_to_worktree',
            input: {
                branchName: 'eng-12-fix-login',
                continuationPrompt: 'Fix the login page.',
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        {
                            ...folderInfoShape.default,
                            path: baseThread.cwd,
                            isWorktreeRoot: true,
                        },
                        {
                            ...folderInfoShape.default,
                            path: `${baseThread.cwd}/dev`,
                            parentRepoPath: baseThread.cwd,
                        },
                    ]);
                },
                readCheckoutState() {
                    return Promise.resolve(undefined);
                },
                isBranchNameTaken({folder}) {
                    checkedFolders.push(folder);
                    return Promise.resolve(false);
                },
            },
        });
        assert.deepEquals(checkedFolders, [
            `${baseThread.cwd}/dev`,
        ]);
        await Promise.all(afterTurnActions.map(async (action) => await action()));
        assert.deepEquals(
            requests.map(({call}) => call),
            [
                'requestApproval',
                'moveToWorktree',
                'sendMessage',
            ],
        );
    });

    it('switches a worktree on the default branch to a new branch and stays in it', async () => {
        const devThread: Thread = {
            ...baseThread,
            repoPath: '/repos/bare-example',
            cwd: '/repos/bare-example/dev',
        };
        const {context, requests, afterTurnActions} = createTestContext([
            devThread,
        ]);
        const result = await runTool({
            name: 'move_to_worktree',
            input: {
                isFreshThread: true,
                branchName: 'eng-12-fix-login',
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        {
                            ...folderInfoShape.default,
                            path: devThread.cwd,
                            name: 'dev',
                            parentRepoPath: devThread.repoPath,
                            branch: 'dev',
                        },
                    ]);
                },
                readCheckoutState() {
                    return Promise.resolve({
                        isLinkedWorktree: true,
                        branch: 'dev',
                        isOnDefaultBranch: true,
                        hasUncommittedChanges: true,
                        commitsPastDefaultBranch: 0,
                    });
                },
            },
        });
        assert.deepEquals(
            {
                outcome: assertWrap.hasKey(result, 'outcome').outcome,
                requests,
                afterTurnActionCount: afterTurnActions.length,
            },
            {
                outcome: MoveToWorktreeOutcome.StaysInWorktree,
                requests: [
                    {
                        call: 'createBranch',
                        request: {
                            folder: devThread.cwd,
                            branch: 'eng-12-fix-login',
                        },
                    },
                ],
                afterTurnActionCount: 0,
            },
        );
    });

    describe('from a worktree', () => {
        /** A worktree made outside Agent Storm, such as by a worktree skill. */
        const skillThread: Thread = {
            ...baseThread,
            cwd: '/repos/example-skill-worktree',
        };
        const freshFolder: FolderInfo = {
            ...folderInfoShape.default,
            path: skillThread.cwd,
            name: 'example-skill-worktree',
            parentRepoPath: baseThread.repoPath,
            branch: 'example-skill-worktree',
            git: {
                dirty: false,
                notPushed: false,
            },
            prUrl: null,
        };

        const freshCheckout: CheckoutState = {
            isLinkedWorktree: true,
            branch: 'example-skill-worktree',
            isOnDefaultBranch: false,
            hasUncommittedChanges: false,
            commitsPastDefaultBranch: 0,
        };

        function createWorktreeContext({
            thread = skillThread,
            folders = [
                freshFolder,
            ],
            checkout = freshCheckout,
        }: Readonly<{
            thread?: Thread;
            folders?: ReadonlyArray<FolderInfo>;
            checkout?: CheckoutState;
        }> = {}) {
            const testContext = createTestContext([
                thread,
            ]);
            return {
                ...testContext,
                context: {
                    ...testContext.context,
                    listFolders() {
                        return Promise.resolve([
                            ...folders,
                        ]);
                    },
                    readCheckoutState() {
                        return Promise.resolve(checkout);
                    },
                } satisfies AgentToolContext,
            };
        }

        it('keeps a fresh thread in its worktree and renames its branch', async () => {
            const {context, requests, afterTurnActions} = createWorktreeContext();
            const result = await runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: true,
                    branchName: 'eng-12-fix-login',
                },
                context,
            });
            assert.deepEquals(
                {
                    outcome: assertWrap.hasKey(result, 'outcome').outcome,
                    requests,
                    afterTurnActionCount: afterTurnActions.length,
                },
                {
                    outcome: MoveToWorktreeOutcome.StaysInWorktree,
                    requests: [
                        {
                            call: 'renamePlaceholderBranch',
                            request: {
                                threadId: skillThread.id,
                                branch: 'eng-12-fix-login',
                            },
                        },
                    ],
                    afterTurnActionCount: 0,
                },
            );
        });

        it('keeps a fresh thread in its worktree when stacking on a base folder', async () => {
            const {context, requests, afterTurnActions} = createWorktreeContext({
                folders: [
                    freshFolder,
                    {
                        ...folderInfoShape.default,
                        path: '/repos/example-stacked',
                        parentRepoPath: baseThread.repoPath,
                    },
                ],
            });
            const result = await runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: true,
                    isRequestedByUser: true,
                    continuationPrompt: 'Fix the login page.',
                    baseFolder: '/repos/example-stacked',
                },
                context,
            });
            assert.deepEquals(
                {
                    outcome: assertWrap.hasKey(result, 'outcome').outcome,
                    requests,
                    afterTurnActionCount: afterTurnActions.length,
                },
                {
                    outcome: MoveToWorktreeOutcome.StaysInWorktree,
                    requests: [
                        {
                            call: 'resetBranch',
                            request: {
                                folder: skillThread.cwd,
                                baseFolder: '/repos/example-stacked',
                            },
                        },
                    ],
                    afterTurnActionCount: 0,
                },
            );
        });

        it("stays in a worktree beside a plain checkout, which the sidebar doesn't list", async () => {
            const outcomes = await Promise.all(
                [
                    {
                        ...skillThread,
                        worktreeBranch: 'example-skill-worktree',
                    },
                    skillThread,
                ].map(async (thread) => {
                    const result = await runTool({
                        name: 'move_to_worktree',
                        input: {
                            isFreshThread: true,
                            isRequestedByUser: true,
                            continuationPrompt: 'Fix the login page.',
                        },
                        context: createWorktreeContext({
                            thread,
                            folders: [],
                        }).context,
                    });
                    return assertWrap.hasKey(result, 'outcome').outcome;
                }),
            );
            assert.deepEquals(outcomes, [
                MoveToWorktreeOutcome.StaysInWorktree,
                MoveToWorktreeOutcome.StaysInWorktree,
            ]);
        });

        it("starts a new thread in a new worktree when this thread isn't fresh", async () => {
            const {context, requests, afterTurnActions} = createWorktreeContext();
            const result = await runTool({
                name: 'move_to_worktree',
                input: {
                    isFreshThread: false,
                    isRequestedByUser: true,
                    continuationPrompt: 'Fix the login page.',
                    branchName: 'eng-12-fix-login',
                },
                context,
            });
            assert.deepEquals(
                {
                    result: selectFrom(
                        assertWrap.hasKeys(result, [
                            'outcome',
                            'threadId',
                            'folder',
                        ]),
                        {
                            outcome: true,
                            threadId: true,
                            folder: true,
                        },
                    ),
                    requests,
                    afterTurnActionCount: afterTurnActions.length,
                },
                {
                    result: {
                        outcome: MoveToWorktreeOutcome.StartedNewThread,
                        threadId: 'created',
                        folder: '/repos/created-worktree',
                    },
                    requests: [
                        {
                            call: 'createThread',
                            request: {
                                folder: baseThread.repoPath,
                                provider: skillThread.provider,
                                customProviderId: skillThread.customProviderId,
                                model: skillThread.model,
                                effort: skillThread.effort,
                                speedTier: null,
                                isUltracodeEnabled: false,
                                runtimeMode: skillThread.runtimeMode,
                                text: 'Fix the login page.',
                                isInWorktree: true,
                                branchName: 'eng-12-fix-login',
                                isStartAwaited: true,
                                isSidebarThread: true,
                            },
                        },
                    ],
                    afterTurnActionCount: 0,
                },
            );
        });

        it('keeps a fresh thread in its worktree whatever it already changed there', async () => {
            const outcomes = await Promise.all(
                [
                    {
                        checkout: {
                            ...freshCheckout,
                            hasUncommittedChanges: true,
                        },
                    },
                    {
                        folders: [
                            {
                                ...freshFolder,
                                prUrl: 'https://github.com/example/example/pull/1',
                            },
                        ],
                    },
                    {
                        checkout: {
                            ...freshCheckout,
                            commitsPastDefaultBranch: 2,
                        },
                    },
                ].map(async (worktree) => {
                    const result = await runTool({
                        name: 'move_to_worktree',
                        input: {
                            isFreshThread: true,
                            isRequestedByUser: true,
                            continuationPrompt: 'Fix the login page.',
                        },
                        context: createWorktreeContext(worktree).context,
                    });
                    return assertWrap.hasKey(result, 'outcome').outcome;
                }),
            );
            assert.deepEquals(outcomes, [
                MoveToWorktreeOutcome.StaysInWorktree,
                MoveToWorktreeOutcome.StaysInWorktree,
                MoveToWorktreeOutcome.StaysInWorktree,
            ]);
        });

        it('leaves an existing worktree alone when isFreshThread is omitted', async () => {
            const {context, requests} = createWorktreeContext();
            await runTool({
                name: 'move_to_worktree',
                input: {
                    branchName: 'eng-12-fix-login',
                    continuationPrompt: 'Fix the login page.',
                },
                context,
            });
            assert.deepEquals(
                requests.map(({call}) => call),
                [
                    'requestApproval',
                    'createThread',
                ],
            );
        });

        it('requires a continuation prompt to start a new thread', async () => {
            const {context, requests} = createWorktreeContext();
            await assert.throws(
                runTool({
                    name: 'move_to_worktree',
                    input: {
                        isFreshThread: false,
                        isRequestedByUser: true,
                    },
                    context,
                }),
                {
                    matchMessage: 'continuationPrompt',
                },
            );
            assert.isEmpty(requests);
        });
    });
});

const worktreeThread: Thread = {
    ...baseThread,
    cwd: '/repos/example-worktree',
    worktreeBranch: 'example-worktree',
};

describe('archive_thread', () => {
    it('archives this thread with its worktree only once the turn ends', async () => {
        const {context, requests, afterTurnActions} = createTestContext([
            worktreeThread,
            otherThread,
        ]);
        await runTool({
            name: 'archive_thread',
            input: {
                deleteWorktree: true,
            },
            context,
        });
        const callsDuringTurn = requests.map(({call}) => call);
        await Promise.all(afterTurnActions.map(async (action) => await action()));
        assert.deepEquals(
            {
                callsDuringTurn,
                requestsAfterTurn: requests,
            },
            {
                callsDuringTurn: [],
                requestsAfterTurn: [
                    {
                        call: 'archiveThread',
                        request: {
                            threadId: worktreeThread.id,
                            deleteWorktree: true,
                        },
                    },
                ],
            },
        );
    });

    it('refuses to delete a worktree another thread works in', async () => {
        const {context} = createTestContext([
            worktreeThread,
            {
                ...otherThread,
                cwd: worktreeThread.cwd,
            },
        ]);
        await assert.throws(
            runTool({
                name: 'archive_thread',
                input: {
                    deleteWorktree: true,
                },
                context,
            }),
            {
                matchMessage: 'Another thread works in',
            },
        );
    });

    it("refuses another thread in a mode above the caller's", async () => {
        const {context, requests} = createTestContext();
        await assert.throws(
            runTool({
                name: 'archive_thread',
                input: {
                    threadId: otherThread.id,
                },
                context,
            }),
            {
                matchMessage: 'asks the user less',
            },
        );
        assert.isEmpty(requests);
    });
});
