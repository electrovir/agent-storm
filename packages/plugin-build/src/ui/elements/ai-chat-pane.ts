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
import {extractErrorMessage} from '@augment-vir/common';
import {guard, html, keyed, listen, type HtmlInterpolation} from 'element-vir';
import {defineShape} from 'object-shape-tester';
import {createSizedIcon, LucideMessageSquareIcon} from 'vira';
import {aiChatPaneId, aiChatTabLabel, parseThreadScope} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {
    findActiveThread,
    findBuildState,
    newThreadScope,
    removeThread,
    storeThread,
    type BuildState,
} from '../../util/build-state.js';
import {VirAiChatTabIcon} from './vir-ai-chat-tab-icon.element.js';
import {VirAiChatTabTitle} from './vir-ai-chat-tab-title.element.js';
import {VirAiChat} from './vir-ai-chat.element.js';

const aiChatIcon = createSizedIcon(LucideMessageSquareIcon, 14);

/** An AI Chat tab's own state. */
const aiChatTabStateShape = defineShape({
    /** The thread the tab shows. Empty until the tab's first message creates one. */
    threadId: '',
    /** Set on an extra tab in a thread's tabs, whose own thread stays out of the sidebar. */
    parentThreadId: '',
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
    function setTabThread(threadId: string) {
        params.writeLayout((current) => {
            return updateTabState(current, {
                tabId: params.tabId,
                state: {
                    threadId,
                } satisfies Partial<typeof aiChatTabStateShape.runtimeType>,
            });
        });
    }

    const isSidebarThread = params.scope === newThreadScope;
    const buildState = findBuildState(params.context);
    const scopeThreadId = parseThreadScope(params.scope);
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
                parentThreadId: params.tabState.parentThreadId || undefined,
                isSidebarThread,
                isReviewFolder: isReviewFolder(params),
                headerThreads: buildState?.threads,
                headerThreadId: scopeThreadId,
            })}
                ${listen(VirAiChat.events.threadCreated, async (event) => {
                    const state = findBuildState(params.context);
                    if (state) {
                        storeThread(state, event.detail.thread);
                    }
                    setTabThread(event.detail.thread.id);
                    try {
                        await event.detail.creation;
                    } catch {
                        /** The draft composer already put the failed message back. */
                        if (state) {
                            removeThread(state, event.detail.thread.id);
                        }
                        setTabThread('');
                    }
                })}
                ${listen(VirAiChat.events.threadArchived, () => {
                    setTabThread('');
                })}
                ${listen(VirAiChat.events.threadForked, (event) => {
                    const state = findBuildState(params.context);
                    if (state) {
                        storeThread(state, event.detail);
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
                                    parentThreadId: event.detail.parentThreadId || '',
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
        if (!state || !tabState.threadId || !tabState.parentThreadId) {
            return aiChatTabLabel;
        }
        const cached = chatTabTitleBindings.get(tabState);
        if (
            cached?.source.sideChats === state.sideChats &&
            cached.source.threadId === tabState.threadId
        ) {
            return cached.binding;
        }
        const source = {
            sideChats: state.sideChats,
            threadId: tabState.threadId,
        };
        const binding = guard(
            [
                source.sideChats,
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
     * Nothing shows a side chat once its tab closes, so closing the tab archives the chat instead
     * of leaving it running and asking questions no one can see.
     */
    confirmClose({tabState}) {
        if (tabState.parentThreadId && tabState.threadId) {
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
