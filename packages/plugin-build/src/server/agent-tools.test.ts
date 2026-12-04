import {type FolderInfo, folderInfoShape} from '@agent-storm/common';
import {type PluginCallHandlers} from '@agent-storm/core/server';
import {assert, assertWrap} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    AiProvider,
    ApprovalDecision,
    type buildApi,
    ReasoningEffort,
    RuntimeMode,
    type Thread,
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

const otherThread: Thread = {
    ...baseThread,
    id: 'other',
    runtimeMode: RuntimeMode.FullAccess,
};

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
                threads: [
                    ...threads,
                ],
                sideChats: [],
                paneThreads: [],
                repoActivity: [],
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
        moveToFolder(request) {
            requests.push({
                call: 'moveToFolder',
                request,
            });
            return {
                thread: {
                    ...baseThread,
                    cwd: request.folder,
                },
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
        setThreadKeywords({keywords}) {
            return Promise.resolve([
                ...keywords,
            ]);
        },
        listFolders() {
            return Promise.resolve([]);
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
        findFolderSkills() {
            return Promise.resolve({
                reviewSkill: '',
                triageSkill: '',
            });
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
                    repoPath: baseThread.repoPath,
                    provider: baseThread.provider,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: baseThread.speedTier,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Fix the build.',
                    isInWorktree: false,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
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
                    repoPath: baseThread.repoPath,
                    provider: baseThread.provider,
                    model: baseThread.model,
                    effort: baseThread.effort,
                    speedTier: null,
                    runtimeMode: baseThread.runtimeMode,
                    text: 'Fix the build.',
                    isInWorktree: false,
                    isOpenWorktreeSkillUsed: false,
                    branchName: undefined,
                    isStartAwaited: true,
                    isSidebarThread: true,
                },
            },
        ]);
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

describe('send_to_thread', () => {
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
    const question = {
        header: 'Apply',
        question: 'Apply the patch?',
        options: [
            {
                label: 'Apply',
                description: 'Copy it into the live checkout.',
            },
            {
                label: 'Skip',
                description: 'Leave the live checkout alone.',
            },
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
                                    options: question.options.map((option) => {
                                        return {
                                            ...option,
                                            preview: '',
                                        };
                                    }),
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

describe('move_to_worktree', () => {
    it('asks the user, moves only once the turn ends, then sends the continuation prompt', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await runTool({
            name: 'move_to_worktree',
            input: {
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

    it('skips asking when the user already asked for a worktree', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await runTool({
            name: 'move_to_worktree',
            input: {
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
                    baseFolder: '/repos/example-stacked',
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
                input: {},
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

    it("checks a worktree root's branch names from one of its worktrees", async () => {
        const {context} = createTestContext();
        const checkedFolders: string[] = [];
        await runTool({
            name: 'move_to_worktree',
            input: {
                isRequestedByUser: true,
                branchName: 'eng-12-fix-login',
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
                outcome: MoveToWorktreeOutcome.StaysInFreshWorktree,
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

        it('stays in a worktree with no work yet and renames its branch', async () => {
            const {context, requests, afterTurnActions} = createWorktreeContext();
            const result = await runTool({
                name: 'move_to_worktree',
                input: {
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
                    outcome: MoveToWorktreeOutcome.StaysInFreshWorktree,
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

        it('stays in a worktree with no work yet when stacking on a base folder', async () => {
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
                    outcome: MoveToWorktreeOutcome.StaysInFreshWorktree,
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
                MoveToWorktreeOutcome.StaysInFreshWorktree,
                MoveToWorktreeOutcome.StaysInFreshWorktree,
            ]);
        });

        it('starts a new thread in a new worktree when this one has commits', async () => {
            const {context, requests, afterTurnActions} = createWorktreeContext({
                checkout: {
                    ...freshCheckout,
                    commitsPastDefaultBranch: 2,
                },
            });
            const result = await runTool({
                name: 'move_to_worktree',
                input: {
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
                                repoPath: baseThread.repoPath,
                                provider: skillThread.provider,
                                model: skillThread.model,
                                effort: skillThread.effort,
                                speedTier: null,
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

        it('counts uncommitted changes, a PR, and an unknown default branch as work', async () => {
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
                            commitsPastDefaultBranch: undefined,
                        },
                    },
                ].map(async (worktree) => {
                    const result = await runTool({
                        name: 'move_to_worktree',
                        input: {
                            isRequestedByUser: true,
                            continuationPrompt: 'Fix the login page.',
                        },
                        context: createWorktreeContext(worktree).context,
                    });
                    return assertWrap.hasKey(result, 'outcome').outcome;
                }),
            );
            assert.deepEquals(outcomes, [
                MoveToWorktreeOutcome.StartedNewThread,
                MoveToWorktreeOutcome.StartedNewThread,
                MoveToWorktreeOutcome.StartedNewThread,
            ]);
        });

        it('requires a continuation prompt to start a new thread', async () => {
            const {context, requests} = createWorktreeContext({
                checkout: {
                    ...freshCheckout,
                    commitsPastDefaultBranch: 1,
                },
            });
            await assert.throws(
                runTool({
                    name: 'move_to_worktree',
                    input: {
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

describe('move_to_folder', () => {
    const listedFolder = {
        ...folderInfoShape.default,
        path: '/repos/other',
    };

    it("refuses a folder that isn't in the sidebar", async () => {
        const {context, afterTurnActions} = createTestContext();
        await assert.throws(
            runTool({
                name: 'move_to_folder',
                input: {
                    folder: '/repos/unknown',
                },
                context: {
                    ...context,
                    listFolders() {
                        return Promise.resolve([
                            listedFolder,
                        ]);
                    },
                },
            }),
            {
                matchMessage: "isn't a folder",
            },
        );
        assert.isEmpty(afterTurnActions);
    });

    it('refuses to move a thread out of its own worktree', async () => {
        const {context, afterTurnActions} = createTestContext([
            {
                ...baseThread,
                worktreeBranch: 'example-worktree',
            },
        ]);
        await assert.throws(
            runTool({
                name: 'move_to_folder',
                input: {
                    folder: listedFolder.path,
                },
                context: {
                    ...context,
                    listFolders() {
                        return Promise.resolve([
                            listedFolder,
                        ]);
                    },
                },
            }),
            {
                matchMessage: 'create_thread',
            },
        );
        assert.isEmpty(afterTurnActions);
    });

    it('moves only once the turn ends', async () => {
        const {context, requests, afterTurnActions} = createTestContext();
        await runTool({
            name: 'move_to_folder',
            input: {
                folder: listedFolder.path,
            },
            context: {
                ...context,
                listFolders() {
                    return Promise.resolve([
                        listedFolder,
                    ]);
                },
            },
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
                        call: 'moveToFolder',
                        request: {
                            threadId: baseThread.id,
                            folder: listedFolder.path,
                        },
                    },
                ],
            },
        );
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
