import {
    diffPaneId,
    PaneKind,
    parsePaneGroupKey,
    reviewPaneId,
    sessionScopeMoveEndpoint,
    SplitEdge,
    toPaneGroupKey,
} from '@agent-storm/common';
import {
    addTab,
    closeTab,
    createTabId,
    createTabLayout,
    defineActivity,
    fetchApi,
    findShownTabIdOfKind,
    findTabGroupId,
    listGroupIds,
    moveTab,
    noPaneAttentions,
    paneAttentionPriority,
    selectTab,
    showViewerTab,
    VirPaneGroup,
    type TabLayout,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    filterMap,
    getObjectTypedEntries,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, html, keyed, listen, nothing} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {
    parseThreadScope,
    ThreadStatus,
    toThreadScope,
    type ChatThreadId,
    type SidebarThread,
    type SidebarThreadId,
} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {buildMemory} from '../../util/build-memory.js';
import {
    buildActivityId,
    createBuildState,
    findBuildRedirect,
    findListedThread,
    findSidebarThread,
    newThreadScope,
    newThreadSubPath,
    startThreadSync,
    type BuildState,
} from '../../util/build-state.js';
import {findStrayChatTabIds} from '../../util/stray-chat-tabs.js';
import {isReviewTabsWanted, readShownThreadStatus} from '../../util/thread-activity.js';
import {findChatTab} from '../../util/viewer-placement.js';
import {aiChatPane} from './ai-chat-pane.js';
import {VirAiChat} from './vir-ai-chat.element.js';
import {VirBuildSidebar} from './vir-build-sidebar.element.js';

const messageCountsByChatList = new WeakMap<
    BuildState['chats']['value'],
    ReadonlyMap<SidebarThreadId, number>
>();

/** The sidebar thread's message count across all of its chats. */
function countThreadMessages(chats: BuildState['chats']['value'], threadId: SidebarThreadId) {
    const messageCounts = getOrSetFromMap(messageCountsByChatList, chats, () => {
        const counts = new Map<SidebarThreadId, number>();
        chats.forEach(({sidebarThreadId, userMessageCount}) => {
            if (sidebarThreadId != undefined) {
                counts.set(sidebarThreadId, (counts.get(sidebarThreadId) ?? 0) + userMessageCount);
            }
        });
        return counts;
    });
    return {
        userMessageCount: messageCounts.get(threadId) ?? 0,
    };
}

/** The pane group key of a sidebar thread's tabs in the folder it works in. */
function toSidebarThreadLayoutKey(sidebarThread: Readonly<SidebarThread>) {
    return toPaneGroupKey({
        folder: sidebarThread.cwd || sidebarThread.repoPath,
        scope: toThreadScope(sidebarThread.id),
    });
}

const approvalCountsByChatList = new WeakMap<BuildState['chats']['value'], number>();
const defaultTabsByBuildState = new WeakMap<
    Readonly<BuildState>,
    Readonly<{
        threadId: SidebarThreadId | undefined;
        chats: BuildState['chats']['value'] | undefined;
        isReviewWanted: boolean;
        tabs: NonNullable<typeof VirPaneGroup.InputsType.defaultTabs>;
    }>
>();

/** An AI Chat tab showing `threadId` in its sidebar thread's tabs. */
function createChatTab(threadId: ChatThreadId | '') {
    return {
        kind: aiChatPane.id,
        state: {
            threadId,
        },
    };
}

function readDefaultTabs({
    state,
    threadId,
    isReviewWanted,
}: Readonly<{
    state: Readonly<BuildState>;
    threadId: SidebarThreadId | undefined;
    isReviewWanted: boolean;
}>) {
    const chats = threadId ? state.chats.value : undefined;
    const cached = defaultTabsByBuildState.get(state);
    if (
        cached &&
        cached.threadId === threadId &&
        cached.chats === chats &&
        cached.isReviewWanted === isReviewWanted
    ) {
        return cached.tabs;
    }
    const threadChats =
        threadId && chats
            ? filterMap(
                  chats,
                  (chat) => {
                      return chat.sidebarThreadId === threadId ? createChatTab(chat.id) : undefined;
                  },
                  check.isDefined,
              )
            : [];
    /** A PR waiting on the viewer opens on its diff, with the Review tab beside it. */
    const firstGroupTabs = [
        ...(isReviewWanted
            ? [
                  {
                      kind: diffPaneId,
                  },
              ]
            : []),
        ...(threadChats.length
            ? threadChats
            : [
                  createChatTab(''),
              ]),
    ];
    const tabs = isReviewWanted
        ? [
              firstGroupTabs,
              [
                  {
                      kind: reviewPaneId,
                  },
              ],
          ]
        : [
              firstGroupTabs,
          ];
    defaultTabsByBuildState.set(state, {
        threadId,
        chats,
        isReviewWanted,
        tabs,
    });
    return tabs;
}

/**
 * Shows the tab of `kind` in `groupId`, moving it there from another group or adding one when the
 * layout has none.
 */
function placeTabOfKind(
    layout: Readonly<TabLayout>,
    {
        kind,
        groupId,
        index,
    }: Readonly<{
        kind: string;
        groupId: string;
        index: number;
    }>,
) {
    const tabId = findShownTabIdOfKind(layout, kind);
    if (!tabId) {
        return addTab(layout, {
            tab: {
                id: createTabId(kind),
                kind,
            },
            groupId,
            index,
        });
    }
    return findTabGroupId(layout, tabId) === groupId
        ? selectTab(layout, tabId)
        : moveTab(layout, {
              tabId,
              groupId,
              index,
          });
}

/**
 * Shows the Diff tab in the leftmost group and the Review tab in the rightmost one. Review only
 * splits off into a new group when the layout has just one, so it never adds a third column.
 */
function showReviewTabs(layout: Readonly<TabLayout>) {
    const [leftGroupId] = listGroupIds(layout);
    if (!leftGroupId) {
        return layout;
    }
    const withDiff = placeTabOfKind(layout, {
        kind: diffPaneId,
        groupId: leftGroupId,
        index: 0,
    });
    const groupIds = listGroupIds(withDiff);
    const rightGroupId = groupIds.length > 1 ? groupIds.at(-1) : undefined;
    const reviewTabId = findShownTabIdOfKind(withDiff, reviewPaneId) || createTabId(reviewPaneId);
    const withReview = rightGroupId
        ? placeTabOfKind(withDiff, {
              kind: reviewPaneId,
              groupId: rightGroupId,
              index: withDiff.groups[rightGroupId]?.tabIds.length ?? 0,
          })
        : addTab(withDiff, {
              tab: {
                  id: reviewTabId,
                  kind: reviewPaneId,
              },
              groupId: leftGroupId,
              splitEdge: SplitEdge.Right,
          });
    const diffTabId = findShownTabIdOfKind(withReview, diffPaneId);
    return diffTabId ? selectTab(withReview, diffTabId) : withReview;
}

/** Each Build state's last routed tab that was shown. See where `buildActivity` renders it. */
const shownRoutedTabs = new WeakMap<Readonly<BuildState>, string>();

/**
 * Chat threads with Claude and Codex, listed by repo, one open at a time. Each thread has its own
 * tabs, starting with just its chat, and its own terminals.
 */
export const buildActivity = defineActivity({
    id: buildActivityId,
    label: 'Build',
    /** The plugin itself starts off, so its one activity shows as soon as the plugin is on. */
    isEnabledByDefault: true,
    createState: createBuildState,
    mobileMenuTitle: 'Threads',
    sidebar: {
        widthSetting: buildMemory.sidebarWidth,
        render({context, state, route}) {
            return html`
                <${VirBuildSidebar.assign({
                    context,
                    route,
                    buildState: state,
                })}></${VirBuildSidebar}>
            `;
        },
    },
    isKeptMounted: true,
    render({context, state, route}) {
        const [
            firstSubPath,
            tabThreadId,
        ] = route.subPaths;
        const draftRepoPath = state.draftRepoPath.value;
        const threadId =
            firstSubPath === newThreadSubPath
                ? undefined
                : (firstSubPath satisfies string | undefined as SidebarThreadId | undefined);
        const folderInfo = context.folderData.value.folderInfo;
        /**
         * The server won't save a tab layout for a folder that no longer exists, so a thread whose
         * worktree was deleted would recreate its tabs on every render. A saved repo stays listed
         * after its checkout is renamed or deleted, with a `createdAtMs` of 0 because the server
         * couldn't stat it.
         */
        function isFolderGone(path: string) {
            return !!folderInfo.size && !folderInfo.get(path)?.createdAtMs;
        }
        function findThreadFolder(thread: Readonly<SidebarThread>) {
            return (!isFolderGone(thread.cwd) && thread.cwd) || thread.repoPath;
        }
        /**
         * A thread usually has its layout well before its PR waits on the viewer, so `defaultTabs`
         * alone would miss it. Done once per PR so closing the tabs keeps them closed. The shown
         * thread waits until the user leaves it, so its tabs don't move while they're reading
         * them.
         */
        if (context.uiLayout.value.layout) {
            let openedReviewTabs: ReturnType<typeof buildMemory.reviewTabsPrUrl.read> | undefined;
            state.threads.value?.forEach((sidebarThread) => {
                if (sidebarThread.id === threadId) {
                    return;
                }
                const threadFolder = findThreadFolder(sidebarThread);
                const threadPr = folderInfo.get(threadFolder);
                if (
                    !threadPr?.prUrl ||
                    !isReviewTabsWanted({
                        thread: countThreadMessages(state.chats.value, sidebarThread.id),
                        folder: threadPr,
                    })
                ) {
                    return;
                }
                openedReviewTabs ||= buildMemory.reviewTabsPrUrl.read();
                if (openedReviewTabs[sidebarThread.id] === threadPr.prUrl) {
                    return;
                }
                const threadLayoutKey = toPaneGroupKey({
                    folder: threadFolder,
                    scope: toThreadScope(sidebarThread.id),
                });
                /**
                 * A thread with no layout in its folder yet, such as one that moved into a
                 * worktree, gets its review tabs once it's shown.
                 */
                if (!context.uiLayout.value.layout?.tabLayouts[threadLayoutKey]) {
                    return;
                }
                buildMemory.reviewTabsPrUrl.writeFolder({
                    folder: sidebarThread.id,
                    value: threadPr.prUrl,
                });
                context.uiLayout.updateTabLayout({
                    folder: threadLayoutKey,
                    update(current) {
                        return current && showReviewTabs(current);
                    },
                });
            });
        }

        if (!threadId && !(firstSubPath === newThreadSubPath && draftRepoPath)) {
            return html`
                <div
                    style=${css`
                        display: flex;
                        flex-direction: column;
                        align-items: center;
                        justify-content: center;
                        gap: 6px;
                        height: 100%;
                        padding: 16px;
                        box-sizing: border-box;
                        text-align: center;
                    `}
                >
                    <strong>Pick a thread to continue</strong>
                    <span
                        style=${css`
                            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                        `}
                    >
                        Select a thread, or start a new one from a project in the sidebar.
                    </span>
                </div>
            `;
        }

        const thread = threadId ? findSidebarThread(state, threadId) : undefined;

        if (threadId && !thread) {
            return nothing;
        }

        const folder = thread ? findThreadFolder(thread) : draftRepoPath || '';
        if (thread && isFolderGone(folder)) {
            const latestChat = state.chats.value
                .filter((chat) => chat.sidebarThreadId === thread.id)
                .toSorted((first, second) => second.updatedAt - first.updatedAt)[0];
            return html`
                <div
                    style=${css`
                        display: flex;
                        flex-direction: column;
                        height: 100%;
                    `}
                >
                    <span
                        style=${css`
                            padding: 4px 8px;
                            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                        `}
                    >
                        ${folder} no longer exists, so this thread has no tabs.
                    </span>
                    ${latestChat
                        ? keyed(
                              latestChat.id,
                              html`
                                  <${VirAiChat.assign({
                                      context,
                                      threadId: latestChat.id,
                                      repoPath: folder,
                                      isShown: true,
                                  })}></${VirAiChat}>
                              `,
                          )
                        : nothing}
                </div>
            `;
        }
        const scope = threadId ? toThreadScope(threadId) : newThreadScope;
        const layoutKey = toPaneGroupKey({
            folder,
            scope,
        });
        const folderPr = folderInfo.get(folder);
        const isReviewWanted = isReviewTabsWanted({
            thread: thread ? countThreadMessages(state.chats.value, thread.id) : undefined,
            folder: folderPr,
        });
        const tabLayouts = context.uiLayout.value.layout?.tabLayouts;
        const isLayoutMissing = !!thread && !!tabLayouts && !tabLayouts[layoutKey];
        /**
         * A pane group is keyed by folder, so a thread that moves into a worktree would start over
         * with default tabs. It keeps the tabs it had in its previous folder instead.
         */
        const previousFolderLayoutKey = isLayoutMissing
            ? getObjectTypedKeys(tabLayouts).find((key) => {
                  return key !== layoutKey && parsePaneGroupKey(key).scope === scope;
              })
            : undefined;
        if (previousFolderLayoutKey && thread) {
            context.uiLayout.updateTabLayout({
                folder: layoutKey,
                update() {
                    const previousLayout = context.uiLayout.getTabLayout(previousFolderLayoutKey);
                    if (!previousLayout) {
                        return previousLayout;
                    }
                    const cleanedLayout = findStrayChatTabIds({
                        tabs: previousLayout.tabs,
                        sidebarThreadId: thread.id,
                        folder,
                        chats: state.chats.value,
                        paneThreads: state.paneThreads.value,
                        hasLoadedThreads: state.hasLoadedThreads.value,
                    }).reduce((layout, tabId) => closeTab(layout, tabId), previousLayout);
                    return isReviewWanted ? showReviewTabs(cleanedLayout) : cleanedLayout;
                },
            });
        }
        /**
         * A tab holding a chat that belongs to a different sidebar thread, or a Review/Watch thread
         * from a different folder, closes so it doesn't show under the wrong entry.
         */
        const savedTabs = threadId && context.uiLayout.value.layout?.tabLayouts[layoutKey]?.tabs;
        const strayChatTabs =
            savedTabs && threadId
                ? findStrayChatTabIds({
                      tabs: savedTabs,
                      sidebarThreadId: threadId,
                      folder,
                      chats: state.chats.value,
                      paneThreads: state.paneThreads.value,
                      hasLoadedThreads: state.hasLoadedThreads.value,
                  })
                : undefined;
        if (strayChatTabs?.length) {
            context.uiLayout.updateTabLayout({
                folder: layoutKey,
                update(current) {
                    return (
                        current &&
                        strayChatTabs.reduce((layout, tabId) => closeTab(layout, tabId), current)
                    );
                },
            });
        }
        /**
         * A notification about a thread shown in this thread's tabs, such as the folder's AI Watch
         * thread, routes here with that thread's id after this one's. Its tab shows once per visit
         * to the route, so the user can switch tabs while the route stays. A tab that isn't added
         * yet, such as a watch thread's before the Review plugin's next poll, shows once it is.
         */
        const routedTab = threadId && tabThreadId ? `${threadId}/${tabThreadId}` : undefined;
        const routedTabId =
            routedTab && routedTab !== shownRoutedTabs.get(state)
                ? getObjectTypedValues(tabLayouts?.[layoutKey]?.tabs || {}).find((tab) => {
                      return tab.kind === aiChatPane.id && tab.state?.threadId === tabThreadId;
                  })?.id
                : undefined;
        if (!routedTab) {
            shownRoutedTabs.delete(state);
        } else if (routedTabId) {
            shownRoutedTabs.set(state, routedTab);
            context.uiLayout.updateTabLayout({
                folder: layoutKey,
                update(current) {
                    return current && selectTab(current, routedTabId);
                },
            });
        }
        /**
         * A shown thread without a layout gets its review tabs from `defaultTabs` or with the tabs
         * it brings from its previous folder, so leaving it mustn't rearrange them again.
         */
        if (thread && folderPr?.prUrl && isReviewWanted && isLayoutMissing) {
            buildMemory.reviewTabsPrUrl.writeFolder({
                folder: thread.id,
                value: folderPr.prUrl,
            });
        }
        const defaultTabs = readDefaultTabs({
            state,
            threadId,
            isReviewWanted,
        });

        return keyed(
            `${scope}:${folder}`,
            html`
                <${VirPaneGroup.assign({
                    folder,
                    active: true,
                    context,
                    scope,
                    defaultTabs,
                })}
                    ${listen(VirAiChat.events.threadCreated, async (event) => {
                        const newThreadId = (event.detail.sidebarThread?.id ||
                            event.detail.thread.id) satisfies string as SidebarThreadId;
                        if (threadId) {
                            return;
                        }
                        const draftLayout = context.uiLayout.getTabLayout(layoutKey);
                        /**
                         * A pane group only lists the terminals in its own scope, so the thread's copy of
                         * the draft's terminal tabs would close unless their sessions move to the thread
                         * before it opens.
                         */
                        if (
                            draftLayout &&
                            getObjectTypedValues(draftLayout.tabs).some((tab) => {
                                return check.isEnumValue(tab.kind, PaneKind);
                            })
                        ) {
                            try {
                                await fetchApi(sessionScopeMoveEndpoint, HttpMethod.Post, {
                                    requestData: {
                                        folder,
                                        fromScope: scope,
                                        toScope: toThreadScope(newThreadId),
                                    },
                                });
                            } catch {
                                /** The thread still opens, and its terminals stay in the draft. */
                            }
                        }
                        /**
                         * The thread keeps the draft's tabs and splits. Its AI Chat tab already points at
                         * the new thread, so this copy happens before that's cleared.
                         */
                        const targetFolder =
                            event.detail.thread.cwd || event.detail.thread.repoPath;
                        const cleanedDraftLayout = draftLayout
                            ? findStrayChatTabIds({
                                  tabs: draftLayout.tabs,
                                  sidebarThreadId: newThreadId,
                                  folder: targetFolder,
                                  chats: state.chats.value,
                                  paneThreads: state.paneThreads.value,
                                  hasLoadedThreads: state.hasLoadedThreads.value,
                              }).reduce((layout, tabId) => closeTab(layout, tabId), draftLayout)
                            : draftLayout;
                        context.uiLayout.updateTabLayout({
                            folder: toPaneGroupKey({
                                folder: targetFolder,
                                scope: toThreadScope(newThreadId),
                            }),
                            update(current) {
                                return current ? undefined : cleanedDraftLayout;
                            },
                        });
                        /**
                         * The draft starts over, so the next new thread neither opens on this one (its AI
                         * Chat tab already stores the new thread) nor inherits its tabs.
                         */
                        context.uiLayout.updateTabLayout({
                            folder: layoutKey,
                            update() {
                                return createTabLayout(
                                    defaultTabs.map((groupTabs) => {
                                        return groupTabs.map((tab) => {
                                            return {
                                                ...tab,
                                                id: createTabId(tab.kind),
                                            };
                                        });
                                    }),
                                );
                            },
                        });
                        state.draftRepoPath.setValue(undefined);
                        buildMemory.selectedThread.write(newThreadId);
                        /**
                         * Replaced, so Back skips the draft, whose route only redirects back to this thread
                         * once the draft is cleared.
                         */
                        route.navigate(
                            [
                                newThreadId,
                            ],
                            {
                                replace: true,
                            },
                        );
                        try {
                            await event.detail.creation;
                        } catch {
                            /** Back to the composer, which has the failed message, unless the user moved on. */
                            if (buildMemory.selectedThread.read() === newThreadId) {
                                state.draftRepoPath.setValue(folder);
                                route.navigate(
                                    [
                                        newThreadSubPath,
                                    ],
                                    {
                                        replace: true,
                                    },
                                );
                            }
                        }
                    })}
                ></${VirPaneGroup}>
            `,
        );
    },
    findTitle({state, subPaths}) {
        const [threadId] = subPaths;
        return threadId
            ? findSidebarThread(state, threadId satisfies string as SidebarThreadId)?.title
            : undefined;
    },
    findShownPaneAttentions(scope) {
        return scope?.startsWith(toThreadScope('')) ? paneAttentionPriority : noPaneAttentions;
    },
    findCount({state}) {
        const chats = state.chats.value;
        if (!chats.length) {
            return undefined;
        }
        const approvalCount = getOrSetFromMap(approvalCountsByChatList, chats, () => {
            const needingApproval = new Set<string>();
            chats.forEach((chat) => {
                if (
                    chat.sidebarThreadId &&
                    readShownThreadStatus(chat) === ThreadStatus.NeedsApproval
                ) {
                    needingApproval.add(chat.sidebarThreadId);
                }
            });
            return needingApproval.size;
        });
        return approvalCount || undefined;
    },
    findRestoredSubPaths({state}) {
        if (state.draftRepoPath.value) {
            return [
                newThreadSubPath,
            ];
        }
        const rememberedId = buildMemory.selectedThread.read() satisfies string | undefined as
            | SidebarThreadId
            | undefined;
        return rememberedId && findSidebarThread(state, rememberedId)
            ? [
                  rememberedId,
              ]
            : undefined;
    },
    findRedirect: findBuildRedirect,
    startWithApp({state, services}) {
        const stopThreadSync = startThreadSync(state);
        function findThreadChatTab(chatId: ChatThreadId) {
            const chat = findListedThread(state.chats.value, chatId);
            const sidebarThread = findListedThread(
                state.threads.value,
                chat?.sidebarThreadId || undefined,
            );
            return findChatTab({
                tabLayouts: services.uiLayout.value.layout?.tabLayouts || {},
                threadId: chatId,
                preferredLayoutKey: sidebarThread && toSidebarThreadLayoutKey(sidebarThread),
            });
        }
        const removeViewerListener = buildClient.listen('showViewerFile', ({threadId, path}) => {
            const chat = findThreadChatTab(threadId);
            if (chat) {
                services.uiLayout.updateTabLayout({
                    folder: chat.layoutKey,
                    update(current) {
                        return (
                            current &&
                            showViewerTab(current, {
                                path,
                                anchorTabId: chat.tabId,
                            })
                        );
                    },
                });
            }
        });
        /**
         * A sidebar thread with no saved layout yet gets its chats from `defaultTabs` once it's
         * shown instead.
         */
        const removeChatTabListener = buildClient.listen(
            'showChatTab',
            ({threadId, sidebarThreadId}) => {
                const sidebarThread = findSidebarThread(state, sidebarThreadId);
                const tabLayouts = services.uiLayout.value.layout?.tabLayouts || {};
                const scope = toThreadScope(sidebarThreadId);
                const preferredKey = sidebarThread && toSidebarThreadLayoutKey(sidebarThread);
                const layoutKey =
                    (preferredKey && tabLayouts[preferredKey] ? preferredKey : undefined) ||
                    getObjectTypedKeys(tabLayouts).find(
                        (key) => parsePaneGroupKey(key).scope === scope,
                    );
                if (layoutKey) {
                    services.uiLayout.updateTabLayout({
                        folder: layoutKey,
                        update(current) {
                            /** Every open window gets this event, and only the first adds the tab. */
                            if (
                                !current ||
                                getObjectTypedValues(current.tabs).some((tab) => {
                                    return tab.state?.threadId === threadId;
                                })
                            ) {
                                return current;
                            }
                            const [firstGroupId] = listGroupIds(current);
                            const group = firstGroupId ? current.groups[firstGroupId] : undefined;
                            return addTab(current, {
                                tab: {
                                    id: createTabId(aiChatPane.id),
                                    ...createChatTab(threadId),
                                },
                                groupId: firstGroupId,
                                index: group ? group.tabIds.length : undefined,
                            });
                        },
                    });
                }
            },
        );
        const removeArchivedChatTabListener = buildClient.listen('threadArchived', ({threadId}) => {
            const tabLayouts = services.uiLayout.value.layout?.tabLayouts || {};
            getObjectTypedEntries(tabLayouts).forEach(
                ([
                    layoutKey,
                    layout,
                ]) => {
                    /**
                     * Archiving a whole sidebar thread sends `sidebarThreadArchived` before each chat's
                     * `threadArchived`. Its tabs stay, so restoring it shows them again.
                     */
                    const scopeThreadId = parseThreadScope(parsePaneGroupKey(layoutKey).scope);
                    if (
                        !scopeThreadId ||
                        !findSidebarThread(state, scopeThreadId satisfies string as SidebarThreadId)
                    ) {
                        return;
                    }
                    const archivedTabIds = getObjectTypedEntries(layout.tabs)
                        .filter(
                            ([
                                ,
                                tab,
                            ]) => {
                                return (
                                    tab.kind === aiChatPane.id && tab.state?.threadId === threadId
                                );
                            },
                        )
                        .map(([tabId]) => tabId);
                    if (archivedTabIds.length) {
                        services.uiLayout.updateTabLayout({
                            folder: layoutKey,
                            update(current) {
                                return (
                                    current &&
                                    archivedTabIds.reduce(
                                        (nextLayout, tabId) => closeTab(nextLayout, tabId),
                                        current,
                                    )
                                );
                            },
                        });
                    }
                },
            );
        });
        return () => {
            stopThreadSync();
            void removeViewerListener();
            void removeChatTabListener();
            void removeArchivedChatTabListener();
        };
    },
});
