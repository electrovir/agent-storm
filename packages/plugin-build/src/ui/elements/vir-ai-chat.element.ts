import {
    findNewThreadOrigin,
    FolderSettingsApproval,
    folderSettingsEndpoint,
    type Settings,
} from '@agent-storm/common';
import {
    defineAppElement,
    fetchApi,
    ScreenSize,
    VirFolderTrust,
    type AppContext,
} from '@agent-storm/core/frontend';
import {VirReviewFolderTrust} from '@agent-storm/plugin-review';
import {
    createCuid2,
    extractErrorMessage,
    getOrSetFromMap,
    mapEnumToObject,
    mapObjectValues,
    wait,
    wrapInTry,
    type SelectFrom,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {
    asyncProp,
    classMap,
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    onDomCreated,
} from 'element-vir';
import {
    createSizedIcon,
    LucideCircleExclamationPointIcon,
    LucideFileCheckCornerIcon,
    LucideFileCogIcon,
    LucideFileXCornerIcon,
    LucideGitBranchIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    ViraInput,
    ViraModal,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';
import {
    aiChatTabLabel,
    AiProvider,
    ApprovalDecision,
    ApprovalKind,
    authScopesByOrigin,
    busyThreadStatuses,
    RuntimeMode,
    ThreadStatus,
    type ApprovalRequest,
    type ChatThreadId,
    type ComposerCommand,
    type ComposerPathEntry,
    type SidebarThread,
    type SidebarThreadId,
    type Thread,
    type ThreadItem,
} from '../../build-api.js';
import {createThreadTitle} from '../../server/thread-names.js';
import {listAuthMethodCandidates, readAuthDefaults} from '../../util/auth-default-settings.js';
import {buildClient} from '../../util/build-client.js';
import {
    buildMemory,
    toComposerDraftKey,
    type savedAttachmentShape,
} from '../../util/build-memory.js';
import {
    confirmThreadArchive,
    findBuildState,
    findListedThread,
    findSidebarThread,
    removeSidebarThread,
    type BuildState,
} from '../../util/build-state.js';
import {parseShellCommand} from '../../util/composer-commands.js';
import {composerShortcutActions} from '../../util/composer-shortcuts.js';
import {
    collectDroppedFiles,
    fileToBase64,
    toImageThumbnailUrl,
    uploadFile,
} from '../../util/file-drop.js';
import {appendMarkdownQuote} from '../../util/markdown-quote.js';
import {
    attachmentPreviewLength,
    attachmentThumbnailSize,
    pastedTextFilename,
    toAttachmentTag,
    type AttachmentGallery,
} from '../../util/message-attachments.js';
import {
    fillMissingModelDefaults,
    resolveModelDefault,
    saveFolderAuthDefault,
    saveFolderModelDefault,
} from '../../util/model-defaults.js';
import {stickToBottom} from '../../util/stick-to-bottom.js';
import {
    applyItemDelta,
    findPathName,
    readComposerSummary,
    readMinimapTurns,
    upsertItems,
} from '../../util/thread-timeline.js';
import {decodeBase64Text} from '../../util/viewer-document.js';
import {questionStatusDisplay, threadStatusDisplays} from './thread-display.js';
import {VirAiChatApproval} from './vir-ai-chat-approval.element.js';
import {VirAiChatAttachmentViewer} from './vir-ai-chat-attachment-viewer.element.js';
import {VirAiChatComposer, type ComposerAttachment} from './vir-ai-chat-composer.element.js';
import {VirAiChatMinimap} from './vir-ai-chat-minimap.element.js';
import {type ModelSelection} from './vir-ai-chat-model-picker.element.js';
import {
    createQuestionDraft,
    resolveQuestionAnswer,
    VirAiChatQuestion,
    type QuestionAnswerDraft,
    type QuestionDraft,
} from './vir-ai-chat-question.element.js';
import {VirAiChatTimeline} from './vir-ai-chat-timeline.element.js';
import {
    unapprovedSettingsIcons,
    VirFolderSettingsModal,
} from './vir-folder-settings-modal.element.js';

/**
 * Threads this page asked the server to create, by id. Their tab opens before the server has stored
 * them, so reading one waits for its creation first.
 */
const pendingThreadCreations = new Map<string, Promise<unknown>>();

/** How many items a chat reads at a time, newest first, so a long thread opens quickly. */
const threadPageItemLimit = 300;
/**
 * What the composer held for each thread's last sent message, so withdrawing that message puts its
 * attachments back as cards rather than as path lines in the text.
 */
const lastSentMessages = new Map<
    string,
    Readonly<{
        message: string;
        text: string;
        attachments: ReadonlyArray<Readonly<ComposerAttachment>>;
    }>
>();
const authDefaultsBySettings = new WeakMap<
    Readonly<Settings>,
    ReturnType<typeof readAuthDefaults>
>();
type ComposerAuthInputs = Readonly<{
    settings: Readonly<Settings> | undefined;
    folder: string;
    threadAuthMethodId: string | undefined;
    origin: Thread['origin'] | undefined;
}>;

const authCandidatesByChat = new WeakMap<
    HTMLElement,
    ComposerAuthInputs &
        Readonly<{
            candidateIds: Readonly<Record<AiProvider, ReadonlyArray<string | undefined>>>;
        }>
>();

function readComposerAuthCandidates({
    host,
    settings,
    folder,
    threadAuthMethodId,
    origin,
}: ComposerAuthInputs & Readonly<{host: HTMLElement}>) {
    const cached = authCandidatesByChat.get(host);
    if (
        cached &&
        cached.settings === settings &&
        cached.folder === folder &&
        cached.threadAuthMethodId === threadAuthMethodId &&
        cached.origin === origin
    ) {
        return cached.candidateIds;
    }

    const defaults = settings
        ? getOrSetFromMap(authDefaultsBySettings, settings, () => readAuthDefaults(settings))
        : readAuthDefaults(undefined);
    const candidateIds = mapEnumToObject(AiProvider, (provider) => {
        return listAuthMethodCandidates({
            defaults,
            folder,
            provider,
            threadAuthMethodId,
            origin,
        });
    });
    authCandidatesByChat.set(host, {
        settings,
        folder,
        threadAuthMethodId,
        origin,
        candidateIds,
    });
    return candidateIds;
}

const composerShortcutsByContext = new WeakMap<
    AppContext,
    Readonly<{
        settings: Readonly<Settings> | undefined;
        shortcuts: Readonly<
            Record<keyof typeof composerShortcutActions, ReturnType<AppContext['readShortcuts']>>
        >;
    }>
>();

function readComposerShortcuts(context: AppContext, settings: Readonly<Settings> | undefined) {
    const cached = composerShortcutsByContext.get(context);
    if (cached && cached.settings === settings) {
        return cached.shortcuts;
    }
    const shortcuts = mapObjectValues(composerShortcutActions, (_name, action) => {
        return context.readShortcuts(action);
    });
    composerShortcutsByContext.set(context, {
        settings,
        shortcuts,
    });
    return shortcuts;
}

const emptyQuestionDraftsByRequest = new WeakMap<Readonly<ApprovalRequest>, QuestionDraft>();
const questionDraftsByUnsentDraft = new WeakMap<
    QuestionDraft,
    WeakMap<Readonly<ApprovalRequest>, QuestionDraft>
>();

function readInitialQuestionDraft(
    request: Readonly<ApprovalRequest>,
    unsentDraft: QuestionDraft | undefined,
) {
    const draftsByRequest = unsentDraft
        ? getOrSetFromMap(questionDraftsByUnsentDraft, unsentDraft, () => new WeakMap())
        : emptyQuestionDraftsByRequest;
    return getOrSetFromMap(draftsByRequest, request, () => {
        return createQuestionDraft({
            request,
            unsentDraft,
        });
    });
}

/** A saved attachment back as the composer holds it. */
function restoreSavedAttachment(
    saved: Readonly<typeof savedAttachmentShape.runtimeType>,
): ComposerAttachment {
    return {
        ...saved,
        imageUrl: saved.imageUrl || undefined,
        textPreview: saved.textPreview || undefined,
    };
}

function toCommandListKey({provider, cwd}: Readonly<{provider: AiProvider; cwd: string}>) {
    return `${provider}:${cwd}`;
}

type ComposerCommandList = ReadonlyArray<Readonly<ComposerCommand>>;

const pendingComposerCommands = new Map<string, Promise<ComposerCommandList>>();

type ComposerCommandsState = {
    composerCommands: ReadonlyMap<string, ComposerCommandList>;
};

/** Reads the commands and skills for the composer's menu and the timeline's highlights. */
async function loadComposerCommands({
    provider,
    cwd,
    host,
    updateState,
}: Readonly<{
    provider: AiProvider;
    cwd: string;
    host: Readonly<{instanceState: Readonly<ComposerCommandsState>}>;
    updateState: (update: Readonly<ComposerCommandsState>) => void;
}>) {
    const listKey = toCommandListKey({
        provider,
        cwd,
    });
    const pending = pendingComposerCommands.get(listKey);
    const reading =
        pending ||
        wrapInTry(
            async () => {
                return (
                    await buildClient.call('listCommands', {
                        provider,
                        folder: cwd,
                    })
                ).commands;
            },
            {
                fallbackValue: [],
            },
        ).finally(() => {
            pendingComposerCommands.delete(listKey);
        });
    if (!pending) {
        pendingComposerCommands.set(listKey, reading);
    }
    const commands = await reading;
    if (host.instanceState.composerCommands.get(listKey) !== commands) {
        updateState({
            composerCommands: new Map(host.instanceState.composerCommands).set(listKey, commands),
        });
    }
}

const branchIcon = createSizedIcon(LucideGitBranchIcon, 12);
const worktreeIcon = createSizedIcon(LucideGitBranchIcon, 14);
const errorIcon = createSizedIcon(LucideCircleExclamationPointIcon, 16);
const settingsFileIcon = createSizedIcon(LucideFileCogIcon, 14);

/** A folder can have several settings files; the header's button shows the lowest ranked one. */
const settingsApprovalPriority: Readonly<Record<FolderSettingsApproval, number>> = {
    [FolderSettingsApproval.NeedsApproval]: 0,
    [FolderSettingsApproval.Denied]: 1,
    [FolderSettingsApproval.Approved]: 2,
    [FolderSettingsApproval.NotNeeded]: 3,
};

const settingsFileButtons: Readonly<
    Record<
        FolderSettingsApproval,
        {
            icon: ViraIconSvg;
            rightSideIcon: ViraIconSvg | undefined;
            color: ViraColorVariant;
            summary: string;
        }
    >
> = {
    [FolderSettingsApproval.NotNeeded]: {
        icon: settingsFileIcon,
        rightSideIcon: undefined,
        color: ViraColorVariant.Neutral,
        summary: 'Agent Storm settings file found for this folder.',
    },
    [FolderSettingsApproval.NeedsApproval]: {
        icon: unapprovedSettingsIcons.file,
        rightSideIcon: unapprovedSettingsIcons.alert,
        color: ViraColorVariant.Danger,
        summary: "This folder's Agent Storm settings file waits on your approval.",
    },
    [FolderSettingsApproval.Approved]: {
        icon: createSizedIcon(LucideFileCheckCornerIcon, 14),
        rightSideIcon: undefined,
        color: ViraColorVariant.Neutral,
        summary: "You approved this folder's Agent Storm settings file.",
    },
    [FolderSettingsApproval.Denied]: {
        icon: createSizedIcon(LucideFileXCornerIcon, 14),
        rightSideIcon: undefined,
        color: ViraColorVariant.Neutral,
        summary: "You denied this folder's Agent Storm settings file, so Agent Storm ignores it.",
    },
};

// cspell:word contenteditable
/** Elements whose own click behavior a click on the chat must not override by focusing the composer. */
const interactiveSelector =
    'a, button, input, textarea, select, label, summary, [contenteditable], [tabindex], [role="button"]';

/**
 * One chat thread: its header, timeline, pending approval, and composer. Without a `threadId` it is
 * the new-thread composer, which creates the thread on the first send and emits `threadCreated`.
 * The thread is read once, so give each thread its own element (`keyed`).
 */
/** The sidebar thread that `chat` is the only active chat of, so archiving one archives both. */
function findSoleChatSidebarThread(
    buildState: Readonly<BuildState>,
    chat: Readonly<Thread> | undefined,
) {
    const sidebarThreadId = chat?.sidebarThreadId;
    const hasOtherChats = buildState.chats.value.some((other) => {
        return other.sidebarThreadId === sidebarThreadId && other.id !== chat?.id;
    });
    return sidebarThreadId && !hasOtherChats
        ? findSidebarThread(buildState, sidebarThreadId)
        : undefined;
}

export const VirAiChat = defineAppElement<{
    context: AppContext;
    /** Undefined for a thread that doesn't exist yet. */
    threadId: ChatThreadId | undefined;
    /** The checkout a new thread starts in. */
    repoPath: string;
    draftTabId?: string | undefined;
    /** Focuses the composer each time this turns on. */
    isShown: boolean;
    /** Adds a new peer chat to this sidebar thread's tabs. */
    sidebarThreadId?: SidebarThreadId | undefined;
    /** Creates a new sidebar thread and starts its first chat. */
    isSidebarThread?: boolean | undefined;
    /** Set in a pull request's review folder, which offers no way into a new worktree. */
    isReviewFolder?: boolean | undefined;
    /**
     * The sidebar thread whose tabs hold this chat. The header shows its title, since a tab's own
     * thread, such as one of its chats or a watch mode thread, isn't what the user opened.
     */
    headerThreadId?: SidebarThreadId | undefined;
    /**
     * Where the header finds `headerThreadId`'s title. Its own input, since element-vir only
     * re-renders for an Observable assigned directly to an input.
     */
    headerThreads?: BuildState['threads'] | undefined;
}>()({
    tagName: 'vir-ai-chat',
    events: {
        /**
         * Fired before the server confirms the thread. The new thread's element replaces this one,
         * so `creation` is how a listener learns that the thread failed to create and should stop
         * showing it.
         */
        threadCreated: defineElementEvent<{
            thread: Thread;
            sidebarThread?: SidebarThread | undefined;
            creation: Promise<unknown>;
        }>(),
        threadArchived: defineElementEvent<void>(),
        /** The thread's fork, which this element doesn't show. */
        threadForked: defineElementEvent<Thread>(),
    },
    state() {
        const composerCommands: ComposerCommandsState['composerCommands'] = new Map();
        return {
            thread: undefined as Readonly<Thread> | undefined,
            items: [] as ReadonlyArray<Readonly<ThreadItem>>,
            /** Whether the thread has items before `items`, which load as the user scrolls up. */
            hasEarlierItems: false,
            isLoadingEarlierItems: false,
            /**
             * Reads the pages of items before `items` while the earliest loaded ones are within a
             * screen of the top. Unset until a thread opens.
             */
            loadEarlierItemsNearTop: undefined as (() => void) | undefined,
            requests: [] as ReadonlyArray<Readonly<ApprovalRequest>>,
            threadReadError: undefined as string | undefined,
            isLoading: false,
            error: undefined as string | undefined,
            isErrorExpanded: false,
            composerText: '',
            /** The title a new thread starts with. Blank to generate one from its first message. */
            threadTitle: '',
            /** The model a new thread starts with. Unset to use the folder's or global default. */
            modelSelection: undefined as ModelSelection | undefined,
            /** The runtime mode a new thread starts with. */
            runtimeMode: RuntimeMode.FullAccess,
            /** Whether a new thread starts as a priority. */
            isPriority: false,
            /**
             * The auth method a new thread starts with. Unset to use the folder's or global
             * default.
             */
            authMethodId: undefined as string | undefined,
            /** The composer's `/` and `$` menu lists, by provider and folder. */
            composerCommands,
            /** The folder the composer's `@` menu last asked for, and its entries once read. */
            composerPathListing: undefined as
                | Readonly<{
                      cwd: string;
                      folder: string;
                      entries: ReadonlyArray<Readonly<ComposerPathEntry>> | undefined;
                  }>
                | undefined,
            isSending: false,
            /**
             * Files attached to the unsent message. Their upload paths are appended to the message
             * when it sends.
             */
            attachments: [] as ReadonlyArray<Readonly<ComposerAttachment>>,
            isDraggingFiles: false,
            /** Shown over the whole chat. */
            openedAttachments: undefined as Readonly<AttachmentGallery> | undefined,
            /** The request whose answer is being sent. */
            busyRequestId: undefined as string | undefined,
            /**
             * Answers to the pending question so far. Once a different request is first, they seed
             * its draft.
             */
            questionDraft: undefined as QuestionDraft | undefined,
            isMoving: false,
            isSettingsModalOpen: false,
            /** The untrusted folder whose trust modal the user last opened or closed. */
            trustModal: undefined as Readonly<{folder: string; isOpen: boolean}> | undefined,
            /**
             * The Agent Storm settings files that apply to the thread's folder, nearest first, and
             * the trusted folder that covers it.
             */
            folderSettings: asyncProp({
                /**
                 * `isAwaitingApproval` and the trust fields come from the folder list, so a
                 * decision made in another window or the sidebar loads them again. Review folders
                 * aren't in that list, which is why trust is read here instead of from it.
                 */
                async updateCallback({
                    folder,
                }: Readonly<{
                    folder: string;
                    isAwaitingApproval: boolean;
                    trustedFolder: string | undefined;
                    refusedFolder: string | undefined;
                }>) {
                    const response = await fetchApi(folderSettingsEndpoint, HttpMethod.Post, {
                        requestData: {
                            folder,
                        },
                    });
                    const files = response.files.filter((file) => file.contentHash);
                    const shownApproval = files.reduce<FolderSettingsApproval | undefined>(
                        (shown, {approval}) => {
                            return shown == undefined ||
                                settingsApprovalPriority[approval] < settingsApprovalPriority[shown]
                                ? approval
                                : shown;
                        },
                        undefined,
                    );
                    return {
                        files,
                        trustedFolder: response.trustedFolder,
                        refusedFolder: response.refusedFolder,
                        reviewPullRequest: response.reviewPullRequest,
                        button: shownApproval ? settingsFileButtons[shownApproval] : undefined,
                    };
                },
            }),
            removers: [] as ReadonlyArray<() => Promise<void>>,
            removeReconnectListener: (() => {}) as () => void,
            removeSeenWatchers: (() => {}) as () => void,
            removeDraftListeners: (() => {}) as () => void,
            stickyScroll: undefined as ReturnType<typeof stickToBottom> | undefined,
        };
    },
    init({inputs, updateState, host}) {
        const savedSettings = buildMemory.newThreadSettings.readFolder(toComposerDraftKey(inputs));
        if (savedSettings) {
            updateState({
                threadTitle: savedSettings.title,
                modelSelection: savedSettings.modelSelection
                    ? {
                          ...savedSettings.modelSelection,
                          customProviderId:
                              savedSettings.modelSelection.customProviderId || undefined,
                          effort: savedSettings.modelSelection.effort || undefined,
                          speedTier: savedSettings.modelSelection.speedTier || undefined,
                          isUltracodeEnabled: !!savedSettings.modelSelection.isUltracodeEnabled,
                      }
                    : undefined,
                runtimeMode: savedSettings.runtimeMode,
                isPriority: savedSettings.isPriority,
            });
        }
        const savedQuestionDraft = buildMemory.questionDrafts.readFolder(
            toComposerDraftKey(inputs),
        );
        updateState({
            composerText: buildMemory.composerDrafts.readFolder(toComposerDraftKey(inputs)) || '',
            questionDraft: savedQuestionDraft && {
                ...savedQuestionDraft,
                answers: savedQuestionDraft.answers.map((answer) => {
                    return {
                        ...answer,
                        attachments: (answer.attachments || []).map(restoreSavedAttachment),
                    };
                }),
            },
            attachments: (
                buildMemory.composerAttachments.readFolder(toComposerDraftKey(inputs)) || []
            ).map(restoreSavedAttachment),
        });
        if (!inputs.threadId) {
            /**
             * Other plugins fill a new thread's draft while its composer is open, through
             * `openThreadDraft`.
             */
            const removeTextListener = buildMemory.composerDrafts.subscribe((drafts) => {
                const text = drafts[toComposerDraftKey(host.instanceInputs)] || '';
                if (text !== host.instanceState.composerText) {
                    updateState({
                        composerText: text,
                    });
                }
            });
            const removeSettingsListener = buildMemory.newThreadSettings.subscribe((settings) => {
                const title = settings[toComposerDraftKey(host.instanceInputs)]?.title || '';
                if (title !== host.instanceState.threadTitle) {
                    updateState({
                        threadTitle: title,
                    });
                }
            });
            updateState({
                removeDraftListeners() {
                    removeTextListener();
                    removeSettingsListener();
                },
            });
            return;
        }
        const threadId = inputs.threadId;
        const pendingReadMarks = new WeakSet<Readonly<Thread>>();
        const loadState: {
            removedItemIds: Set<ThreadItem['id']> | undefined;
            deferredReload: Readonly<{lastItemOrder: ThreadItem['order'] | undefined}> | undefined;
            earlierItemsFrame: number | undefined;
            isDisposed: boolean;
            hasBeenVisible: boolean;
        } = {
            removedItemIds: undefined,
            deferredReload: undefined,
            earlierItemsFrame: undefined,
            isDisposed: false,
            hasBeenVisible: false,
        };
        updateState({
            isLoading: true,
            removers: [
                buildClient.listen('threadChanged', (thread) => {
                    if (thread.id === threadId) {
                        updateState({
                            thread,
                        });
                        return markReadIfSeen(thread.id);
                    }
                    return undefined;
                }),
                buildClient.listen('itemsChanged', ({threadId: changedId, items}) => {
                    if (changedId === threadId) {
                        const removedItemIds = loadState.removedItemIds;
                        if (removedItemIds?.size) {
                            items.forEach(({id}) => {
                                removedItemIds.delete(id);
                            });
                        }
                        const firstOrder = host.instanceState.hasEarlierItems
                            ? host.instanceState.items[0]?.order
                            : undefined;
                        /** Items before the loaded ones arrive with their page instead. */
                        const changedItems =
                            firstOrder == undefined || items.every(({order}) => order >= firstOrder)
                                ? items
                                : items.filter(({order}) => order >= firstOrder);
                        if (changedItems.length) {
                            updateState({
                                items: upsertItems({
                                    items: host.instanceState.items,
                                    changedItems,
                                }),
                            });
                        }
                    }
                }),
                buildClient.listen('itemsRemoved', ({threadId: changedId, itemIds}) => {
                    if (changedId === threadId) {
                        const removedItemIds = loadState.removedItemIds;
                        if (removedItemIds) {
                            itemIds.forEach((id) => {
                                removedItemIds.add(id);
                            });
                        }
                        const items = host.instanceState.items.filter(
                            (item) => !itemIds.includes(item.id),
                        );
                        if (items.length !== host.instanceState.items.length) {
                            updateState({
                                items,
                            });
                        }
                    }
                }),
                buildClient.listen('itemDelta', (delta) => {
                    if (delta.threadId === threadId) {
                        updateState({
                            items: applyItemDelta(host.instanceState.items, delta).items,
                        });
                    }
                }),
                buildClient.listen('requestsChanged', ({threadId: changedId, requests}) => {
                    if (changedId === threadId) {
                        updateState({
                            requests,
                        });
                    }
                }),
            ],
        });
        async function readThread() {
            const deferredReload = loadState.deferredReload;
            loadState.deferredReload = undefined;
            const removedItemIds = new Set<ThreadItem['id']>();
            loadState.removedItemIds = removedItemIds;
            try {
                await pendingThreadCreations.get(threadId);
                const threadBeforeRead = host.instanceState.thread;
                const requestsBeforeRead = host.instanceState.requests;
                const itemsBeforeRead = host.instanceState.items;
                const loaded = await buildClient.call('readThread', {
                    threadId,
                    itemLimit: threadPageItemLimit,
                });
                if (loadState.removedItemIds !== removedItemIds) {
                    return;
                }
                const pageStart = loaded.items[0]?.order;
                const loadedItems = removedItemIds.size
                    ? loaded.items.filter(({id}) => !removedItemIds.has(id))
                    : loaded.items;
                const previousLastOrder = deferredReload
                    ? deferredReload.lastItemOrder
                    : itemsBeforeRead.at(-1)?.order;
                /**
                 * Pages the user scrolled up to before a reconnect stay loaded, unless more than a
                 * page arrived while disconnected: keeping them then would leave a gap that loading
                 * earlier items can't fill. Live items received during a deferred reload may
                 * already be past that gap.
                 */
                const earlierItems =
                    pageStart != undefined &&
                    previousLastOrder != undefined &&
                    previousLastOrder >= pageStart
                        ? removedItemIds.size
                            ? itemsBeforeRead.filter(
                                  ({id, order}) => order < pageStart && !removedItemIds.has(id),
                              )
                            : itemsBeforeRead.slice(
                                  0,
                                  itemsBeforeRead.findLastIndex(({order}) => order < pageStart) + 1,
                              )
                        : undefined;
                const thread =
                    host.instanceState.thread && host.instanceState.thread !== threadBeforeRead
                        ? host.instanceState.thread
                        : loaded.thread;
                const previousItems =
                    host.instanceState.items === itemsBeforeRead
                        ? undefined
                        : new Set(itemsBeforeRead);
                /** Items an event delivered while the read was in flight are newer. */
                const changedItems = previousItems
                    ? host.instanceState.items.filter((item) => {
                          return (
                              !previousItems.has(item) &&
                              (pageStart == undefined || item.order >= pageStart)
                          );
                      })
                    : undefined;
                const items = changedItems?.length
                    ? upsertItems({
                          items: loadedItems,
                          changedItems,
                      })
                    : loadedItems;
                updateState({
                    thread,
                    items: earlierItems?.length ? earlierItems.concat(items) : items,
                    hasEarlierItems: earlierItems?.length
                        ? host.instanceState.hasEarlierItems
                        : loaded.hasEarlierItems,
                    requests:
                        host.instanceState.requests === requestsBeforeRead
                            ? loaded.requests
                            : host.instanceState.requests,
                    threadReadError: undefined,
                    isLoading: false,
                });
                loadEarlierItemsNearTop();
                void markReadIfSeen(threadId);
                /** The timeline highlights the commands its messages mention. */
                await loadComposerCommands({
                    provider: thread.provider,
                    cwd: thread.cwd || inputs.repoPath,
                    host,
                    updateState,
                });
            } catch (error) {
                if (loadState.removedItemIds === removedItemIds) {
                    updateState({
                        threadReadError: extractErrorMessage(error),
                        isLoading: false,
                    });
                }
            } finally {
                if (loadState.removedItemIds === removedItemIds) {
                    loadState.removedItemIds = undefined;
                }
            }
        }
        /**
         * Chat tabs stay mounted while another tab covers them, which leaves them out of every slot
         * and so not visible.
         */
        function isChatVisible() {
            return document.visibilityState === 'visible' && host.checkVisibility();
        }
        function markReadIfSeen(threadId: ChatThreadId) {
            const thread = host.instanceState.thread;
            const markedId = findBuildState(inputs.context)?.markedUnreadThreadId.value;
            if (
                thread?.hasUnreadReply &&
                !pendingReadMarks.has(thread) &&
                (!markedId || markedId !== thread.sidebarThreadId) &&
                isChatVisible()
            ) {
                return markUnreadSnapshotRead(thread, threadId);
            }
            return undefined;
        }
        async function markUnreadSnapshotRead(thread: Readonly<Thread>, threadId: ChatThreadId) {
            pendingReadMarks.add(thread);
            try {
                await buildClient.call('markThreadRead', {
                    threadId,
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            } finally {
                pendingReadMarks.delete(thread);
            }
        }
        /**
         * A sibling chat tab that was never on screen must not release its thread's mark when it
         * mounts or unmounts.
         */
        function releaseMarkedUnread() {
            const buildState = findBuildState(inputs.context);
            const sidebarThreadId = host.instanceState.thread?.sidebarThreadId;
            if (
                loadState.hasBeenVisible &&
                sidebarThreadId &&
                buildState?.markedUnreadThreadId.value === sidebarThreadId
            ) {
                buildState.markedUnreadThreadId.setValue(undefined);
            }
        }
        async function loadEarlierItems() {
            const firstItem = host.instanceState.items[0];
            if (
                !firstItem ||
                !host.instanceState.hasEarlierItems ||
                host.instanceState.isLoadingEarlierItems
            ) {
                return;
            }
            const scroller = host.shadowRoot.querySelector('.scroller');
            const isNearTop = scroller && scroller.scrollTop < scroller.clientHeight;
            if (!isNearTop) {
                return;
            }
            updateState({
                isLoadingEarlierItems: true,
            });
            try {
                const loaded = await buildClient.call('readThreadItems', {
                    threadId,
                    itemLimit: threadPageItemLimit,
                    beforeOrder: firstItem.order,
                });
                /** A reconnect's read can replace the items while this one is in flight. */
                if (host.instanceState.items[0]?.order === firstItem.order) {
                    updateState({
                        items: [
                            ...loaded.items,
                            ...host.instanceState.items,
                        ],
                        hasEarlierItems: loaded.hasEarlierItems,
                    });
                }
                loadEarlierItemsNearTop();
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            } finally {
                updateState({
                    isLoadingEarlierItems: false,
                });
            }
        }
        function loadEarlierItemsNearTop() {
            if (
                loadState.isDisposed ||
                loadState.earlierItemsFrame != undefined ||
                !host.instanceState.hasEarlierItems
            ) {
                return;
            }
            loadState.earlierItemsFrame = requestAnimationFrame(async () => {
                loadState.earlierItemsFrame = undefined;
                await loadEarlierItems();
            });
        }
        void readThread();
        async function handleVisibilityChange() {
            if (loadState.deferredReload && isChatVisible()) {
                await readThread();
            } else {
                await markReadIfSeen(threadId);
            }
        }
        const visibilityObserver = new IntersectionObserver(async (entries) => {
            if (entries.at(-1)?.isIntersecting) {
                loadState.hasBeenVisible = true;
            } else {
                releaseMarkedUnread();
            }
            await handleVisibilityChange();
        });
        visibilityObserver.observe(host);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        updateState({
            loadEarlierItemsNearTop,
            removeReconnectListener: buildClient.listenToReconnect(async () => {
                if (isChatVisible()) {
                    await readThread();
                } else {
                    loadState.deferredReload ||= {
                        lastItemOrder: host.instanceState.items.at(-1)?.order,
                    };
                }
            }),
            removeSeenWatchers() {
                loadState.isDisposed = true;
                if (loadState.earlierItemsFrame != undefined) {
                    cancelAnimationFrame(loadState.earlierItemsFrame);
                    loadState.earlierItemsFrame = undefined;
                }
                loadState.removedItemIds = undefined;
                loadState.deferredReload = undefined;
                visibilityObserver.disconnect();
                document.removeEventListener('visibilitychange', handleVisibilityChange);
                releaseMarkedUnread();
            },
        });
    },
    cleanup({state}) {
        state.removeReconnectListener();
        state.removeSeenWatchers();
        state.removeDraftListeners();
        state.stickyScroll?.remove();
        void Promise.all(state.removers.map(async (remove) => await remove()));
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            min-height: 0;
            box-sizing: border-box;
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            font-size: 14px;
        }

        .column {
            position: relative;
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            min-width: 0;
            /*
             * 'clip', not 'hidden': 'overflow-x: hidden' turns 'overflow-y' into 'auto', and iOS
             * scrolls that to reveal the focused composer, pushing everything above it off-screen.
             */
            overflow-x: clip;
        }

        header {
            display: flex;
            align-items: center;
            flex-shrink: 0;
            gap: 12px;
            height: 52px;
            box-sizing: border-box;
            padding: 0 12px;

            & nav {
                flex-grow: 1;
                min-width: 0;
            }

            & ol {
                display: flex;
                align-items: center;
                gap: 12px;
                min-width: 0;
                margin: 0;
                padding: 0;
                list-style: none;
            }

            & li {
                display: flex;
                align-items: center;
                min-width: 0;
                font-weight: 500;

                &.project {
                    flex-shrink: 1;
                    color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                }

                &.separator {
                    flex-shrink: 0;
                    color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
                }

                &.title {
                    flex-grow: 1;
                    gap: 4px;
                    min-width: 40px;
                }
            }

            & h2 {
                min-width: 0;
                margin: 0;
                font-size: inherit;
                font-weight: inherit;
            }

            & .crumb {
                display: block;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;

                &.project-name {
                    max-width: 160px;
                }
            }

            & .actions {
                display: flex;
                flex-shrink: 0;
                align-items: center;
                gap: 6px;
            }

            & .branch {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                font-size: 11px;
                font-weight: 500;
                white-space: nowrap;
            }
        }

        .content {
            position: relative;
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            min-width: 0;
        }

        .drop-overlay {
            position: absolute;
            inset: 8px;
            z-index: 40;
            display: flex;
            align-items: center;
            justify-content: center;
            border: 2px dashed ${viraThemeByKeys.blue['on-self'].body.background.value};
            border-radius: 16px;
            background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
            color: ${viraThemeByKeys.blue.foreground['highest-contrast'].foreground.value};
            font-size: 16px;
            font-weight: 500;
            opacity: 0.92;
        }

        .lane {
            padding-left: 12px;
            padding-right: 12px;

            @media (min-width: 640px) {
                padding-left: 48px;
                padding-right: 48px;
            }
        }

        .lane-content {
            box-sizing: border-box;
            width: 100%;
            max-width: 46rem;
            margin-left: auto;
            margin-right: auto;
        }

        .untrusted {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: center;
            gap: 8px;
            padding: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .error-banner {
            display: flex;
            align-self: stretch;
            align-items: flex-start;
            gap: 6px;
            min-width: 0;
            padding: 2px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};

            & vira-icon {
                flex-shrink: 0;
                padding: 4px;
            }

            & .error-body {
                display: flex;
                flex-direction: column;
                align-items: flex-start;
                gap: 4px;
                min-width: 0;
                padding-top: 2px;
            }

            & .error-text {
                overflow-wrap: anywhere;
                font-weight: bold;

                & span {
                    white-space: pre-wrap;
                }

                &.clamped {
                    display: -webkit-box;
                    overflow: hidden;
                    -webkit-box-orient: vertical;
                    -webkit-line-clamp: 3;
                }
            }

            & button {
                padding: 0;
                border: none;
                background: none;
                font: inherit;
                font-weight: 500;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                cursor: pointer;
                text-underline-offset: 2px;

                &:hover {
                    text-decoration: underline;
                    color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                }
            }
        }

        .scroller {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;

            /* Sits a short thread at the bottom, beside the composer. */
            &::before {
                content: '';
                flex-grow: 1;
            }

            & .lane-content {
                padding-top: 16px;
                padding-bottom: 16px;
            }
        }

        .loading {
            padding: 32px 0;
            text-align: center;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .composer-lane {
            flex-shrink: 0;
            padding-top: 6px;
            padding-bottom: 6px;

            @media (min-width: 640px) {
                padding-top: 8px;
                padding-bottom: 12px;
            }

            /*
             * An installed iOS app draws under the home indicator, and without viewport-fit=cover
             * env(safe-area-inset-bottom) reads 0, so this clears it by hand. The keyboard covers
             * the indicator, and opening it shrinks the visual viewport height below 100lvh, which
             * drops this back to the plain padding.
             */
            @media (display-mode: standalone) and (pointer: coarse) {
                padding-bottom: max(6px, calc(34px + var(--app-viewport-height, 100lvh) - 100lvh));
            }

            & .lane-content {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
        }

        .draft {
            display: flex;
            align-items: center;
            flex-grow: 1;
            min-height: 0;

            & .hero-anchor {
                position: relative;
                width: 100%;
            }

            & .hero {
                position: absolute;
                left: 0;
                right: 0;
                bottom: 100%;
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 16px;
                padding-bottom: 16px;
            }

            & .thread-title-input {
                width: 320px;
                max-width: 100%;
                text-align: center;
            }

            & h1 {
                margin: 0;
                font-size: 24px;
                font-weight: 500;
                letter-spacing: -0.025em;
                text-align: center;

                @media (min-width: 640px) {
                    font-size: 30px;
                }
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const isDraft = !inputs.threadId;
        const isRunning = state.thread?.status === ThreadStatus.Running;
        const status = state.thread?.isAskingQuestion
            ? questionStatusDisplay
            : state.thread
              ? threadStatusDisplays[state.thread.status]
              : undefined;
        const cwd = state.thread?.cwd || inputs.repoPath;
        const folderData = inputs.context.folderData.value;
        const cwdFolderInfo = folderData.folderInfo.get(cwd);
        const branch = state.thread?.worktreeBranch || cwdFolderInfo?.branch;
        const settings = (folderData.live || folderData.snapshot)?.settings;
        const canCreateWorktree =
            !inputs.isReviewFolder &&
            !!(
                cwdFolderInfo?.isWorktreeRoot ||
                cwdFolderInfo?.parentRepoPath ||
                settings?.allowPlainCheckoutWorktrees
            );
        const canMoveToWorktree =
            canCreateWorktree &&
            !!state.thread &&
            !state.thread.worktreeBranch &&
            !cwdFolderInfo?.parentRepoPath;
        const request = state.requests[0];
        const isResolvingRequest = !!request && state.busyRequestId === request.id;
        const questionRequest = request?.kind === ApprovalKind.Question ? request : undefined;
        const questionDraft = questionRequest
            ? state.questionDraft?.requestId === questionRequest.id
                ? state.questionDraft
                : readInitialQuestionDraft(questionRequest, state.questionDraft)
            : undefined;
        const activeAnswer = questionDraft?.answers[questionDraft.questionIndex];
        const projectPath = state.thread?.repoPath || inputs.repoPath;
        const modelDefaultsFolder =
            (projectPath === cwd ? cwdFolderInfo : folderData.folderInfo.get(projectPath))
                ?.parentRepoPath || projectPath;
        const modelDefault =
            state.modelSelection || (!isDraft && state.thread)
                ? undefined
                : resolveModelDefault({
                      settings,
                      folder: modelDefaultsFolder,
                  });
        const draftSelection: ModelSelection = state.modelSelection || {
            provider: modelDefault?.provider || AiProvider.Claude,
            customProviderId: modelDefault?.customProviderId || undefined,
            model: modelDefault?.model || '',
            effort: modelDefault?.effort || undefined,
            speedTier: undefined,
            isUltracodeEnabled: !!modelDefault?.isUltracodeEnabled,
        };
        const authCandidateIds = readComposerAuthCandidates({
            host,
            settings,
            folder: modelDefaultsFolder,
            threadAuthMethodId: state.thread
                ? state.thread.authMethodId || undefined
                : state.authMethodId,
            origin: state.thread?.origin,
        });

        async function runAction(action: () => Promise<void>) {
            try {
                updateState({
                    error: undefined,
                });
                await action();
                return true;
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
                return false;
            }
        }

        /** Saved on every change so the message survives a reload or a backend restart. */
        function setComposerText(text: string) {
            updateState({
                composerText: text,
            });
            buildMemory.composerDrafts.writeFolder({
                folder: toComposerDraftKey(inputs),
                value: text || undefined,
            });
        }

        function restoreComposerText(text: string) {
            if (
                !host.instanceState.composerText &&
                !buildMemory.composerDrafts.readFolder(toComposerDraftKey(inputs))
            ) {
                setComposerText(text);
            }
        }

        /** Puts a withdrawn message back in the composer, ahead of anything typed since. */
        function restoreWithdrawnMessage({
            threadId,
            withdrawnText,
        }: Readonly<{
            threadId: string;
            withdrawnText: string;
        }>) {
            const sent = lastSentMessages.get(threadId);
            lastSentMessages.delete(threadId);
            /**
             * The server can prefix the text it stores, as with the open-worktree command on a new
             * thread's first message.
             */
            const restored =
                sent && withdrawnText.endsWith(sent.message)
                    ? sent
                    : {
                          text: withdrawnText,
                          attachments: [],
                      };
            setComposerText(
                [
                    restored.text,
                    host.instanceState.composerText,
                ]
                    .filter((part) => !!part)
                    .join('\n\n'),
            );
            if (restored.attachments.length) {
                setAttachments([
                    ...restored.attachments,
                    ...host.instanceState.attachments,
                ]);
            }
        }

        /** Saved like the message text, so a typed answer survives a reload. */
        function setQuestionDraft(draft: QuestionDraft | undefined) {
            updateState({
                questionDraft: draft,
            });
            buildMemory.questionDrafts.writeFolder({
                folder: toComposerDraftKey(inputs),
                value: draft && {
                    ...draft,
                    answers: draft.answers.map((answer) => {
                        return {
                            ...answer,
                            selectedLabels: [
                                ...answer.selectedLabels,
                            ],
                            attachments: answer.attachments.flatMap((attachment) => {
                                return attachment.path
                                    ? {
                                          ...attachment,
                                          path: attachment.path,
                                      }
                                    : [];
                            }),
                        };
                    }),
                },
            });
        }

        /** Saved like the message text, for a new chat only. */
        function setNewThreadSettings(
            settings: Readonly<
                Partial<
                    SelectFrom<
                        typeof state,
                        {
                            threadTitle: true;
                            modelSelection: true;
                            runtimeMode: true;
                            isPriority: true;
                            authMethodId: true;
                        }
                    >
                >
            >,
        ) {
            updateState(settings);
            if (!isDraft) {
                return;
            }
            const isDefault =
                !host.instanceState.threadTitle &&
                !host.instanceState.modelSelection &&
                host.instanceState.runtimeMode === RuntimeMode.FullAccess &&
                !host.instanceState.isPriority;
            buildMemory.newThreadSettings.writeFolder({
                folder: toComposerDraftKey(inputs),
                value: isDefault
                    ? undefined
                    : {
                          title: host.instanceState.threadTitle,
                          modelSelection: host.instanceState.modelSelection,
                          runtimeMode: host.instanceState.runtimeMode,
                          isPriority: host.instanceState.isPriority,
                      },
            });
        }

        /** Saved like the message text, minus any attachment still uploading. */
        function setAttachments(attachments: ReadonlyArray<Readonly<ComposerAttachment>>) {
            const previous = host.instanceState.attachments;
            updateState({
                attachments,
            });
            const folder = toComposerDraftKey(inputs);
            /**
             * A reopened composer can save to the same draft while this one's send or upload is
             * pending.
             */
            const saved = buildMemory.composerAttachments.readFolder(folder) || [];
            const savedById = new Map<ComposerAttachment['id'], (typeof saved)[number]>();
            saved.forEach((attachment) => {
                savedById.set(attachment.id, attachment);
            });
            const previousById = new Map<ComposerAttachment['id'], Readonly<ComposerAttachment>>();
            previous.forEach((attachment) => {
                previousById.set(attachment.id, attachment);
            });
            const localIds = new Set(previousById.keys());
            const uploaded: (typeof saved)[number][] = [];
            attachments.forEach((attachment) => {
                localIds.add(attachment.id);
                if (attachment.path && previousById.get(attachment.id) !== attachment) {
                    uploaded.push({
                        ...attachment,
                        path: attachment.path,
                    });
                } else {
                    const savedAttachment = savedById.get(attachment.id);
                    if (savedAttachment) {
                        uploaded.push(savedAttachment);
                    }
                }
            });
            saved.forEach((attachment) => {
                if (!localIds.has(attachment.id)) {
                    uploaded.push(attachment);
                }
            });
            if (
                uploaded.length === saved.length &&
                uploaded.every((attachment) => savedById.get(attachment.id) === attachment)
            ) {
                return;
            }
            buildMemory.composerAttachments.writeFolder({
                folder,
                value: uploaded.length ? uploaded : undefined,
            });
        }

        function removeSentAttachments(
            sentAttachments: ReadonlyArray<Readonly<ComposerAttachment>>,
        ) {
            if (!sentAttachments.length) {
                return;
            }
            setAttachments(
                host.instanceState.attachments.filter(
                    (attachment) => !sentAttachments.includes(attachment),
                ),
            );
        }

        /** The pending question's draft, read live so async work keeps newer answers. */
        function readQuestionDraft() {
            const current = host.instanceState.questionDraft;
            return current && current.requestId === questionDraft?.requestId
                ? current
                : questionDraft;
        }

        /**
         * Replaces or, with `undefined`, removes an attachment wherever it sits: on the unsent
         * message or on one of the pending question's answers.
         */
        function replaceAttachment(
            id: string,
            replace: ((attachment: Readonly<ComposerAttachment>) => ComposerAttachment) | undefined,
        ) {
            function replaceIn(attachments: ReadonlyArray<Readonly<ComposerAttachment>>) {
                return attachments.flatMap((attachment) => {
                    return attachment.id === id ? replace?.(attachment) || [] : attachment;
                });
            }
            if (host.instanceState.attachments.some((attachment) => attachment.id === id)) {
                setAttachments(replaceIn(host.instanceState.attachments));
            }
            const draft = host.instanceState.questionDraft;
            if (
                draft?.answers.some((answer) => {
                    return answer.attachments.some((attachment) => attachment.id === id);
                })
            ) {
                setQuestionDraft({
                    ...draft,
                    answers: draft.answers.map((answer) => {
                        return {
                            ...answer,
                            attachments: replaceIn(answer.attachments),
                        };
                    }),
                });
            }
        }

        function isThreadActionBusy() {
            return host.instanceState.isSending || host.instanceState.isMoving;
        }

        /** Covers the attachments the composer shows: the pending question's, else the message's. */
        function isSendBusy() {
            if (isThreadActionBusy()) {
                return true;
            }
            const draft = readQuestionDraft();
            return draft
                ? draft.answers.some(({attachments}) => attachments.some(({path}) => !path))
                : host.instanceState.attachments.some(({path}) => !path);
        }

        async function send({
            text,
            isInWorktree,
        }: Readonly<{
            text: string;
            isInWorktree: boolean;
        }>) {
            if (isSendBusy()) {
                return;
            }
            host.instanceState.stickyScroll?.scrollToBottom();
            /** Narrowed for the awaited call below. */
            const threadId = inputs.threadId;
            const shellCommand = parseShellCommand(text);
            if (threadId && shellCommand) {
                updateState({
                    isSending: true,
                });
                setComposerText('');
                await runAction(async () => {
                    try {
                        await buildClient.call('runShellCommand', {
                            threadId,
                            command: shellCommand,
                        });
                    } catch (error) {
                        restoreComposerText(text);
                        throw error;
                    }
                });
                updateState({
                    isSending: false,
                });
                return;
            }
            updateState({
                isSending: true,
            });
            /** A draft's shell command leaves the attachments for the thread's first message. */
            const sentAttachments = shellCommand ? [] : host.instanceState.attachments;
            const message = [
                text,
                ...sentAttachments.map((attachment) => attachment.path),
            ]
                .filter((part) => !!part)
                .join('\n');
            /**
             * Cleared before the call because the server replies only once the provider has the
             * message, which waits on starting its process.
             */
            const threadTitle = host.instanceState.threadTitle.trim();
            const isPriority = host.instanceState.isPriority;
            const sentModelSelection = host.instanceState.modelSelection;
            const sentAuthMethodId = host.instanceState.authMethodId;
            setComposerText('');
            setNewThreadSettings({
                threadTitle: '',
                isPriority: false,
                modelSelection: sentModelSelection && {
                    ...sentModelSelection,
                    speedTier: undefined,
                },
                authMethodId: undefined,
            });
            removeSentAttachments(sentAttachments);
            /** Puts the message back without clobbering anything typed while it was sending. */
            function restoreComposer() {
                restoreComposerText(text);
                if (!host.instanceState.threadTitle) {
                    setNewThreadSettings({
                        threadTitle,
                    });
                }
                if (isPriority) {
                    setNewThreadSettings({
                        isPriority,
                    });
                }
                if (sentAuthMethodId && !host.instanceState.authMethodId) {
                    setNewThreadSettings({
                        authMethodId: sentAuthMethodId,
                    });
                }
                const currentModelSelection = host.instanceState.modelSelection;
                if (
                    sentModelSelection?.speedTier &&
                    currentModelSelection?.provider === sentModelSelection.provider &&
                    currentModelSelection.model === sentModelSelection.model &&
                    !currentModelSelection.speedTier
                ) {
                    setNewThreadSettings({
                        modelSelection: {
                            ...currentModelSelection,
                            speedTier: sentModelSelection.speedTier,
                        },
                    });
                }
                if (sentAttachments.length) {
                    setAttachments([
                        ...sentAttachments,
                        ...host.instanceState.attachments,
                    ]);
                }
            }
            await runAction(async () => {
                try {
                    if (inputs.threadId) {
                        lastSentMessages.set(inputs.threadId, {
                            message,
                            text,
                            attachments: sentAttachments,
                        });
                        await buildClient.call('sendMessage', {
                            threadId: inputs.threadId,
                            text: message,
                        });
                    } else {
                        const id = createCuid2() satisfies string as ChatThreadId;
                        const now = Date.now();
                        lastSentMessages.set(id, {
                            message,
                            text,
                            attachments: sentAttachments,
                        });
                        const newSidebarThreadId =
                            inputs.isSidebarThread && !inputs.sidebarThreadId
                                ? (createCuid2() satisfies string as SidebarThreadId)
                                : undefined;
                        const resolvedSidebarThreadId =
                            newSidebarThreadId || inputs.sidebarThreadId;
                        const creation = buildClient.call('createThread', {
                            id,
                            folder: inputs.repoPath,
                            provider: draftSelection.provider,
                            customProviderId: draftSelection.customProviderId,
                            model: draftSelection.model,
                            effort: draftSelection.effort,
                            speedTier: draftSelection.speedTier,
                            isUltracodeEnabled: draftSelection.isUltracodeEnabled,
                            runtimeMode: state.runtimeMode,
                            text: message,
                            shellCommand,
                            title: threadTitle || undefined,
                            isInWorktree,
                            isOpenWorktreeSkillUsed: isInWorktree,
                            sidebarThreadId: resolvedSidebarThreadId,
                            isSidebarThread: inputs.isSidebarThread,
                            isPriority,
                            authMethodId: sentAuthMethodId,
                        });
                        pendingThreadCreations.set(id, creation);
                        /** Shown before the server replies, which then replaces it in the list. */
                        dispatch(
                            new events.threadCreated({
                                detail: {
                                    thread: {
                                        id,
                                        repoPath: inputs.repoPath,
                                        cwd: inputs.repoPath,
                                        provider: draftSelection.provider,
                                        customProviderId: draftSelection.customProviderId,
                                        model: draftSelection.model,
                                        effort: draftSelection.effort,
                                        speedTier: draftSelection.speedTier,
                                        isUltracodeEnabled: draftSelection.isUltracodeEnabled,
                                        runtimeMode: state.runtimeMode,
                                        title: resolvedSidebarThreadId
                                            ? aiChatTabLabel
                                            : createThreadTitle(message),
                                        status: shellCommand
                                            ? ThreadStatus.Idle
                                            : ThreadStatus.Running,
                                        hasUnreadReply: false,
                                        isPriority,
                                        isAskingQuestion: false,
                                        backgroundTaskCount: 0,
                                        origin: findNewThreadOrigin(inputs),
                                        prUrl: undefined,
                                        sidebarThreadId: resolvedSidebarThreadId,
                                        authMethodId: sentAuthMethodId,
                                        userMessageCount: shellCommand ? 0 : 1,
                                        lastUserMessageAt: now,
                                        createdAt: now,
                                        updatedAt: now,
                                    },
                                    ...(newSidebarThreadId
                                        ? {
                                              sidebarThread: {
                                                  id: newSidebarThreadId,
                                                  repoPath: inputs.repoPath,
                                                  cwd: inputs.repoPath,
                                                  title: threadTitle || createThreadTitle(message),
                                                  isPriority,
                                                  createdAt: now,
                                                  updatedAt: now,
                                              },
                                          }
                                        : {}),
                                    creation,
                                },
                            }),
                        );
                        try {
                            await creation;
                        } finally {
                            pendingThreadCreations.delete(id);
                        }
                    }
                } catch (error) {
                    restoreComposer();
                    throw error;
                }
            });
            updateState({
                isSending: false,
            });
        }

        /** Shows the file's card right away and fills in its path once the upload lands. */
        async function attachFile({
            file,
            textPreview,
        }: Readonly<{
            file: File;
            /** Set for pasted text. */
            textPreview: string | undefined;
        }>) {
            const id = createCuid2();
            function isStillAttached() {
                return [
                    ...host.instanceState.attachments,
                    ...(host.instanceState.questionDraft?.answers.flatMap((answer) => {
                        return answer.attachments;
                    }) || []),
                ].some((attachment) => attachment.id === id);
            }
            const attachment: ComposerAttachment = {
                id,
                name: file.name,
                tag: toAttachmentTag(file.name),
                path: undefined,
                imageUrl: undefined,
                textPreview,
            };
            /**
             * No await between reading and writing the list, so concurrent drops all land. While a
             * question waits, the file goes with the answer to the question showing.
             */
            const draft = readQuestionDraft();
            const answer = draft?.answers[draft.questionIndex];
            if (draft && answer) {
                setQuestionDraft(
                    withActiveAnswer(draft, {
                        ...answer,
                        attachments: [
                            ...answer.attachments,
                            attachment,
                        ],
                    }),
                );
            } else {
                updateState({
                    attachments: [
                        ...host.instanceState.attachments,
                        attachment,
                    ],
                });
            }
            try {
                const imageUrl = file.type.startsWith('image/')
                    ? await toImageThumbnailUrl({
                          file,
                          size: attachmentThumbnailSize,
                      }).catch(async () => {
                          return `data:${file.type};base64,${await fileToBase64(file)}`;
                      })
                    : undefined;
                if (!isStillAttached()) {
                    return;
                } else if (imageUrl) {
                    replaceAttachment(id, (existing) => {
                        return {
                            ...existing,
                            imageUrl,
                        };
                    });
                }
                const path = await uploadFile({
                    file,
                    isCanceled() {
                        return !isStillAttached();
                    },
                });
                if (path == undefined) {
                    return;
                }
                replaceAttachment(id, (existing) => {
                    return {
                        ...existing,
                        path,
                    };
                });
            } catch (error) {
                if (!isStillAttached()) {
                    return;
                }
                replaceAttachment(id, undefined);
                updateState({
                    error: extractErrorMessage(error),
                });
            }
        }

        async function attachFiles(files: ReadonlyArray<File>) {
            await Promise.all(
                files.map((file) => {
                    return attachFile({
                        file,
                        textPreview: undefined,
                    });
                }),
            );
        }

        async function moveToWorktree() {
            if (
                !state.thread ||
                state.thread.status === ThreadStatus.Running ||
                isThreadActionBusy()
            ) {
                return;
            }
            const threadId = state.thread.id;
            updateState({
                isMoving: true,
            });
            await runAction(async () => {
                const {thread} = await buildClient.call('moveToWorktree', {
                    threadId,
                });
                updateState({
                    thread,
                });
            });
            updateState({
                isMoving: false,
            });
        }

        async function decide(
            requestId: string,
            decision: ApprovalDecision,
            answers: ReadonlyArray<string> = [],
        ) {
            if (
                host.instanceState.requests[0]?.id !== requestId ||
                host.instanceState.busyRequestId === requestId
            ) {
                return false;
            }
            const answeredDraft =
                questionDraft?.requestId === requestId
                    ? host.instanceState.questionDraft
                    : undefined;
            updateState({
                busyRequestId: requestId,
            });
            const didResolve = await runAction(async () => {
                await buildClient.call('resolveRequest', {
                    requestId,
                    decision,
                    answers: [
                        ...answers,
                    ],
                });
                updateState({
                    requests: host.instanceState.requests.filter(
                        (existing) => existing.id !== requestId,
                    ),
                });
                if (answeredDraft && host.instanceState.questionDraft === answeredDraft) {
                    setQuestionDraft(undefined);
                }
            });
            if (host.instanceState.busyRequestId === requestId) {
                updateState({
                    busyRequestId: undefined,
                });
            }
            return didResolve;
        }

        function withActiveAnswer(draft: QuestionDraft, answer: QuestionAnswerDraft) {
            return {
                ...draft,
                answers: draft.answers.map((existing, index) => {
                    return index === draft.questionIndex ? answer : existing;
                }),
            };
        }

        /** Moves to the next question, or submits every answer from the last one. */
        async function advanceQuestion(draft: QuestionDraft) {
            if (!questionRequest || !resolveQuestionAnswer(draft.answers[draft.questionIndex])) {
                return;
            }
            if (draft.questionIndex < questionRequest.questions.length - 1) {
                setQuestionDraft({
                    ...draft,
                    questionIndex: draft.questionIndex + 1,
                });
            } else if (!isSendBusy()) {
                await decide(
                    questionRequest.id,
                    ApprovalDecision.Approve,
                    draft.answers.map((answer) => {
                        return [
                            resolveQuestionAnswer(answer),
                            ...answer.attachments.map((attachment) => attachment.path),
                        ]
                            .filter((part) => !!part)
                            .join('\n');
                    }),
                );
            }
        }

        async function toggleQuestionOption({
            label,
            isMultiSelect,
        }: Readonly<{
            label: string;
            isMultiSelect: boolean;
        }>) {
            if (!questionDraft || !activeAnswer) {
                return;
            }
            const picked = withActiveAnswer(questionDraft, {
                ...activeAnswer,
                selectedLabels: isMultiSelect
                    ? activeAnswer.selectedLabels.includes(label)
                        ? activeAnswer.selectedLabels.filter((existing) => existing !== label)
                        : [
                              ...activeAnswer.selectedLabels,
                              label,
                          ]
                    : [
                          label,
                      ],
                customAnswer: '',
            });
            setQuestionDraft(picked);
            if (isMultiSelect) {
                return;
            }
            /** Lets the pick show before the next question replaces it. */
            await wait({
                milliseconds: 200,
            });
            const current = host.instanceState.questionDraft;
            if (
                current?.requestId === picked.requestId &&
                current.questionIndex === picked.questionIndex &&
                resolveQuestionAnswer(current.answers[current.questionIndex]) === label
            ) {
                await advanceQuestion(current);
            }
        }

        /** While a question waits, the composer holds the custom answer instead of the message. */
        function changeComposerText(text: string) {
            const draft = readQuestionDraft();
            const answer = draft?.answers[draft.questionIndex];
            if (draft && answer) {
                setQuestionDraft(
                    withActiveAnswer(draft, {
                        ...answer,
                        customAnswer: text,
                    }),
                );
            } else {
                setComposerText(text);
            }
        }

        function findComposerTextarea() {
            return host.shadowRoot
                .querySelector(VirAiChatComposer.tagName)
                ?.shadowRoot?.querySelector('textarea');
        }

        function quoteIntoComposer(quote: string) {
            const text = appendMarkdownQuote({
                message: activeAnswer ? activeAnswer.customAnswer : state.composerText,
                quote,
            });
            changeComposerText(text);
            /** Waits for the box to render the new text. */
            requestAnimationFrame(() => {
                const textarea = findComposerTextarea();
                textarea?.focus();
                textarea?.setSelectionRange(text.length, text.length);
            });
        }

        const composerProvider = state.thread?.provider || draftSelection.provider;
        const commandListKey = toCommandListKey({
            provider: composerProvider,
            cwd,
        });
        /** A list for another provider or folder stays out, and the menu shows it loading. */
        const commands = state.composerCommands.get(commandListKey);
        const composerSummary = readComposerSummary(state.items);

        const composer = html`
            <${VirAiChatComposer.assign({
                hourCycle: inputs.context.hourCycle,
                text: activeAnswer ? activeAnswer.customAnswer : state.composerText,
                history: composerSummary.history,
                placeholder: activeAnswer
                    ? 'Type your own answer, or leave this blank to use the selected option'
                    : isDraft
                      ? 'Ask anything…'
                      : 'Ask for follow-up changes…',
                isRunning,
                isBusy: isSendBusy(),
                hasReply: !!inputs.threadId && composerSummary.hasReply,
                canSendInWorktree: isDraft && canCreateWorktree && !inputs.sidebarThreadId,
                attachments: activeAnswer ? activeAnswer.attachments : state.attachments,
                provider: composerProvider,
                customProviderId: state.thread
                    ? state.thread.customProviderId || undefined
                    : draftSelection.customProviderId,
                model: state.thread ? state.thread.model : draftSelection.model,
                effort: state.thread ? state.thread.effort || undefined : draftSelection.effort,
                speedTier: state.thread
                    ? state.thread.speedTier || undefined
                    : draftSelection.speedTier,
                isUltracodeEnabled: state.thread
                    ? state.thread.isUltracodeEnabled
                    : draftSelection.isUltracodeEnabled,
                runtimeMode: state.thread?.runtimeMode || state.runtimeMode,
                authCandidateIds,
                authScope: authScopesByOrigin[state.thread?.origin || findNewThreadOrigin(inputs)],
                threadId: state.thread?.id,
                /** A new tab in an existing thread has no priority of its own. */
                isPriority: isDraft && !inputs.sidebarThreadId ? state.isPriority : undefined,
                mcpFolder: isDraft ? cwd : undefined,
                commands,
                pathListing:
                    state.composerPathListing?.cwd === cwd ? state.composerPathListing : undefined,
                isShown: inputs.isShown,
                isMobile: inputs.context.screenSize === ScreenSize.Mobile,
                shortcuts: readComposerShortcuts(inputs.context, settings),
                questionActionLabel:
                    questionRequest && questionDraft
                        ? isResolvingRequest
                            ? 'Submitting…'
                            : questionDraft.questionIndex < questionRequest.questions.length - 1
                              ? 'Next question'
                              : questionRequest.questions.length > 1
                                ? 'Submit answers'
                                : 'Submit answer'
                        : undefined,
                canSubmitQuestion:
                    !!activeAnswer && !isResolvingRequest && !!resolveQuestionAnswer(activeAnswer),
            })}
                ${listen(VirAiChatComposer.events.textChange, (event) => {
                    changeComposerText(event.detail);
                })}
                ${listen(VirAiChatComposer.events.commandsRequested, async () => {
                    await loadComposerCommands({
                        provider: composerProvider,
                        cwd,
                        host,
                        updateState,
                    });
                })}
                ${listen(VirAiChatComposer.events.pathsRequested, async (event) => {
                    const pending = host.instanceState.composerPathListing;
                    if (
                        pending?.cwd === cwd &&
                        pending.folder === event.detail &&
                        pending.entries == undefined
                    ) {
                        return;
                    }
                    const listing = {
                        cwd,
                        folder: event.detail,
                        entries: undefined,
                    };
                    updateState({
                        composerPathListing: listing,
                    });
                    const entries = await wrapInTry(
                        async () => {
                            return (
                                await buildClient.call('listPathEntries', {
                                    folder: cwd,
                                    path: event.detail,
                                })
                            ).entries;
                        },
                        {
                            fallbackValue: [],
                        },
                    );
                    if (host.instanceState.composerPathListing === listing) {
                        updateState({
                            composerPathListing: {
                                ...listing,
                                entries,
                            },
                        });
                    }
                })}
                ${listen(VirAiChatComposer.events.modelChange, async (event) => {
                    const threadId = inputs.threadId;
                    await runAction(async () => {
                        if (threadId) {
                            const {thread} = await buildClient.call('setThreadModel', {
                                threadId,
                                ...event.detail,
                            });
                            updateState({
                                thread,
                            });
                        } else {
                            setNewThreadSettings({
                                modelSelection: event.detail,
                            });
                        }
                        /**
                         * Only the folder's own new-thread screen sets the folder's default. A new chat tab
                         * beside an existing thread leaves it alone.
                         */
                        const saveModelDefault = threadId
                            ? fillMissingModelDefaults
                            : inputs.isSidebarThread
                              ? saveFolderModelDefault
                              : undefined;
                        await saveModelDefault?.({
                            context: inputs.context,
                            folder: modelDefaultsFolder,
                            modelDefault: {
                                provider: event.detail.provider,
                                customProviderId: event.detail.customProviderId,
                                model: event.detail.model,
                                effort: event.detail.effort,
                            },
                        });
                    });
                })}
                ${listen(VirAiChatComposer.events.runtimeModeChange, async (event) => {
                    const threadId = inputs.threadId;
                    if (!threadId) {
                        setNewThreadSettings({
                            runtimeMode: event.detail,
                        });
                        return;
                    }
                    await runAction(async () => {
                        const {thread} = await buildClient.call('setThreadRuntimeMode', {
                            threadId,
                            runtimeMode: event.detail,
                        });
                        updateState({
                            thread,
                        });
                    });
                })}
                ${listen(VirAiChatComposer.events.authMethodChange, async (event) => {
                    const threadId = inputs.threadId;
                    const authMethodId = event.detail;
                    if (!threadId) {
                        setNewThreadSettings({
                            authMethodId,
                        });
                        /** Same as the model: only the folder's own new-thread screen saves it. */
                        if (inputs.isSidebarThread && authMethodId) {
                            await runAction(async () => {
                                await saveFolderAuthDefault({
                                    context: inputs.context,
                                    folder: modelDefaultsFolder,
                                    provider: draftSelection.provider,
                                    authMethodId,
                                });
                            });
                        }
                        return;
                    }
                    await runAction(async () => {
                        const {thread} = await buildClient.call('setThreadAuthMethod', {
                            threadId,
                            authMethodId: event.detail,
                        });
                        updateState({
                            thread,
                        });
                    });
                })}
                ${listen(VirAiChatComposer.events.priorityChange, (event) => {
                    setNewThreadSettings({
                        isPriority: event.detail,
                    });
                })}
                ${listen(VirAiChatComposer.events.submitted, async (event) => {
                    if (questionDraft) {
                        await advanceQuestion(questionDraft);
                    } else {
                        await send({
                            text: event.detail,
                            isInWorktree: false,
                        });
                    }
                })}
                ${listen(VirAiChatComposer.events.worktreeSubmitted, async (event) => {
                    await send({
                        text: event.detail,
                        isInWorktree: true,
                    });
                })}
                ${listen(VirAiChatComposer.events.filesPicked, async (event) => {
                    await attachFiles(event.detail);
                })}
                ${listen(VirAiChatComposer.events.textPasted, async (event) => {
                    await attachFile({
                        file: new File(
                            [
                                event.detail,
                            ],
                            pastedTextFilename,
                            {
                                type: 'text/plain',
                            },
                        ),
                        textPreview: event.detail.slice(0, attachmentPreviewLength),
                    });
                })}
                ${listen(VirAiChatComposer.events.attachmentOpened, (event) => {
                    updateState({
                        openedAttachments: event.detail,
                    });
                })}
                ${listen(
                    VirAiChatComposer.events.attachmentExpanded,
                    async ({detail: {id, path}}) => {
                        await runAction(async () => {
                            const {dataBase64} = await buildClient.call('readUpload', {
                                uploadPath: path,
                            });

                            function matchesAttachment(attachment: Readonly<ComposerAttachment>) {
                                return attachment.id === id && attachment.path === path;
                            }

                            function appendPastedText(text: string) {
                                const pasted = decodeBase64Text(dataBase64);
                                return text && !text.endsWith('\n')
                                    ? `${text}\n${pasted}`
                                    : text + pasted;
                            }

                            const draft = host.instanceState.questionDraft;
                            const answerIndex =
                                draft?.answers.findIndex(({attachments}) => {
                                    return attachments.some(matchesAttachment);
                                }) ?? -1;
                            const answer = draft?.answers[answerIndex];
                            if (draft && answer) {
                                if (host.instanceState.busyRequestId) {
                                    return;
                                }
                                setQuestionDraft({
                                    ...draft,
                                    answers: draft.answers.with(answerIndex, {
                                        ...answer,
                                        customAnswer: appendPastedText(answer.customAnswer),
                                        attachments: answer.attachments.filter(
                                            (attachment) => !matchesAttachment(attachment),
                                        ),
                                    }),
                                });
                            } else if (host.instanceState.attachments.some(matchesAttachment)) {
                                setComposerText(appendPastedText(host.instanceState.composerText));
                                setAttachments(
                                    host.instanceState.attachments.filter(
                                        (attachment) => !matchesAttachment(attachment),
                                    ),
                                );
                            }
                        });
                    },
                )}
                ${listen(VirAiChatComposer.events.attachmentRemoved, (event) => {
                    replaceAttachment(event.detail, undefined);
                })}
                ${listen(VirAiChatComposer.events.stopRequested, async () => {
                    const threadId = inputs.threadId;
                    if (!threadId || isSendBusy()) {
                        return;
                    }
                    updateState({
                        isSending: true,
                    });
                    await runAction(async () => {
                        const {withdrawnText} = await buildClient.call('interrupt', {
                            threadId,
                            withdrawRecentMessage: true,
                        });
                        if (withdrawnText) {
                            restoreWithdrawnMessage({
                                threadId,
                                withdrawnText,
                            });
                        }
                    });
                    updateState({
                        isSending: false,
                    });
                })}
                ${listen(VirAiChatComposer.events.forkRequested, async () => {
                    const threadId = inputs.threadId;
                    if (!threadId || isSendBusy()) {
                        return;
                    }
                    updateState({
                        isSending: true,
                    });
                    try {
                        await runAction(async () => {
                            const {thread} = await buildClient.call('forkThread', {
                                threadId,
                            });
                            dispatch(
                                new events.threadForked({
                                    detail: thread,
                                }),
                            );
                        });
                    } finally {
                        updateState({
                            isSending: false,
                        });
                    }
                })}
                ${listen(VirAiChatComposer.events.archiveRequested, async () => {
                    const threadId = inputs.threadId;
                    if (!threadId || isSendBusy()) {
                        return;
                    }
                    updateState({
                        isSending: true,
                    });
                    try {
                        const buildState = findBuildState(inputs.context);
                        const sidebarThread =
                            buildState && findSoleChatSidebarThread(buildState, state.thread);
                        if (
                            sidebarThread &&
                            !(await confirmThreadArchive({
                                context: inputs.context,
                                thread: sidebarThread,
                            }))
                        ) {
                            return;
                        }
                        await runAction(async () => {
                            if (sidebarThread) {
                                await buildClient.call('archiveSidebarThread', {
                                    sidebarThreadId: sidebarThread.id,
                                    deleteWorktree: true,
                                });
                                removeSidebarThread(buildState, sidebarThread.id);
                            } else {
                                await buildClient.call('archiveThread', {
                                    threadId,
                                });
                            }
                            dispatch(
                                new events.threadArchived({
                                    detail: undefined,
                                }),
                            );
                        });
                    } finally {
                        updateState({
                            isSending: false,
                        });
                    }
                })}
            ></${VirAiChatComposer}>
        `;
        const folderSettingsArgs = {
            folder: cwd,
            isAwaitingApproval: !!cwdFolderInfo?.hasUnapprovedSettings,
            trustedFolder: cwdFolderInfo?.trustedFolder,
            refusedFolder: cwdFolderInfo?.refusedFolder,
        };
        state.folderSettings.update(folderSettingsArgs);
        const folderSettings = state.folderSettings.isResolved()
            ? state.folderSettings.value
            : undefined;
        const isCwdUntrusted = !!folderSettings && !folderSettings.trustedFolder;
        /** A refused folder's modal only opens from its Trust… button. */
        const isTrustModalOpen =
            isCwdUntrusted &&
            (state.trustModal?.folder === cwd
                ? state.trustModal.isOpen
                : !folderSettings.refusedFolder);

        function closeTrustModal() {
            updateState({
                trustModal: {
                    folder: cwd,
                    isOpen: false,
                },
            });
        }

        async function refreshCwdTrust() {
            closeTrustModal();
            state.folderSettings.forceUpdate(folderSettingsArgs);
            await inputs.context.folderData.refresh();
        }
        const composerOrTrust = isCwdUntrusted
            ? html`
                  <div class="untrusted">
                      <span>Agent Storm won't run this folder's code until it's trusted.</span>
                      <${ViraButton.assign({
                          text: 'Trust…',
                          buttonSize: ViraSize.Small,
                      })}
                          ${listen('click', () => {
                              updateState({
                                  trustModal: {
                                      folder: cwd,
                                      isOpen: true,
                                  },
                              });
                          })}
                      ></${ViraButton}>
                  </div>
              `
            : composer;

        const settingsFileButton = folderSettings?.button;

        const projectName = projectPath ? findPathName(projectPath) : '';
        const isMobile = inputs.context.screenSize === ScreenSize.Mobile;

        const headerTitle =
            findListedThread(inputs.headerThreads?.value, inputs.headerThreadId)?.title ||
            state.thread?.title ||
            'New thread';

        const header = html`
            <header data-chat-header>
                <nav aria-label="Thread breadcrumb">
                    <ol>
                        ${isMobile
                            ? nothing
                            : html`
                                  <li class="project">
                                      <span class="crumb project-name" ${tooltip(cwd)}>
                                          ${projectName}
                                      </span>
                                  </li>
                                  <li class="separator" aria-hidden="true">/</li>
                              `}
                        <li class="title" aria-current="page">
                            <h2 aria-label=${headerTitle} ${tooltip(headerTitle)}>
                                <span class="crumb">${headerTitle}</span>
                            </h2>
                            ${settingsFileButton
                                ? guard([folderSettings], () => {
                                      return html`
                                          <${ViraButton.assign({
                                              icon: settingsFileButton.icon,
                                              rightSideIcon: settingsFileButton.rightSideIcon,
                                              buttonSize: ViraSize.Small,
                                              buttonEmphasis: ViraEmphasis.Subtle,
                                              color: settingsFileButton.color,
                                          })}
                                              aria-label="Review Agent Storm settings file"
                                              ${tooltip(html`
                                                  <div>
                                                      ${settingsFileButton.summary} Click to review
                                                      it.
                                                  </div>
                                                  ${folderSettings.files.map((file) => {
                                                      return html`
                                                          <div>${file.path}</div>
                                                          ${file.problem
                                                              ? html`
                                                                    <div>${file.problem}</div>
                                                                `
                                                              : nothing}
                                                      `;
                                                  })}
                                              `)}
                                              ${listen('click', () => {
                                                  updateState({
                                                      isSettingsModalOpen: true,
                                                  });
                                              })}
                                          ></${ViraButton}>
                                      `;
                                  })
                                : nothing}
                        </li>
                    </ol>
                </nav>
                <div class="actions">
                    ${status?.hasTag
                        ? html`
                              <${ViraTag.assign({
                                  text: status.label,
                                  size: ViraSize.Small,
                                  color: status.tagColor,
                              })}></${ViraTag}>
                          `
                        : nothing}
                    ${branch
                        ? html`
                              <span class="branch" ${tooltip(cwd)}>
                                  <${ViraIcon.assign({
                                      icon: branchIcon,
                                  })}></${ViraIcon}>
                                  ${branch}
                              </span>
                          `
                        : nothing}
                    ${canMoveToWorktree
                        ? html`
                              <${ViraButton.assign({
                                  text: isMobile ? undefined : 'Move to worktree',
                                  icon: worktreeIcon,
                                  buttonSize: ViraSize.Small,
                                  color: ViraColorVariant.Neutral,
                                  isDisabled: isRunning || isThreadActionBusy(),
                              })}
                                  ${tooltip('Continue this thread in a new worktree of its own')}
                                  ${listen('click', moveToWorktree)}
                              ></${ViraButton}>
                          `
                        : nothing}
                </div>
            </header>
        `;

        const errorMessage = state.error || state.threadReadError;
        const canExpandError =
            !!errorMessage && (errorMessage.length > 180 || errorMessage.includes('\n'));
        const errorBanner = errorMessage
            ? html`
                  <div class="error-banner" role="alert">
                      <${ViraIcon.assign({
                          icon: errorIcon,
                      })}></${ViraIcon}>
                      <div class="error-body">
                          <div
                              id="error-text"
                              class=${classMap({
                                  'error-text': true,
                                  clamped: !state.isErrorExpanded && canExpandError,
                              })}
                          >
                              <span>${errorMessage}</span>
                          </div>
                          ${canExpandError
                              ? html`
                                    <button
                                        type="button"
                                        aria-expanded=${state.isErrorExpanded}
                                        aria-controls="error-text"
                                        ${listen('click', () => {
                                            updateState({
                                                isErrorExpanded: !state.isErrorExpanded,
                                            });
                                        })}
                                    >
                                        ${state.isErrorExpanded ? 'Show less' : 'Show full error'}
                                    </button>
                                `
                              : nothing}
                      </div>
                  </div>
              `
            : nothing;

        const approval =
            request && !questionRequest
                ? html`
                      <${VirAiChatApproval.assign({
                          request,
                          requestCount: state.requests.length,
                          isBusy: isResolvingRequest || state.isMoving,
                      })}
                          ${listen(VirAiChatApproval.events.decided, async (event) => {
                              await decide(request.id, event.detail);
                          })}
                      ></${VirAiChatApproval}>
                  `
                : nothing;

        const question =
            questionRequest && questionDraft
                ? html`
                      <${VirAiChatQuestion.assign({
                          request: questionRequest,
                          draft: questionDraft,
                          isBusy: isResolvingRequest,
                      })}
                          ${listen(VirAiChatQuestion.events.optionToggled, async (event) => {
                              await toggleQuestionOption(event.detail);
                          })}
                          ${listen(VirAiChatQuestion.events.previousRequested, () => {
                              setQuestionDraft({
                                  ...questionDraft,
                                  questionIndex: Math.max(0, questionDraft.questionIndex - 1),
                              });
                          })}
                          ${listen(VirAiChatQuestion.events.dismissed, async () => {
                              await decide(questionRequest.id, ApprovalDecision.Decline);
                          })}
                          ${listen(VirAiChatQuestion.events.quoteRequested, (event) => {
                              quoteIntoComposer(event.detail);
                          })}
                      ></${VirAiChatQuestion}>
                  `
                : nothing;

        function renderContent() {
            if (isDraft) {
                return html`
                    <div class="lane draft">
                        <div class="lane-content hero-anchor">
                            <div class="hero">
                                <h1>${findPathName(inputs.repoPath)}</h1>
                                ${inputs.sidebarThreadId
                                    ? nothing
                                    : html`
                                          <${ViraInput.assign({
                                              value: state.threadTitle,
                                              placeholder: 'Thread name (optional)',
                                              showClearButton: true,
                                          })}
                                              class="thread-title-input"
                                              ${listen(ViraInput.events.valueChange, (event) => {
                                                  setNewThreadSettings({
                                                      threadTitle: event.detail,
                                                  });
                                              })}
                                          ></${ViraInput}>
                                      `}
                                ${errorBanner}
                            </div>
                            ${composerOrTrust}
                        </div>
                    </div>
                `;
            }

            return html`
                <${VirAiChatMinimap.assign({
                    turns: readMinimapTurns(state.items),
                })}>
                    <div
                        class="scroller"
                        ${listen('scroll', () => {
                            state.loadEarlierItemsNearTop?.();
                        })}
                        ${onDomCreated((element) => {
                            if (element instanceof HTMLElement) {
                                state.stickyScroll?.remove();
                                updateState({
                                    stickyScroll: stickToBottom(element),
                                });
                            }
                        })}
                    >
                        <div class="lane">
                            <div class="lane-content">
                                ${state.hasEarlierItems
                                    ? html`
                                          <div class="loading">Loading earlier messages…</div>
                                      `
                                    : nothing}
                                ${state.isLoading && !state.items.length
                                    ? html`
                                          <div class="loading">Loading thread…</div>
                                      `
                                    : html`
                                          <${VirAiChatTimeline.assign({
                                              items: state.items,
                                              isRunning,
                                              isTurnOpen:
                                                  !!state.thread &&
                                                  busyThreadStatuses[state.thread.status],
                                              backgroundTaskCount:
                                                  state.thread?.backgroundTaskCount ?? 0,
                                              commands,
                                              hourCycle: inputs.context.hourCycle,
                                          })}
                                              ${listen(
                                                  VirAiChatTimeline.events.attachmentOpened,
                                                  (event) => {
                                                      updateState({
                                                          openedAttachments: event.detail,
                                                      });
                                                  },
                                              )}
                                              ${listen(
                                                  VirAiChatTimeline.events.fileLinkOpened,
                                                  async (event) => {
                                                      const threadId = inputs.threadId;
                                                      if (!threadId) {
                                                          return;
                                                      }
                                                      await runAction(async () => {
                                                          await buildClient.call('showThreadFile', {
                                                              threadId,
                                                              folder: cwd,
                                                              path: event.detail,
                                                          });
                                                      });
                                                  },
                                              )}
                                              ${listen(
                                                  VirAiChatTimeline.events.quoteRequested,
                                                  (event) => {
                                                      quoteIntoComposer(event.detail);
                                                  },
                                              )}
                                          ></${VirAiChatTimeline}>
                                      `}
                                ${approval} ${question}
                            </div>
                        </div>
                    </div>
                </${VirAiChatMinimap}>
                <div class="lane composer-lane">
                    <div class="lane-content">${errorBanner} ${composerOrTrust}</div>
                </div>
            `;
        }

        return html`
            <div
                class="column"
                data-chat-column
                ${listen('click', (event) => {
                    if (
                        getSelection()?.type === 'Range' ||
                        event.composedPath().some((target) => {
                            return target instanceof Element && target.matches(interactiveSelector);
                        })
                    ) {
                        return;
                    }
                    findComposerTextarea()?.focus();
                })}
            >
                ${header}
                <div
                    class="content"
                    ${listen('dragenter', (event) => {
                        if (event.dataTransfer?.types.includes('Files')) {
                            updateState({
                                isDraggingFiles: true,
                            });
                        }
                    })}
                >
                    ${renderContent()}
                    ${state.isDraggingFiles
                        ? html`
                              <div
                                  class="drop-overlay"
                                  ${listen('dragover', (event) => {
                                      event.preventDefault();
                                      if (event.dataTransfer) {
                                          event.dataTransfer.dropEffect = 'copy';
                                      }
                                  })}
                                  ${listen('dragleave', () => {
                                      updateState({
                                          isDraggingFiles: false,
                                      });
                                  })}
                                  ${listen('drop', async (event) => {
                                      event.preventDefault();
                                      updateState({
                                          isDraggingFiles: false,
                                      });
                                      const files = event.dataTransfer
                                          ? collectDroppedFiles(event.dataTransfer)
                                          : [];
                                      if (files.length) {
                                          await attachFiles(files);
                                      }
                                  })}
                              >
                                  Drop files to attach
                              </div>
                          `
                        : nothing}
                </div>
                ${state.openedAttachments
                    ? html`
                          <${VirAiChatAttachmentViewer.assign({
                              gallery: state.openedAttachments,
                          })}
                              ${listen(VirAiChatAttachmentViewer.events.closed, () => {
                                  updateState({
                                      openedAttachments: undefined,
                                  });
                              })}
                              ${listen(VirAiChatAttachmentViewer.events.navigated, (event) => {
                                  if (state.openedAttachments) {
                                      updateState({
                                          openedAttachments: {
                                              ...state.openedAttachments,
                                              index: event.detail,
                                          },
                                      });
                                  }
                              })}
                          ></${VirAiChatAttachmentViewer}>
                      `
                    : nothing}
                ${isTrustModalOpen
                    ? html`
                          <${ViraModal.assign({
                              open: true,
                              modalTitle: folderSettings.reviewPullRequest
                                  ? 'Allow this PR to run code?'
                                  : 'Trust this folder?',
                              modalSubtitle: folderSettings.reviewPullRequest
                                  ? `Review of ${folderSettings.reviewPullRequest.owner}/${folderSettings.reviewPullRequest.repoName} #${folderSettings.reviewPullRequest.number}`
                                  : cwd,
                          })}
                              ${listen(ViraModal.events.modalClose, closeTrustModal)}
                          >
                              ${folderSettings.reviewPullRequest
                                  ? html`
                                        <${VirReviewFolderTrust.assign({
                                            folder: cwd,
                                            pullRequest: folderSettings.reviewPullRequest,
                                        })}
                                            ${listen(
                                                VirReviewFolderTrust.events.trustDeclined,
                                                closeTrustModal,
                                            )}
                                            ${listen(
                                                VirReviewFolderTrust.events.trustChange,
                                                refreshCwdTrust,
                                            )}
                                        ></${VirReviewFolderTrust}>
                                    `
                                  : html`
                                        <${VirFolderTrust.assign({
                                            folder: cwd,
                                            trustedFolder: undefined,
                                            refusedFolder: folderSettings.refusedFolder,
                                            showCancel: true,
                                        })}
                                            ${listen(VirFolderTrust.events.cancel, closeTrustModal)}
                                            ${listen(
                                                VirFolderTrust.events.trustChange,
                                                refreshCwdTrust,
                                            )}
                                        ></${VirFolderTrust}>
                                    `}
                          </${ViraModal}>
                      `
                    : nothing}
                ${state.isSettingsModalOpen
                    ? html`
                          <${VirFolderSettingsModal.assign({
                              context: inputs.context,
                              folder: cwd,
                          })}
                              ${listen(VirFolderSettingsModal.events.decide, () => {
                                  state.folderSettings.forceUpdate(folderSettingsArgs);
                              })}
                              ${listen(VirFolderSettingsModal.events.close, () => {
                                  updateState({
                                      isSettingsModalOpen: false,
                                  });
                              })}
                          ></${VirFolderSettingsModal}>
                      `
                    : nothing}
            </div>
        `;
    },
});
