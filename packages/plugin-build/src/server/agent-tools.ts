import {
    findNearestFolderSetting,
    finishedPrStatuses,
    type FolderInfo,
    sidebarThreadOrigins,
} from '@agent-storm/common';
import {type PluginCallHandlers, type PluginServerHost} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {
    getEnumValues,
    type PartialWithUndefined,
    selectFrom,
    type SelectFrom,
} from '@augment-vir/common';
import {assertValidShape} from 'object-shape-tester';
import {type JSONSchema, mapSchemaToShape} from 'schema-vir';
import {
    AiProvider,
    ApprovalDecision,
    type ApprovalRequest,
    type buildApi,
    ReasoningEffort,
    RuntimeMode,
    type Thread,
    ThreadItemKind,
    ThreadOrigin,
    type UserQuestion,
    usesCustomProvider,
} from '../build-api.js';
import {findListedModel} from '../util/provider-model.js';
import {resolveReviewSkill} from './review-skill.js';
import {createWorktreeName} from './thread-names.js';
import {type ThreadStore} from './thread-store.js';

/** What Agent Storm's tools reach the plugin through. */
export type AgentToolContext = Readonly<{
    calls: PluginCallHandlers<typeof buildApi>;
    findThread: ThreadStore['findThread'];
    isThreadActive: ThreadStore['isThreadActive'];
    assertThreadVisible: ThreadStore['assertThreadVisible'];
    runAsOwner: PluginServerHost['runAsOwner'];
    setThreadKeywords: ThreadStore['setThreadKeywords'];
    findSessionDetails: ThreadStore['findSessionDetails'];
    loadSettings: PluginServerHost['loadSettings'];
    loadFolderSettings: PluginServerHost['loadFolderSettings'];
    listFolders: PluginServerHost['listFolders'];
    canCreateWorktree: PluginServerHost['canCreateWorktree'];
    setWatchMode: PluginServerHost['setWatchMode'];
    /**
     * The name of the saved auth method the thread's provider logs in with now, which is its plan
     * login's fallback while that plan is spent. Empty when it logs in without a saved one. Never
     * the method's secret.
     */
    findAuthMethodName(thread: Readonly<Thread>): Promise<string>;
    /** Asks the thread's user to approve something and waits, whatever the thread's runtime mode. */
    requestApproval(
        params: Readonly<
            SelectFrom<
                ApprovalRequest,
                {threadId: true; title: true; detail: true; reason: true}
            > & {
                signal: AbortSignal | undefined;
            }
        >,
    ): Promise<ApprovalDecision>;
    /**
     * Shows `questions` in the thread without waiting for their answers, which reach the thread as
     * the user's next message. Resolves to false, showing nothing, when nobody watches the thread.
     */
    askQuestions(
        params: Readonly<{
            threadId: string;
            questions: ReadonlyArray<Readonly<UserQuestion>>;
        }>,
    ): Promise<boolean>;
    /**
     * Adds a message to the thread that shows the image files at `imagePaths` under `caption`.
     * Rejects a path that isn't an absolute path to a readable image file.
     */
    showImages(
        params: Readonly<{
            threadId: string;
            imagePaths: ReadonlyArray<string>;
            /** Markdown. */
            caption: string;
        }>,
    ): Promise<void>;
    /**
     * Shows the file at `path`, absolute or relative to the thread's folder, in a Viewer tab beside
     * the thread's chat in every open window, and returns its absolute path. Rejects a file the
     * Viewer can't show.
     */
    showFile(
        params: Readonly<{
            threadId: string;
            path: string;
        }>,
    ): Promise<string>;
    /** Opens the side chat `threadId` as a tab beside its parent thread's chat in every open window. */
    showSideChat(
        params: Readonly<{
            threadId: string;
            parentThreadId: string;
        }>,
    ): void;
    /**
     * Reads git's own view of the checkout at `folder`, which covers worktrees the sidebar doesn't
     * list. Undefined when `folder` isn't inside a git work tree, such as a worktree root's own
     * folder.
     */
    readCheckoutState(folder: string): Promise<CheckoutState | undefined>;
    /**
     * Whether the repo at `folder` already has a local branch named `name` or a worktree whose
     * folder is named `name`. Either makes a new worktree by that name reuse old work instead of
     * starting fresh.
     */
    isBranchNameTaken(params: Readonly<{folder: string; name: string}>): Promise<boolean>;
    /**
     * Renames the thread's worktree branch to `branch` while that branch still has a placeholder
     * name and hasn't been pushed, and returns whether it did.
     */
    renamePlaceholderBranch(params: Readonly<{threadId: string; branch: string}>): Promise<boolean>;
    /**
     * Checks out a new branch named `branch` at the checkout's current commit, keeping its
     * uncommitted changes. Rejects a name the repo already has a branch for.
     */
    createBranch(params: Readonly<{folder: string; branch: string}>): Promise<void>;
    /**
     * Moves the branch checked out at `folder` to `baseFolder`'s current commit, keeping its
     * uncommitted changes. Rejects a move that would overwrite them.
     */
    resetBranch(params: Readonly<{folder: string; baseFolder: string}>): Promise<void>;
    /**
     * Runs `action` once the thread's current turn ends. A tool that stops the thread's own session
     * waits for this, since stopping it mid-turn would end the very call running the tool.
     */
    runAfterTurn(threadId: string, action: () => Promise<void>): void;
}>;

/** A git checkout's state, as `AgentToolContext.readCheckoutState` reads it. */
export type CheckoutState = {
    /** A worktree added with `git worktree add`, rather than a repo's main checkout. */
    isLinkedWorktree: boolean;
    /** Empty when `HEAD` is detached. */
    branch: string;
    /**
     * On the repo's default branch, as a bare-layout repo's main worktree is. That's the branch
     * `origin/HEAD` points to, else the branch checked out in the repo's main checkout or bare
     * repo.
     */
    isOnDefaultBranch: boolean;
    /** Counts untracked files too. */
    hasUncommittedChanges: boolean;
    /** Undefined when the repo has no default branch to count from. */
    commitsPastDefaultBranch: number | undefined;
};

/** Throws when `branchName` isn't usable as both a worktree's folder name and its branch name. */
function assertValidBranchName(branchName: string | undefined) {
    if (branchName && !/^[a-zA-Z0-9][\w.-]*$/.test(branchName)) {
        throw new Error(
            `branchName "${branchName}" names both the worktree's folder and its branch, so it may hold only letters, digits, '.', '_', and '-', starting with a letter or digit.`,
        );
    }
}

/**
 * Covers worktrees made outside Agent Storm too, such as by a worktree skill, which
 * `worktreeBranch` misses.
 */
function isInWorktree({
    thread,
    folders,
}: Readonly<{
    thread: Readonly<Thread>;
    folders: ReadonlyArray<Readonly<FolderInfo>>;
}>) {
    return (
        !!thread.worktreeBranch ||
        folders.some((folder) => folder.path === thread.cwd && !!folder.parentRepoPath)
    );
}

/**
 * Which case `move_to_worktree` took. A fresh thread, one whose first message asked for the work,
 * always keeps the work, and any other thread hands it to a new thread, unless no worktree can be
 * made.
 */
export enum MoveToWorktreeOutcome {
    /** A fresh thread in a checkout or a worktree root moves into a new worktree after its turn. */
    MovesAfterTurn = 'movesAfterTurn',
    /**
     * A fresh thread already in a worktree stays there with whatever it changed, after switching a
     * worktree on the default branch to a new branch.
     */
    StaysInWorktree = 'staysInWorktree',
    /** A thread that isn't fresh stays put while a new thread does the work in a new worktree. */
    StartedNewThread = 'startedNewThread',
    /**
     * A thread in a plain checkout, which can't have worktrees while the setting for those is off,
     * stays there and does the work itself.
     */
    StaysInCheckout = 'staysInCheckout',
}

/** One MCP tool, as the tool server lists and runs it. */
export type AgentTool = Readonly<{
    name: string;
    description: string;
    inputSchema: Exclude<JSONSchema, boolean> & {
        type: 'object';
    };
    /** Lets the tool run without asking the user, whatever the thread's runtime mode. */
    isReadOnly: boolean;
    /**
     * The tool asks the user itself, in every runtime mode, so providers run it without their own
     * prompt.
     */
    asksForApproval?: boolean | undefined;
    run(
        params: Readonly<{
            /** The id of the thread whose agent called the tool. */
            callerId: string;
            input: unknown;
            context: AgentToolContext;
            /** Aborts when the agent stops waiting for the tool. */
            signal: AbortSignal;
        }>,
    ): Promise<unknown>;
}>;

/** Checks the tool's input against `inputSchema` before `run` gets it. */
function defineAgentTool<const Schema extends AgentTool['inputSchema']>({
    inputSchema,
    run,
    ...tool
}: Readonly<
    SelectFrom<
        AgentTool,
        {name: true; description: true; isReadOnly: true; asksForApproval: true}
    > & {
        inputSchema: Schema;
        run(
            params: Readonly<{
                callerId: string;
                input: ReturnType<typeof mapSchemaToShape<Schema>>['runtimeType'];
                context: AgentToolContext;
                signal: AbortSignal;
            }>,
        ): Promise<unknown>;
    }
>): AgentTool {
    const inputShape = mapSchemaToShape(inputSchema);
    return {
        ...tool,
        inputSchema,
        async run({input, ...params}) {
            assertValidShape(input, inputShape);
            return await run({
                ...params,
                input,
            });
        },
    };
}

/** Higher ranks let the agent do more without asking. */
const runtimeModeRanks: Readonly<Record<RuntimeMode, number>> = {
    [RuntimeMode.Supervised]: 0,
    [RuntimeMode.AutoAcceptEdits]: 1,
    [RuntimeMode.Auto]: 2,
    [RuntimeMode.FullAccess]: 3,
};

/** Keeps an agent from getting work done in a mode that asks the user less than its own does. */
function assertWithinCallerMode({
    caller,
    runtimeMode,
}: Readonly<{caller: Readonly<Thread>; runtimeMode: RuntimeMode}>) {
    if (runtimeModeRanks[runtimeMode] > runtimeModeRanks[caller.runtimeMode]) {
        throw new Error(
            `This thread runs in ${caller.runtimeMode} mode, so it can't use a thread in ${runtimeMode} mode, which asks the user less.`,
        );
    }
}

function assertOtherThread({callerId, threadId}: Readonly<{callerId: string; threadId: string}>) {
    if (callerId === threadId) {
        throw new Error('This tool works on other threads only, not on this one.');
    }
}

/**
 * The sidebar thread whose tabs a side chat started from `threadId` joins: that thread, or the
 * parent of a side chat.
 */
async function findSideChatParent({
    threadId,
    context,
}: Readonly<{
    threadId: string;
    context: AgentToolContext;
}>) {
    await context.assertThreadVisible(threadId);
    const thread = await context.findThread(threadId);
    if (thread.parentThreadId) {
        return await context.findThread(thread.parentThreadId);
    } else if (sidebarThreadOrigins.includes(thread.origin)) {
        return thread;
    } else {
        throw new Error(
            `Thread ${threadId} isn't in the sidebar, so it has no tabs for a side chat. Pass a thread from list_threads as parentThreadId.`,
        );
    }
}

/**
 * Fills a tool's unset model settings from `base`. Keeps `base`'s model, effort, speed tier, and
 * ultracode only while the provider stays the same and no model is given, since they don't carry
 * across models.
 */
function resolveModelSettings({
    base,
    input,
}: Readonly<{
    base: Readonly<Thread>;
    input: Readonly<
        PartialWithUndefined<
            SelectFrom<
                Thread,
                {
                    provider: true;
                    model: true;
                    effort: true;
                    speedTier: true;
                    isUltracodeEnabled: true;
                }
            >
        >
    >;
}>) {
    const provider = input.provider || base.provider;
    const isBaseModel = provider === base.provider && !input.model;
    return {
        provider,
        /** A tool can't pick a custom provider, so one carries over only with its provider. */
        customProviderId: provider === base.provider ? base.customProviderId : null,
        model: input.model || (isBaseModel ? base.model : ''),
        effort: input.effort || (isBaseModel ? base.effort : null),
        /** An empty speed tier is standard speed, so it must not fall back to the base's. */
        speedTier: check.isDefined(input.speedTier)
            ? input.speedTier
            : isBaseModel
              ? base.speedTier
              : null,
        isUltracodeEnabled: input.isUltracodeEnabled ?? (isBaseModel && base.isUltracodeEnabled),
    };
}

/** Turning ultracode on for a model without it fails the provider's session, so fail here. */
async function assertUltracodeSupported({
    calls,
    provider,
    model,
}: Readonly<{
    calls: AgentToolContext['calls'];
    provider: AiProvider;
    model: string;
}>) {
    const {models} = await calls.listModels({
        provider,
    });
    const selectedModel = findListedModel(models, model);
    if (!selectedModel?.supportsUltracode) {
        const modelLabel = model || `The default ${provider} model`;
        throw new Error(
            `${modelLabel} doesn't support ultracode. Pick a model whose supportsUltracode is true in list_models.`,
        );
    }
}

async function summarizeThread({
    thread,
    context,
}: Readonly<{
    thread: Readonly<Thread>;
    context: AgentToolContext;
}>) {
    return {
        ...selectFrom(thread, {
            id: true,
            parentThreadId: true,
            title: true,
            repoPath: true,
            cwd: true,
            worktreeBranch: true,
            provider: true,
            model: true,
            effort: true,
            speedTier: true,
            isUltracodeEnabled: true,
            runtimeMode: true,
            status: true,
            updatedAt: true,
        }),
        authMethodName: await context.findAuthMethodName(thread),
    };
}

async function summarizeThreads({
    threads,
    context,
}: Readonly<{
    threads: ReadonlyArray<Readonly<Thread>>;
    context: AgentToolContext;
}>) {
    return await Promise.all(
        threads.map((thread) => {
            return summarizeThread({
                thread,
                context,
            });
        }),
    );
}

/** The item kinds `read_thread` returns unless asked for the thread's activity too. */
const conversationItemKinds = [
    ThreadItemKind.UserMessage,
    ThreadItemKind.AssistantMessage,
    ThreadItemKind.Notice,
    ThreadItemKind.QuestionAnswer,
];

const otherThreadIdSchema = {
    type: 'string',
    description:
        "The thread's or AI Chat tab's id, from list_threads (including a thread's aiChatTabs) or read_thread.",
} as const;

const optionalThreadIdSchema = {
    type: 'string',
    description:
        "The thread's or AI Chat tab's id, from list_threads (including a thread's aiChatTabs) or read_thread. Omit for this thread.",
} as const;

const providerSchema = {
    type: 'string',
    enum: getEnumValues(AiProvider).filter((provider) => !usesCustomProvider[provider]),
} as const;

const effortSchema = {
    type: 'string',
    enum: getEnumValues(ReasoningEffort),
    description: "One of the model's supportedEfforts, from list_models.",
} as const;

const runtimeModeSchema = {
    type: 'string',
    enum: getEnumValues(RuntimeMode),
    description:
        "How much the agent may do without asking the user, least to most. It cannot exceed this thread's own mode.",
} as const;

const modelSchema = {
    type: 'string',
    description:
        "A model id from list_models. Defaults to the thread's current model when the provider stays the same, else the provider's default model.",
} as const;

const speedTierSchema = {
    type: 'string',
    description: "One of the model's speedTiers ids, from list_models. Empty for standard speed.",
} as const;

const ultracodeSchema = {
    type: 'boolean',
    description:
        "Keeps dynamic workflow orchestration on for every turn, at any effort. Only a model whose supportsUltracode is true, from list_models, accepts it. Unset keeps the thread's setting when its model doesn't change.",
} as const;

/** What both providers show their agent about Agent Storm's tools as a whole. */
export const agentToolInstructions = [
    'Agent Storm is the app running this chat. These tools act on its chat threads, this one included, and on the folders in its sidebar.',
    "Before changing files, find this thread's folder with list_folders. In a plain checkout (isWorktreeRoot false and no parentRepoPath), change files right there, and use move_to_worktree only when the user asks for a worktree, which makes none unless Agent Storm's settings allow worktrees of plain checkouts. In a worktree root (isWorktreeRoot true), call move_to_worktree first. To start work in a new worktree from any folder, call move_to_worktree once and follow what it returns: a fresh thread, one whose first message asked for this work, moves out of a checkout or worktree root, or stays in the worktree it is already in along with everything it changed there, while a thread that talked about or did anything else first stays put and a new thread does the work in a new worktree. Do a helper task for this thread's own work, such as reading or reviewing part of it, in your own subagents, never in a new thread, and in an AI Chat tab from create_thread with parentThreadId set to this thread only when you have no subagents. A thread in a worktree never leaves it: work for an existing worktree goes to an AI Chat tab in the thread that works there, from create_thread with parentThreadId set to that thread, or to a new thread from create_thread with repoPath set to that worktree's folder when no thread works there. Separate work goes to a new thread from create_thread, which follows the same rule as this thread: from a plain checkout, leave isInWorktree unset so the new thread works in that checkout, unless the user asks for a worktree and Agent Storm's settings allow worktrees of plain checkouts; from a worktree root or one of its worktrees, set isInWorktree. Make worktrees only with move_to_worktree or create_thread, never with `git worktree add`, and change files only inside this thread's folder: the user finds a thread's changes through its folder.",
    "A failed call to one of these tools doesn't mean they're unavailable: an error that says to retry, such as a hook error after Agent Storm reconnects, means call the same tool again. If a call keeps failing, tell the user and stop rather than doing its job some other way.",
    "Once this thread's main task is clear, and again if it changes, call set_thread_keywords with words the user might search for to find this thread after it's archived: the product areas, components, tickets, and problems the work is about, beyond the words already in its title.",
    "When this thread's first message refers to work described elsewhere instead of stating it, such as in a linked Slack thread, ticket, or document, call rename_thread with a 1 to 4 word title for the whole task as soon as you have read that description.",
    "Tools that restart or stop this thread's session (move_to_worktree when it moves this thread, archive_thread on this thread, and configure_thread changing this thread's model) take effect when your turn ends, so call them last and then end your turn.",
    'Show local artifacts directly. Call show_image for inline images and show_file to open supported files in a Viewer tab. Never substitute Markdown links or file paths for showing the artifact, even in final replies.',
    'When you need the user to approve or decide something, ask through ask_user rather than ending your reply with a question: the sidebar shows a thread as waiting on the user only while its questions are open. If the user replies with a question or objection instead of a choice, answer it in chat and end your turn without asking again.',
    "When finishing changes or pushing to a PR, follow your worktree's onWorkComplete instructions from list_folders. Call list_folders again if the user approves a push in a later turn.",
].join(' ');

export const agentTools: ReadonlyArray<AgentTool> = [
    defineAgentTool({
        name: 'show_image',
        description:
            "Shows the user image files inline in this thread's chat, as a message of their own. Use it for a screenshot, chart, or any other image the user should see. The images aren't sent back to you.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                paths: {
                    type: 'array',
                    items: {
                        type: 'string',
                    },
                    minItems: 1,
                    description: 'Absolute paths of PNG, JPEG, GIF, WebP, or SVG files.',
                },
                caption: {
                    type: 'string',
                    description: 'Markdown to show above the images.',
                },
            },
            required: [
                'paths',
            ],
        },
        async run({callerId, input, context}) {
            await context.showImages({
                threadId: callerId,
                imagePaths: input.paths,
                caption: input.caption || '',
            });
            return {
                ok: true,
            };
        },
    }),
    defineAgentTool({
        name: 'show_file',
        description:
            "Opens an HTML, Markdown, CSV, TSV, or image file in a Viewer tab in the right column of this thread's tabs, beside the chat, adding that column when there is none. Use it for a report, mockup, diagram, data file, or anything else the user should see rendered rather than read as source. A CSV or TSV file shows as a table. The tab reloads the file while it's shown, so rewriting the file updates it. An HTML page can link CSS, scripts, images, and other files by relative path, as long as they're in its folder or beneath it. Scripts run in a sandbox that can't reach the app.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                path: {
                    type: 'string',
                    description:
                        "Absolute, starting with ~/, or relative to this thread's folder. An .html, .htm, .md, .markdown, .csv, .tsv, or image file.",
                },
            },
            required: [
                'path',
            ],
        },
        async run({callerId, input, context}) {
            return {
                ok: true,
                path: await context.showFile({
                    threadId: callerId,
                    path: input.path,
                }),
            };
        },
    }),
    defineAgentTool({
        name: 'ask_user',
        description:
            "Shows the user questions in this thread's chat, each with options to pick from or a typed answer, and returns without their answers. End your turn right after calling it, without repeating the questions in your reply: the answers arrive as the user's next message. Until then, the sidebar shows this thread as waiting on the user.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                questions: {
                    type: 'array',
                    minItems: 1,
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            header: {
                                type: 'string',
                                description: 'A few words naming the question.',
                            },
                            question: {
                                type: 'string',
                            },
                            isMultiSelect: {
                                type: 'boolean',
                                description:
                                    'Lets the user pick any number of options instead of exactly one.',
                            },
                            options: {
                                type: 'array',
                                minItems: 2,
                                items: {
                                    type: 'object',
                                    additionalProperties: false,
                                    properties: {
                                        label: {
                                            type: 'string',
                                        },
                                        description: {
                                            type: 'string',
                                        },
                                        preview: {
                                            type: 'string',
                                            description:
                                                'Markdown shown under the option, such as a mockup or code, for comparing options.',
                                        },
                                    },
                                    required: [
                                        'label',
                                        'description',
                                    ],
                                },
                            },
                        },
                        required: [
                            'header',
                            'question',
                            'options',
                        ],
                    },
                },
            },
            required: [
                'questions',
            ],
        },
        async run({callerId, input, context}) {
            const isShown = await context.askQuestions({
                threadId: callerId,
                questions: input.questions.map((question) => {
                    return {
                        ...question,
                        isMultiSelect: !!question.isMultiSelect,
                        options: question.options.map((option) => {
                            return {
                                ...option,
                                preview: option.preview || '',
                            };
                        }),
                    };
                }),
            });
            return isShown
                ? {
                      ok: true,
                      next: "End your turn now. The user's answers arrive as your next message.",
                  }
                : {
                      ok: false,
                      next: 'Nobody is watching this thread, so the questions were not shown. Decide for yourself and carry on.',
                  };
        },
    }),
    defineAgentTool({
        name: 'list_threads',
        description:
            "Lists Agent Storm's chat threads that aren't archived, latest activity first, and says which one is this thread. Each thread includes its nested AI Chat tabs in aiChatTabs (each with its own id, parentThreadId, title, status, provider, model, and authMethodName), which can be passed as threadId to read_thread, send_to_thread, interrupt_thread, and other thread tools. Each entry has its provider, model, and authMethodName: the name of the saved login its provider uses, empty for none.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {},
        },
        async run({callerId, context}) {
            const {threads, sideChats} = await context.calls.listThreads({});
            const sideChatsByParentId = Object.groupBy(
                sideChats.filter((sideChat) => !!sideChat.parentThreadId),
                (sideChat) => sideChat.parentThreadId || '',
            );
            return {
                thisThreadId: callerId,
                threads: await Promise.all(
                    threads.map(async (thread) => {
                        return {
                            ...(await summarizeThread({
                                thread,
                                context,
                            })),
                            aiChatTabs: await summarizeThreads({
                                threads: sideChatsByParentId[thread.id] || [],
                                context,
                            }),
                        };
                    }),
                ),
            };
        },
    }),
    defineAgentTool({
        name: 'read_thread',
        description:
            "Reads a thread's or AI Chat tab's settings, its nested AI Chat tabs (aiChatTabs), its messages, and any requests waiting on the user.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: optionalThreadIdSchema,
                includeActivity: {
                    type: 'boolean',
                    description:
                        "Also returns the thread's reasoning, commands, file changes, and other tool calls, not only its messages.",
                },
            },
        },
        async run({callerId, input, context}) {
            const {thread, items, requests} = await context.calls.readThread({
                threadId: input.threadId || callerId,
            });
            const aiChatTabs =
                thread.parentThreadId || thread.archivedAt
                    ? []
                    : (await context.calls.listThreads({})).sideChats.filter(
                          (sideChat) => sideChat.parentThreadId === thread.id,
                      );
            return {
                thread: await summarizeThread({
                    thread,
                    context,
                }),
                aiChatTabs: await summarizeThreads({
                    threads: aiChatTabs,
                    context,
                }),
                items: items
                    .filter((item) => {
                        return input.includeActivity || conversationItemKinds.includes(item.kind);
                    })
                    .map((item) => {
                        return selectFrom(item, {
                            kind: true,
                            status: true,
                            title: true,
                            text: true,
                        });
                    }),
                pendingRequests: requests.map((request) => {
                    return selectFrom(request, {
                        kind: true,
                        title: true,
                        reason: true,
                    });
                }),
            };
        },
    }),
    defineAgentTool({
        name: 'list_models',
        description: 'Lists the models a provider offers, with their efforts and speed tiers.',
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                provider: providerSchema,
            },
            required: [
                'provider',
            ],
        },
        async run({input, context}) {
            return await context.calls.listModels({
                provider: input.provider,
            });
        },
    }),
    defineAgentTool({
        name: 'list_folders',
        description:
            "Lists one repo's folders in Agent Storm's sidebar: its checkout and its worktrees, with each one's branch, git state, PR, watch mode, and its reviewSkill and triageSkill: the slash commands, with any arguments, that Agent Storm's worktree skills review and triage work in that folder with, each empty for none.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                repoPath: {
                    type: 'string',
                    description:
                        "Any folder of the repo, such as a thread's repoPath from list_threads. Defaults to this thread's checkout.",
                },
            },
        },
        async run({callerId, input, context}) {
            const [
                caller,
                folders,
                settings,
            ] = await Promise.all([
                context.findSessionDetails(callerId),
                context.listFolders(),
                context.loadSettings().catch(() => undefined),
            ]);
            const isUserChat =
                !caller.pluginLaunch?.isUnattended &&
                [
                    ThreadOrigin.User,
                    ThreadOrigin.SideChat,
                    ThreadOrigin.PaneChat,
                ].includes(caller.origin);
            const repoPath = input.repoPath || caller.repoPath;
            const rootPath =
                folders.find((folder) => folder.path === repoPath)?.parentRepoPath || repoPath;
            return {
                folders: await Promise.all(
                    folders
                        .filter((folder) => {
                            return folder.path === rootPath || folder.parentRepoPath === rootPath;
                        })
                        .map(async (folder) => {
                            const folderLayers = await context.loadFolderSettings(folder.path);
                            const reviewSkill = resolveReviewSkill({
                                folderLayers,
                                settings,
                                repoPath: folder.parentRepoPath || folder.path,
                            });
                            const includePushInstructions =
                                isUserChat &&
                                (settings?.askToPushPrChanges || reviewSkill) &&
                                folder.path === caller.cwd &&
                                folder.parentRepoPath &&
                                folder.prUrl &&
                                !finishedPrStatuses[folder.prStatus];
                            return {
                                ...selectFrom(folder, {
                                    path: true,
                                    name: true,
                                    parentRepoPath: true,
                                    isWorktreeRoot: true,
                                    branch: true,
                                    git: true,
                                    prUrl: true,
                                    prBaseBranch: true,
                                    prStatus: true,
                                    watchMode: true,
                                }),
                                reviewSkill,
                                triageSkill:
                                    findNearestFolderSetting(
                                        folderLayers,
                                        (folderSettings) => folderSettings.triageSkill,
                                    )?.trim() || '',
                                onWorkComplete: includePushInstructions
                                    ? [
                                          settings?.askToPushPrChanges &&
                                              'If your work on a direct user request leaves changes to push, use ask_user even with watch mode on. Ask whether to commit and push in one short question describing the main change in at most 15 words. Skip file lists and implementation details. Respect an answer already given.',
                                          reviewSkill &&
                                              'Once approved, run the reviewSkill for this worktree with its configured arguments before every push. Address every valid finding, fix validation failures and verify the fixes. If the review cannot run or anything remains unresolved, stop and explain without pushing.',
                                          'Only with user approval, stage your own changes and their review fixes by path, commit if needed and push to the PR branch.',
                                      ]
                                          .filter(Boolean)
                                          .join(' ')
                                    : undefined,
                            };
                        }),
                ),
            };
        },
    }),
    defineAgentTool({
        name: 'set_watch_mode',
        description:
            "Turns watch mode on or off for a folder in Agent Storm's sidebar. Turning it on starts over from a fresh check of the folder's PR, so it also restarts watch mode that stopped after an error.",
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                folder: {
                    type: 'string',
                    description: "The folder's path, from list_folders.",
                },
                isEnabled: {
                    type: 'boolean',
                },
            },
            required: [
                'folder',
                'isEnabled',
            ],
        },
        async run({input, context}) {
            if (!(await context.listFolders()).some((folder) => folder.path === input.folder)) {
                throw new Error(
                    `${input.folder} isn't a folder in Agent Storm's sidebar. Pass a folder from list_folders.`,
                );
            }
            await context.setWatchMode(input);
            return {
                ok: true,
            };
        },
    }),
    defineAgentTool({
        name: 'move_to_worktree',
        description: [
            "Starts this thread's work in a new git worktree, on a new branch, and runs the repo's post-worktree command there. Returns `outcome`, saying which of four cases happened, and a `message` to follow. Pass isFreshThread to decide whether this thread keeps the work or hands it to a new one.",
            `${MoveToWorktreeOutcome.MovesAfterTurn}: a fresh thread in a checkout or a worktree root moves into the new worktree when your turn ends, then gets continuationPrompt, so call this last and then end your turn.`,
            `${MoveToWorktreeOutcome.StaysInWorktree}: a fresh thread already in a worktree stays there, keeping every change and commit in it, so keep working right here in this same turn. A worktree on the default branch first switches to a new branch that keeps its uncommitted changes. With baseFolder, this thread's branch first moves to baseFolder's commit.`,
            `${MoveToWorktreeOutcome.StartedNewThread}: for a thread that isn't fresh, from any folder, a new thread starts in a new worktree with continuationPrompt as its first message, which this case requires, and this thread stays where it is. Returns its threadId and folder. End your turn.`,
            `${MoveToWorktreeOutcome.StaysInCheckout}: a thread in a plain checkout, while Agent Storm's settings don't allow worktrees of plain checkouts, gets no worktree and does the work right there in this same turn.`,
            "From an AI Chat tab, the move takes the thread whose tabs it's in, along with all its tabs. A tab or thread mid-turn finishes that turn in its old folder.",
            'Asks the user to approve making a worktree, unless they already asked for one, and fails if they decline.',
        ].join(' '),
        isReadOnly: false,
        asksForApproval: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                isFreshThread: {
                    type: 'boolean',
                    description:
                        "True when this work continues the thread's first request, including follow-up discussion and edits. Ignore messages from Agent Storm or a skill run. False when the thread discussed or did other work first. If omitted, the tool moves this thread from a checkout or worktree root and starts a separate thread from an existing worktree.",
                },
                continuationPrompt: {
                    type: 'string',
                    description:
                        'The work to do in the new worktree. Sent to this thread once it moves, or to the new thread as its first message. Omit to wait for the user after a move.',
                },
                branchName: {
                    type: 'string',
                    description:
                        "The new worktree's branch and folder name, made of letters, digits, '.', '_', and '-'. When a fresh thread stays in its worktree, renames that worktree's branch to it while the branch still has a placeholder name and hasn't been pushed. Defaults to a name from this thread's title.",
                },
                isRequestedByUser: {
                    type: 'boolean',
                    description:
                        "True when the user's own message asked for a worktree, such as by invoking a worktree skill or saying they want one. Skips asking the user to approve the worktree.",
                },
                baseFolder: {
                    type: 'string',
                    description:
                        "A worktree of this thread's repo, from list_folders, whose checked-out commit the new branch starts from. Use it to stack this work on that worktree's branch.",
                },
            },
        },
        async run({callerId, input, context, signal}) {
            const caller = await context.findThread(callerId);
            /** An AI Chat tab works in its thread's folder, so the tab's thread moves with it. */
            const thread = caller.parentThreadId
                ? await context.findThread(caller.parentThreadId)
                : caller;
            const folders = await context.listFolders();
            if (
                input.baseFolder &&
                !folders.some((folder) => {
                    return (
                        folder.path === input.baseFolder &&
                        folder.parentRepoPath === thread.repoPath
                    );
                })
            ) {
                throw new Error(
                    `${input.baseFolder} isn't a worktree of ${thread.repoPath} in Agent Storm's sidebar.`,
                );
            }
            assertValidBranchName(input.branchName);
            const checkout = await context.readCheckoutState(thread.cwd).catch(() => undefined);
            const isThreadInWorktree =
                checkout && !thread.worktreeBranch
                    ? checkout.isLinkedWorktree
                    : isInWorktree({
                          thread,
                          folders,
                      });
            const keepThread = input.isFreshThread ?? !isThreadInWorktree;
            if (!isThreadInWorktree && !(await context.canCreateWorktree(thread.cwd))) {
                return {
                    outcome: MoveToWorktreeOutcome.StaysInCheckout,
                    folder: thread.cwd,
                    message: `${thread.cwd} is a plain checkout and the "Allow worktrees of plain checkouts" setting is off, so no worktree was made. Do the work right here in this same turn: don't end your turn, and don't start another thread for it.`,
                };
            } else if (keepThread && isThreadInWorktree) {
                if (checkout?.isOnDefaultBranch) {
                    const branch = input.branchName || createWorktreeName(thread.title);
                    await context.createBranch({
                        folder: thread.cwd,
                        branch,
                    });
                    if (input.baseFolder) {
                        await context.resetBranch({
                            folder: thread.cwd,
                            baseFolder: input.baseFolder,
                        });
                    }
                    const baseCommitNote = input.baseFolder
                        ? `, at ${input.baseFolder}'s commit`
                        : '';
                    return {
                        outcome: MoveToWorktreeOutcome.StaysInWorktree,
                        folder: thread.cwd,
                        branch,
                        isBranchRenamed: false,
                        message: `This thread's worktree at ${thread.cwd} was on the default branch, ${checkout.branch}, so it switched to the new branch ${branch} there${baseCommitNote}, keeping its uncommitted changes. Do the work right here in this same turn: don't end your turn, and don't start another thread for it.`,
                    };
                }
                const isBranchRenamed = input.branchName
                    ? await context.renamePlaceholderBranch({
                          threadId: thread.id,
                          branch: input.branchName,
                      })
                    : false;
                if (input.baseFolder) {
                    await context.resetBranch({
                        folder: thread.cwd,
                        baseFolder: input.baseFolder,
                    });
                }
                const branch =
                    (await context.findThread(thread.id)).worktreeBranch ||
                    checkout?.branch ||
                    undefined;
                const baseCommitNote = input.baseFolder
                    ? `, with its branch moved to ${input.baseFolder}'s commit`
                    : '';
                return {
                    outcome: MoveToWorktreeOutcome.StaysInWorktree,
                    folder: thread.cwd,
                    branch,
                    isBranchRenamed,
                    message: [
                        `This thread is fresh and already in a worktree, at ${thread.cwd}, so it stays there${baseCommitNote}, keeping everything it changed. Do the work right here in this same turn: don't end your turn, and don't start another thread for it.`,
                        input.branchName && branch && branch !== input.branchName
                            ? `Its branch keeps the name ${branch}, since only a placeholder name that hasn't been pushed gets renamed.`
                            : '',
                    ]
                        .filter(Boolean)
                        .join(' '),
                };
            } else if (!keepThread && !input.continuationPrompt) {
                throw new Error(
                    "Call move_to_worktree again with continuationPrompt describing the work to do. It becomes the new thread's first message.",
                );
            } else if (
                input.branchName &&
                (folders.some((folder) => {
                    return (
                        folder.name === input.branchName &&
                        (folder.path === thread.repoPath ||
                            folder.parentRepoPath === thread.repoPath)
                    );
                }) ||
                    (await context
                        .isBranchNameTaken({
                            /** A worktree root's own folder may not be a git repo. */
                            folder: checkout
                                ? thread.cwd
                                : folders.find((folder) => folder.parentRepoPath === thread.cwd)
                                      ?.path || thread.cwd,
                            name: input.branchName,
                        })
                        .catch(() => false)))
            ) {
                throw new Error(
                    `${thread.repoPath} already has a branch or worktree named ${input.branchName}, so that work was started somewhere already. Pass a different branchName.`,
                );
            } else {
                const decision = input.isRequestedByUser
                    ? ApprovalDecision.Approve
                    : await context.requestApproval({
                          threadId: callerId,
                          title: keepThread
                              ? 'Move this thread to a new worktree'
                              : 'Start a new thread in a new worktree',
                          detail: [
                              keepThread ? thread.cwd : input.baseFolder || thread.repoPath,
                              keepThread && input.baseFolder
                                  ? `, branched from ${input.baseFolder}`
                                  : '',
                              input.branchName ? `, on branch ${input.branchName}` : '',
                          ].join(''),
                          reason: keepThread
                              ? 'Makes a new git worktree of this folder, on a new branch, and moves this thread into it.'
                              : 'Leaves this thread where it is and starts a new thread in a new git worktree on a new branch.',
                          signal,
                      });
                if (decision === ApprovalDecision.Decline) {
                    throw new Error('The user declined making a new worktree.');
                } else if (keepThread) {
                    context.runAfterTurn(callerId, async () => {
                        const {thread: movedThread} = await context.calls.moveToWorktree({
                            threadId: thread.id,
                            folder: input.baseFolder,
                            branchName: input.branchName,
                        });
                        if (input.continuationPrompt) {
                            await context.calls.sendMessage({
                                threadId: callerId,
                                text: [
                                    `This thread moved to a new worktree at ${movedThread.cwd}. Work there, using paths under that folder.`,
                                    input.continuationPrompt,
                                ].join('\n\n'),
                            });
                        }
                    });
                    return {
                        outcome: MoveToWorktreeOutcome.MovesAfterTurn,
                        message:
                            'This thread moves to a new worktree when your turn ends. End your turn now.',
                    };
                } else {
                    const {thread: newThread} = await context.calls.createThread({
                        folder: input.baseFolder || thread.repoPath,
                        provider: caller.provider,
                        customProviderId: caller.customProviderId,
                        model: caller.model,
                        effort: caller.effort,
                        /** Fast mode costs more, so it stays with the thread it was turned on in. */
                        speedTier: null,
                        isUltracodeEnabled: false,
                        runtimeMode: caller.runtimeMode,
                        text: input.continuationPrompt || '',
                        isInWorktree: true,
                        branchName: input.branchName,
                        isStartAwaited: true,
                        isSidebarThread: true,
                    });
                    return {
                        outcome: MoveToWorktreeOutcome.StartedNewThread,
                        threadId: newThread.id,
                        folder: newThread.cwd,
                        message: newThread.worktreeBranch
                            ? `Thread ${newThread.id} started in a new worktree at ${newThread.cwd} with continuationPrompt as its first message, and does the work there. End your turn now.`
                            : `Thread ${newThread.id} started with continuationPrompt as its first message, but making its worktree failed, so it works in ${newThread.cwd}. Tell the user, then end your turn.`,
                    };
                }
            }
        },
    }),
    defineAgentTool({
        name: 'create_thread',
        description:
            "Starts a new thread and sends it its first message. Returns once the thread has started, so a failed start shows in its status. Unset settings default to this thread's, except an unset speed tier, which is standard speed.",
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                text: {
                    type: 'string',
                    description: "The new thread's first message.",
                },
                repoPath: {
                    type: 'string',
                    description:
                        "The folder the thread works in, from list_folders: a checkout or one of its worktrees. Defaults to this thread's checkout. This thread's own worktree starts the thread as an AI Chat tab in this thread's tabs, the same as parentThreadId set to this thread.",
                },
                parentThreadId: {
                    type: 'string',
                    description:
                        "Starts the thread as an AI Chat tab in that thread's tabs instead of in the sidebar, working in that thread's folder. A thread from list_threads, or this one. Not with repoPath or isInWorktree.",
                },
                isInWorktree: {
                    type: 'boolean',
                    description:
                        "Makes a new worktree beside the thread's folder and sends the message there as it is. Leave unset for a plain checkout (isWorktreeRoot false and no parentRepoPath) unless the user asks for a worktree. A plain checkout gets one only when Agent Storm's settings allow it, and otherwise the thread starts in the checkout itself.",
                },
                branchName: {
                    type: 'string',
                    description:
                        "With isInWorktree, the new worktree's branch and folder name, made of letters, digits, '.', '_', and '-'. Defaults to a name from the thread's title.",
                },
                provider: providerSchema,
                model: modelSchema,
                effort: effortSchema,
                speedTier: speedTierSchema,
                isUltracodeEnabled: ultracodeSchema,
                runtimeMode: runtimeModeSchema,
            },
            required: [
                'text',
            ],
        },
        async run({callerId, input, context}) {
            if (input.parentThreadId && (input.repoPath || input.isInWorktree)) {
                throw new Error(
                    "A side chat works in its parent thread's folder, so pass parentThreadId without repoPath or isInWorktree.",
                );
            } else if (
                input.repoPath &&
                !(await context.listFolders()).some((folder) => folder.path === input.repoPath)
            ) {
                throw new Error(
                    `${input.repoPath} isn't a folder in Agent Storm's sidebar, so a thread there would add a new group to it. Pass a folder from list_folders as repoPath.`,
                );
            }
            assertValidBranchName(input.branchName);
            const caller = await context.findThread(callerId);
            const runtimeMode = input.runtimeMode || caller.runtimeMode;
            assertWithinCallerMode({
                caller,
                runtimeMode,
            });
            const modelSettings = resolveModelSettings({
                base: caller,
                input,
            });
            if (input.isUltracodeEnabled) {
                await assertUltracodeSupported({
                    calls: context.calls,
                    ...modelSettings,
                });
            }
            /**
             * A model that wants a helper for its own worktree's work tends to pass that worktree
             * as `repoPath`, which would add a sidebar thread the user can't place. A thread there
             * goes in this thread's tabs instead.
             */
            const parentThreadId =
                input.parentThreadId ||
                (!input.isInWorktree &&
                caller.cwd !== caller.repoPath &&
                input.repoPath === caller.cwd
                    ? caller.id
                    : undefined);
            const parent = parentThreadId
                ? await findSideChatParent({
                      threadId: parentThreadId,
                      context,
                  })
                : undefined;
            const {thread} = await context.calls.createThread({
                folder: parent ? parent.cwd || parent.repoPath : input.repoPath || caller.repoPath,
                ...modelSettings,
                /** Fast mode costs more, so it stays with the thread it was turned on in. */
                speedTier: input.speedTier || null,
                isUltracodeEnabled: !!input.isUltracodeEnabled,
                runtimeMode,
                text: input.text,
                isInWorktree: !!input.isInWorktree,
                /**
                 * Only a person or a bot's code may start the worktree skills, never a model's
                 * choice.
                 */
                isOpenWorktreeSkillUsed: false,
                branchName: input.branchName,
                isStartAwaited: true,
                parentThreadId: parent?.id,
                isSidebarThread: !parent,
            });
            if (parent) {
                context.showSideChat({
                    threadId: thread.id,
                    parentThreadId: parent.id,
                });
            }
            return {
                thread: await summarizeThread({
                    thread,
                    context,
                }),
            };
        },
    }),
    defineAgentTool({
        name: 'send_to_thread',
        description:
            "Sends a message to another thread or a specific AI Chat tab nested in a thread, whatever its provider or model, as if the user typed it, under a line naming this thread. Pass an AI Chat tab's id from list_threads or read_thread to message that tab directly. Starts the thread's agent if it isn't running.",
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: otherThreadIdSchema,
                text: {
                    type: 'string',
                },
                data: {
                    type: 'object',
                    additionalProperties: true,
                    description:
                        "Structured data for the other thread's agent, which gets it as a JSON block below text.",
                },
            },
            required: [
                'threadId',
                'text',
            ],
        },
        async run({callerId, input, context}) {
            assertOtherThread({
                callerId,
                threadId: input.threadId,
            });
            const caller = await context.findThread(callerId);
            assertWithinCallerMode({
                caller,
                runtimeMode: (await context.findThread(input.threadId)).runtimeMode,
            });
            return await context.calls.sendMessage({
                threadId: input.threadId,
                text: [
                    `From thread ${caller.id}, "${caller.title}", which send_to_thread reaches.`,
                    input.text,
                    input.data
                        ? [
                              '```json',
                              JSON.stringify(input.data, undefined, 4),
                              '```',
                          ].join('\n')
                        : '',
                ]
                    .filter(Boolean)
                    .join('\n\n'),
            });
        },
    }),
    defineAgentTool({
        name: 'interrupt_thread',
        description:
            "Stops another thread's or AI Chat tab's running turn, declining every request it has waiting on the user.",
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: otherThreadIdSchema,
            },
            required: [
                'threadId',
            ],
        },
        async run({callerId, input, context}) {
            assertOtherThread({
                callerId,
                threadId: input.threadId,
            });
            assertWithinCallerMode({
                caller: await context.findThread(callerId),
                runtimeMode: (await context.findThread(input.threadId)).runtimeMode,
            });
            await context.calls.interrupt(input);
            return {
                ok: true,
            };
        },
    }),
    defineAgentTool({
        name: 'rename_thread',
        description:
            "Changes a thread's title in Agent Storm's sidebar. Also renames the thread's worktree branch to match while that branch still has a placeholder name and hasn't been pushed.",
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: optionalThreadIdSchema,
                title: {
                    type: 'string',
                },
            },
            required: [
                'title',
            ],
        },
        async run({callerId, input, context}) {
            const {thread} = await context.calls.renameThread({
                threadId: input.threadId || callerId,
                title: input.title,
            });
            return {
                thread: await summarizeThread({
                    thread,
                    context,
                }),
            };
        },
    }),
    defineAgentTool({
        name: 'set_thread_keywords',
        description:
            "Replaces the words that Agent Storm's archived threads search finds a thread by, besides its title. The sidebar never shows them.",
        isReadOnly: true,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: optionalThreadIdSchema,
                keywords: {
                    type: 'array',
                    items: {
                        type: 'string',
                    },
                    description: 'Words or short phrases, such as a component name or ticket id.',
                },
            },
            required: [
                'keywords',
            ],
        },
        async run({callerId, input, context}) {
            return {
                keywords: await context.setThreadKeywords({
                    threadId: input.threadId || callerId,
                    keywords: input.keywords,
                }),
            };
        },
    }),
    defineAgentTool({
        name: 'archive_thread',
        description: [
            "Stops a thread and hides it from Agent Storm's sidebar.",
            'For this thread it happens when your turn ends, so call it last and then end your turn.',
        ].join(' '),
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: optionalThreadIdSchema,
                deleteWorktree: {
                    type: 'boolean',
                    description:
                        "Also deletes the thread's worktree folder, uncommitted changes included. Its branch stays. Fails if the thread isn't in its own worktree or another thread works in it.",
                },
            },
        },
        async run({callerId, input, context}) {
            const threadId = input.threadId || callerId;
            const thread = await context.findThread(threadId);
            if (threadId !== callerId) {
                assertWithinCallerMode({
                    caller: await context.findThread(callerId),
                    runtimeMode: thread.runtimeMode,
                });
            }
            if (input.deleteWorktree) {
                if (!thread.worktreeBranch) {
                    throw new Error("The thread isn't in its own worktree.");
                }
                const {threads} = await context.calls.listThreads({});
                if (threads.some((other) => other.id !== threadId && other.cwd === thread.cwd)) {
                    throw new Error(
                        `Another thread works in ${thread.cwd}, so its worktree can't be deleted.`,
                    );
                }
            }
            async function archive() {
                await context.calls.archiveThread({
                    threadId,
                    deleteWorktree: input.deleteWorktree,
                });
            }
            if (threadId !== callerId) {
                await archive();
                return {
                    ok: true,
                };
            }
            context.runAfterTurn(callerId, archive);
            return {
                message: 'This thread is archived when your turn ends. End your turn now.',
            };
        },
    }),
    defineAgentTool({
        name: 'configure_thread',
        description: [
            "Changes a thread's provider, model, effort, speed tier, ultracode, runtime mode, or folder. Unset settings stay as they are.",
            "A new model applies from the thread's next message. For this thread it applies when your turn ends. Switching another thread's provider while it runs stops its agent, and the new provider continues the turn from the chat's messages.",
            'A new runtime mode applies right away.',
        ].join(' '),
        isReadOnly: false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                threadId: optionalThreadIdSchema,
                provider: providerSchema,
                model: modelSchema,
                effort: effortSchema,
                speedTier: speedTierSchema,
                isUltracodeEnabled: ultracodeSchema,
                runtimeMode: runtimeModeSchema,
                folder: {
                    type: 'string',
                    description:
                        "A git worktree that already exists directly inside the thread's repo folder, such as one made outside Agent Storm, to move the thread into, along with its AI Chat tabs and their conversations. Only a thread outside any worktree moves, such as one left behind in a checkout converted into a worktree root. A thread mid-turn, this one included, finishes that turn in its old folder, so after moving this thread end your turn.",
                },
            },
        },
        async run({callerId, input, context}) {
            const threadId = input.threadId || callerId;
            const target = await context.findThread(threadId);
            if (input.folder) {
                await context.calls.moveToExistingWorktree({
                    /** An AI Chat tab works in its thread's folder, so the tab's thread moves. */
                    threadId: target.parentThreadId || threadId,
                    folder: input.folder,
                });
            }
            if (input.runtimeMode) {
                assertWithinCallerMode({
                    caller: await context.findThread(callerId),
                    runtimeMode: input.runtimeMode,
                });
                await context.calls.setThreadRuntimeMode({
                    threadId,
                    runtimeMode: input.runtimeMode,
                });
            }
            if (
                !input.provider &&
                !input.model &&
                !input.effort &&
                input.speedTier == undefined &&
                input.isUltracodeEnabled == undefined
            ) {
                return {
                    thread: await summarizeThread({
                        thread: await context.findThread(threadId),
                        context,
                    }),
                };
            }
            const modelRequest = {
                threadId,
                ...resolveModelSettings({
                    base: target,
                    input,
                }),
            };
            if (input.isUltracodeEnabled) {
                await assertUltracodeSupported({
                    calls: context.calls,
                    ...modelRequest,
                });
            }
            if (threadId === callerId) {
                context.runAfterTurn(callerId, async () => {
                    await context.calls.setThreadModel(modelRequest);
                });
                return {
                    message: "This thread's new model applies when your turn ends.",
                };
            }
            const {thread} = await context.calls.setThreadModel(modelRequest);
            return {
                thread: await summarizeThread({
                    thread,
                    context,
                }),
            };
        },
    }),
];

/** The tools that run without asking. */
export const unpromptedAgentToolNames = agentTools
    .filter((tool) => tool.isReadOnly || tool.asksForApproval)
    .map((tool) => tool.name);
