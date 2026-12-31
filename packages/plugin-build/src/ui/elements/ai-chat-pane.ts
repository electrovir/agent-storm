import {parsePaneGroupKey} from '@agent-storm/common';
import {
    addTab,
    createTabId,
    findTabGroupId,
    PaneAttention,
    PaneMounting,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {isReviewFolder} from '@agent-storm/plugin-review';
import {extractErrorMessage, getObjectTypedEntries} from '@augment-vir/common';
import {guard, html, keyed, listen, type HtmlInterpolation} from 'element-vir';
import {defineShape} from 'object-shape-tester';
import {createSizedIcon, LucideMessageSquareIcon} from 'vira';
import {
    aiChatPaneId,
    aiChatTabLabel,
    chatThreadIdShape,
    parseThreadScope,
    type ChatThreadId,
    type SidebarThreadId,
} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {
    findActiveThread,
    findBuildState,
    findListedThread,
    newThreadScope,
    removeChat,
    removeSidebarThread,
    storeChat,
    storeSidebarThread,
    type BuildState,
} from '../../util/build-state.js';
import {VirAiChatTabIcon} from './vir-ai-chat-tab-icon.element.js';
import {VirAiChatTabTitle} from './vir-ai-chat-tab-title.element.js';
import {VirAiChat} from './vir-ai-chat.element.js';

const aiChatIcon = createSizedIcon(LucideMessageSquareIcon, 14);

/** An AI Chat tab's own state. */
const aiChatTabStateShape = defineShape({
    /** The chat thread the tab shows. Empty until the tab's first message creates one. */
    threadId: chatThreadIdShape,
});

const chatTabTitleBindings = new WeakMap<
    Readonly<typeof aiChatTabStateShape.runtimeType>,
    Readonly<{
        source: (typeof VirAiChatTabTitle.InputsType)['source'];
        binding: HtmlInterpolation;
    }>
>();

const chatTabIconBindings = new WeakMap<
    Readonly<typeof aiChatTabStateShape.runtimeType>,
    Readonly<{
        state: BuildState;
        threadId: string;
        binding: HtmlInterpolation;
    }>
>();

function renderAiChat(params: PaneRenderParams<typeof aiChatTabStateShape>) {
    /** Without a `threadId` the tab goes back to the new-thread composer. */
    function setTabThread(threadId?: ChatThreadId) {
        params.writeLayout((current) => {
            return updateTabState(current, {
                tabId: params.tabId,
                state: {
                    threadId: threadId || ('' satisfies string as ChatThreadId),
                } satisfies Partial<typeof aiChatTabStateShape.runtimeType>,
            });
        });
    }

    const isSidebarThread = params.scope === newThreadScope;
    const buildState = findBuildState(params.context);
    const scopeThreadId = isSidebarThread
        ? undefined
        : (parseThreadScope(params.scope) satisfies string | undefined as
              | SidebarThreadId
              | undefined);
    /**
     * The new-thread screen's tab stores the thread it creates until the handoff to that thread
     * resets the draft. A reload in between leaves the id behind, which would reopen that thread on
     * every later new thread.
     */
    const threadId = (!isSidebarThread && params.tabState.threadId) || undefined;
    return keyed(
        threadId || `draft:${params.tabId}`,
        html`
            <${VirAiChat.assign({
                context: params.context,
                threadId,
                repoPath: params.folder,
                draftTabId: isSidebarThread ? undefined : params.tabId,
                isShown: params.isDisplayed && params.isActive,
                sidebarThreadId: scopeThreadId,
                isSidebarThread,
                isReviewFolder: isReviewFolder(params),
                headerThreads: buildState?.threads,
                headerThreadId: scopeThreadId,
            })}
                ${listen(VirAiChat.events.threadCreated, async (event) => {
                    const state = findBuildState(params.context);
                    if (state) {
                        storeChat(state, event.detail.thread);
                        if (event.detail.sidebarThread) {
                            storeSidebarThread(state, event.detail.sidebarThread);
                        }
                    }
                    setTabThread(event.detail.thread.id);
                    try {
                        await event.detail.creation;
                    } catch {
                        /** The draft composer already put the failed message back. */
                        if (state) {
                            removeChat(state, event.detail.thread.id);
                            if (event.detail.sidebarThread) {
                                removeSidebarThread(state, event.detail.sidebarThread.id);
                            }
                        }
                        setTabThread();
                    }
                })}
                ${listen(VirAiChat.events.threadArchived, () => {
                    setTabThread();
                })}
                ${listen(VirAiChat.events.threadForked, (event) => {
                    const state = findBuildState(params.context);
                    if (state) {
                        storeChat(state, event.detail);
                    }
                    params.writeLayout((current) => {
                        const groupId = findTabGroupId(current, params.tabId);
                        const group = groupId && current.groups[groupId];
                        return addTab(current, {
                            tab: {
                                id: createTabId(aiChatPaneId),
                                kind: aiChatPaneId,
                                state: {
                                    threadId: event.detail.id,
                                } satisfies typeof aiChatTabStateShape.runtimeType,
                            },
                            groupId,
                            index: group ? group.tabIds.indexOf(params.tabId) + 1 : undefined,
                        });
                    });
                })}
            ></${VirAiChat}>
        `,
    );
}

/** A Build chat thread in a folder's tabs, beside its terminals and diffs. */
export const aiChatPane: PaneDefinition<typeof aiChatTabStateShape> = {
    id: aiChatPaneId,
    tabStateShape: aiChatTabStateShape,
    label() {
        return aiChatTabLabel;
    },
    newTabEntries() {
        return [
            {
                label: aiChatTabLabel,
                state: undefined,
            },
        ];
    },
    icon: aiChatIcon,
    renderTabLabel({tabState, context}) {
        const state = findBuildState(context);
        if (!state || !tabState.threadId) {
            return aiChatTabLabel;
        }
        const cached = chatTabTitleBindings.get(tabState);
        if (cached?.source.chats === state.chats && cached.source.threadId === tabState.threadId) {
            return cached.binding;
        }
        const source = {
            chats: state.chats,
            threadId: tabState.threadId,
        };
        const binding = guard(
            [
                source.chats,
                source.threadId,
            ],
            () => {
                /** The element subscribes to its inputs only in init, so new inputs need a new element. */
                return keyed(
                    source,
                    html`
                        <${VirAiChatTabTitle.assign({
                            source,
                        })}></${VirAiChatTabTitle}>
                    `,
                );
            },
        );
        chatTabTitleBindings.set(tabState, {
            source,
            binding,
        });
        return binding;
    },
    renderTabIcon({tabState, context}) {
        const state = findBuildState(context);
        if (!state || !tabState.threadId) {
            return undefined;
        }
        const cached = chatTabIconBindings.get(tabState);
        if (cached?.state === state && cached.threadId === tabState.threadId) {
            return cached.binding;
        }
        const inputs = {
            threadLists: state,
            threadId: tabState.threadId,
            icon: aiChatIcon,
        };
        /** The element subscribes to its inputs only in init, so new inputs need a new element. */
        const binding = keyed(
            inputs,
            html`
                <${VirAiChatTabIcon.assign(inputs)}></${VirAiChatTabIcon}>
            `,
        );
        chatTabIconBindings.set(tabState, {
            state,
            threadId: tabState.threadId,
            binding,
        });
        return binding;
    },
    findAttention({tabState, context}) {
        const state = findBuildState(context);
        const thread = state && findActiveThread(state, tabState.threadId);
        return thread?.isAskingQuestion
            ? PaneAttention.Question
            : thread?.hasUnreadReply
              ? PaneAttention.NewReply
              : undefined;
    },
    /** Stays mounted once shown so a running thread keeps streaming into its timeline. */
    mounting: PaneMounting.OnceDisplayed,
    isAvailable() {
        return true;
    },
    render: renderAiChat,
    /**
     * Nothing shows a thread's AI chat once its tab closes, so closing any chat tab in a sidebar
     * thread archives that chat instead of leaving it running or unread where no one can see it.
     */
    confirmClose({tabId, tabState, context}) {
        const state = findBuildState(context);
        /** The new-thread screen's tab can keep a created thread's id that it doesn't show. */
        const isDraftTab = getObjectTypedEntries(
            context.uiLayout.value.layout?.tabLayouts || {},
        ).some(
            ([
                layoutKey,
                layout,
            ]) => {
                return (
                    !!layout.tabs[tabId] && parsePaneGroupKey(layoutKey).scope === newThreadScope
                );
            },
        );
        if (
            !isDraftTab &&
            tabState.threadId &&
            state &&
            findListedThread(state.chats.value, tabState.threadId)
        ) {
            void buildClient
                .call('archiveThread', {
                    threadId: tabState.threadId,
                })
                .catch((error: unknown) => window.alert(extractErrorMessage(error)));
        }
        return true;
    },
    menuEntries({tabState}) {
        return tabState.threadId
            ? [
                  {
                      content: 'Restart',
                      async onClick() {
                          try {
                              await buildClient.call('restartThread', {
                                  threadId: tabState.threadId,
                              });
                          } catch (error) {
                              window.alert(extractErrorMessage(error));
                          }
                      },
                  },
              ]
            : [];
    },
};
