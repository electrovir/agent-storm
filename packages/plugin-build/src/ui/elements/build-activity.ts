import {
    diffPaneId,
    PaneKind,
    parsePaneGroupKey,
    reviewPaneId,
    sessionScopeMoveEndpoint,
    SplitEdge,
    toPaneGroupKey,
    type PaneTab,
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
    splitTab,
    TabLayoutsModalMode,
    ThreadLayoutMode,
    updateTabState,
    VirPaneGroup,
    VirTabLayoutsModal,
    type TabLayout,
    type UiLayoutObservable,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    getObjectTypedEntries,
    getObjectTypedKeys,
    getObjectTypedValues,
    getOrSetFromMap,
} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, html, keyed, listen, nothing} from 'element-vir';
import {viraThemeByKeys, type ViraMenuItemEntry} from 'vira';
import {ThreadStatus, toThreadScope, type Thread} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {buildMemory} from '../../util/build-memory.js';
import {
    buildActivityId,
    createBuildState,
    findBuildRedirect,
    findStateThread,
    newThreadScope,
    newThreadSubPath,
    startThreadSync,
    type BuildState,
} from '../../util/build-state.js';
import {
    createThreadLayoutFromTemplate,
    findThreadLayoutName,
    restartFollowingDrafts,
} from '../../util/default-thread-layout.js';
import {isReviewTabsWanted, readShownThreadStatus} from '../../util/thread-activity.js';
import {findChatTab, showViewerTab} from '../../util/viewer-placement.js';
import {aiChatPane} from './ai-chat-pane.js';
import {VirAiChat} from './vir-ai-chat.element.js';
import {VirBuildSidebar} from './vir-build-sidebar.element.js';

/**
 * Each pane group's layout menu, rebuilt only when the saved layouts or the one it's set to change,
 * so its tab host doesn't re-render with every Build render.
 */
const layoutMenusByLayoutKey = new Map<
    string,
    Readonly<{
        cacheKey: string;
        groups: ReadonlyArray<ReadonlyArray<ViraMenuItemEntry>>;
    }>
>();
const approvalCountsByThreadList = new WeakMap<
    NonNullable<BuildState['threads']['value']>,
    number
>();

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
        : splitTab(
              addTab(withDiff, {
                  tab: {
                      id: reviewTabId,
                      kind: reviewPaneId,
                  },
                  groupId: leftGroupId,
              }),
              {
                  tabId: reviewTabId,
                  groupId: leftGroupId,
                  edge: SplitEdge.Right,
              },
          );
    const diffTabId = findShownTabIdOfKind(withReview, diffPaneId);
    return diffTabId ? selectTab(withReview, diffTabId) : withReview;
}

/** Each Build state's last routed tab that was shown. See where `buildActivity` renders it. */
const shownRoutedTabs = new WeakMap<Readonly<BuildState>, string>();

/**
 * A thread's tabs once its PR starts waiting on the viewer: the review layout its folder uses, else
 * the Diff and Review tabs added to the tabs it has.
 */
function enterReviewMode({
    layout,
    uiLayout,
    repoPath,
    threadId,
}: Readonly<{
    layout: Readonly<TabLayout>;
    uiLayout: UiLayoutObservable;
    repoPath: string;
    threadId: string;
}>) {
    const layoutName = findThreadLayoutName({
        repoPath,
        mode: ThreadLayoutMode.Review,
        readChoice(key) {
            return uiLayout.getTabLayoutChoice(key);
        },
    });
    const template = layoutName && uiLayout.getNamedTabLayout(layoutName);
    return layoutName && template
        ? createThreadLayoutFromTemplate({
              template,
              threadId,
              layoutName,
              keptLayout: layout,
          })
        : showReviewTabs(layout);
}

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
        const threadId = firstSubPath === newThreadSubPath ? undefined : firstSubPath;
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
        function findThreadFolder(thread: Readonly<Thread>) {
            return (!isFolderGone(thread.cwd) && thread.cwd) || thread.repoPath;
        }
        /**
         * A thread usually has its layout well before its PR waits on the viewer, so its first
         * layout alone would miss it. Done once per PR so closing the tabs keeps them closed. The
         * shown thread waits until the user leaves it, so its tabs don't move while they're reading
         * them.
         */
        if (context.uiLayout.value.layout) {
            const openedReviewTabs = buildMemory.reviewTabsPrUrl.read();
            state.threads.value?.forEach((sidebarThread) => {
                if (sidebarThread.id === threadId) {
                    return;
                }
                const threadFolder = findThreadFolder(sidebarThread);
                const threadPr = folderInfo.get(threadFolder);
                if (
                    !threadPr?.prUrl ||
                    !isReviewTabsWanted({
                        thread: sidebarThread,
                        folder: threadPr,
                    }) ||
                    openedReviewTabs[sidebarThread.id] === threadPr.prUrl
                ) {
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
                        return (
                            current &&
                            enterReviewMode({
                                layout: current,
                                uiLayout: context.uiLayout,
                                repoPath: sidebarThread.repoPath,
                                threadId: sidebarThread.id,
                            })
                        );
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

        const thread = threadId ? findStateThread(state, threadId) : undefined;

        if (threadId && !thread) {
            return nothing;
        }

        const folder = thread ? findThreadFolder(thread) : draftRepoPath || '';
        if (thread && isFolderGone(folder)) {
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
                    ${keyed(
                        thread.id,
                        html`
                            <${VirAiChat.assign({
                                context,
                                threadId: thread.id,
                                repoPath: folder,
                                isShown: true,
                            })}></${VirAiChat}>
                        `,
                    )}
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
            thread,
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
        if (previousFolderLayoutKey) {
            context.uiLayout.updateTabLayout({
                folder: layoutKey,
                update() {
                    const previousLayout = context.uiLayout.getTabLayout(previousFolderLayoutKey);
                    return previousLayout && isReviewWanted
                        ? enterReviewMode({
                              layout: previousLayout,
                              uiLayout: context.uiLayout,
                              repoPath: thread?.repoPath || folder,
                              threadId: threadId || '',
                          })
                        : previousLayout;
                },
            });
        }
        /**
         * An extra AI Chat tab in a thread's tabs is a side chat, so its thread stays out of the
         * sidebar and never retitles itself. A tab holding another sidebar thread closes, since
         * that thread would otherwise show under both entries. A tab holding a thread another
         * plugin started, such as a review or watch mode thread, stays.
         */
        const strayChatTabs = threadId
            ? getObjectTypedEntries(
                  context.uiLayout.value.layout?.tabLayouts[layoutKey]?.tabs || {},
              ).filter(
                  ([
                      ,
                      tab,
                  ]) => {
                      return (
                          tab.kind === aiChatPane.id &&
                          tab.state?.threadId !== threadId &&
                          !tab.state?.parentThreadId &&
                          (!check.isString(tab.state?.threadId) ||
                              !tab.state.threadId ||
                              !!findStateThread(state, tab.state.threadId))
                      );
                  },
              )
            : [];
        if (strayChatTabs.length) {
            context.uiLayout.updateTabLayout({
                folder: layoutKey,
                update(current) {
                    return (
                        current &&
                        strayChatTabs.reduce(
                            (
                                layout,
                                [
                                    tabId,
                                    tab,
                                ],
                            ) => {
                                return tab.state?.threadId
                                    ? closeTab(layout, tabId)
                                    : updateTabState(layout, {
                                          tabId,
                                          state: {
                                              parentThreadId: threadId,
                                          },
                                      });
                            },
                            current,
                        )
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
         * A shown thread without a layout gets its review tabs from `createThreadLayout` or with
         * the tabs it brings from its previous folder, so leaving it mustn't rearrange them again.
         */
        if (thread && folderPr?.prUrl && isReviewWanted && isLayoutMissing) {
            buildMemory.reviewTabsPrUrl.writeFolder({
                folder: thread.id,
                value: folderPr.prUrl,
            });
        }
        /** A PR waiting on the viewer opens on its diff, with the Review tab beside it. */
        function listBuiltInTabs({
            layoutThreadId,
            isReview,
        }: Readonly<{
            layoutThreadId: string;
            isReview: boolean;
        }>): PaneTab[][] {
            const chatTab = {
                id: createTabId(aiChatPane.id),
                kind: aiChatPane.id,
                state: {
                    threadId: layoutThreadId,
                },
            };
            return isReview
                ? [
                      [
                          {
                              id: createTabId(diffPaneId),
                              kind: diffPaneId,
                          },
                          chatTab,
                      ],
                      [
                          {
                              id: createTabId(reviewPaneId),
                              kind: reviewPaneId,
                          },
                      ],
                  ]
                : [
                      [
                          chatTab,
                      ],
                  ];
        }

        /** The sidebar group the shown thread or draft is in. */
        const groupPath = thread?.repoPath || folder;
        const uiLayout = context.uiLayout;
        /**
         * A new thread starts from the named layout its folder uses in its mode, else the one every
         * folder uses, else the built-in tabs for that mode.
         */
        function createThreadLayout(
            params: Readonly<{
                layoutThreadId: string;
                isReview: boolean;
                repoPath: string;
            }>,
        ) {
            const layoutName = findThreadLayoutName({
                repoPath: params.repoPath,
                mode: params.isReview ? ThreadLayoutMode.Review : ThreadLayoutMode.Build,
                readChoice(key) {
                    return uiLayout.getTabLayoutChoice(key);
                },
            });
            const template = layoutName && uiLayout.getNamedTabLayout(layoutName);
            return layoutName && template
                ? createThreadLayoutFromTemplate({
                      template,
                      threadId: params.layoutThreadId,
                      layoutName,
                  })
                : createTabLayout(listBuiltInTabs(params));
        }
        function isReviewDraft(draftFolder: string) {
            return isReviewTabsWanted({
                thread: undefined,
                folder: folderInfo.get(draftFolder),
            });
        }
        restartFollowingDrafts({
            uiLayout,
            findDraftMode(draftFolder) {
                return isReviewDraft(draftFolder)
                    ? ThreadLayoutMode.Review
                    : ThreadLayoutMode.Build;
            },
            createDraftLayout(draftFolder) {
                return createThreadLayout({
                    layoutThreadId: '',
                    isReview: isReviewDraft(draftFolder),
                    repoPath: draftFolder,
                });
            },
        });
        /** Sets this thread's tabs to exactly the named layout's, closing every other tab. */
        function applyNamedLayout(layoutName: string) {
            const template = uiLayout.getNamedTabLayout(layoutName);
            if (!template) {
                return;
            }
            uiLayout.updateTabLayout({
                folder: layoutKey,
                update(current) {
                    return createThreadLayoutFromTemplate({
                        template,
                        threadId: threadId || '',
                        layoutName,
                        keptLayout: current,
                    });
                },
            });
        }
        /** Saves this thread's tabs as `layoutName`, which this thread is then set to. */
        function saveNamedLayout(layoutName: string) {
            const current = uiLayout.getTabLayout(layoutKey);
            if (!current) {
                return;
            }
            uiLayout.setNamedTabLayout({
                name: layoutName,
                layout: current,
            });
            uiLayout.updateTabLayout({
                folder: layoutKey,
                update(latest) {
                    return (
                        latest && {
                            ...latest,
                            layoutName,
                        }
                    );
                },
            });
        }
        const layoutNames = uiLayout.listNamedTabLayoutNames();
        const shownLayoutName = uiLayout.getTabLayout(layoutKey)?.layoutName;
        const layoutMenuCacheKey = [
            shownLayoutName || '',
            ...layoutNames,
        ].join('\0');
        const cachedLayoutMenu = layoutMenusByLayoutKey.get(layoutKey);
        /** Split by a divider: picking a layout, then saving and editing layouts. */
        const layoutMenuGroups: ReadonlyArray<ReadonlyArray<ViraMenuItemEntry>> =
            cachedLayoutMenu?.cacheKey === layoutMenuCacheKey
                ? cachedLayoutMenu.groups
                : [
                      layoutNames.map((layoutName): ViraMenuItemEntry => {
                          return {
                              content: layoutName,
                              selected: layoutName === shownLayoutName,
                              onClick() {
                                  applyNamedLayout(layoutName);
                              },
                          };
                      }),
                      [
                          {
                              content: 'Save layout…',
                              onClick() {
                                  state.layoutsModalMode.setValue(TabLayoutsModalMode.Save);
                              },
                          },
                          ...(layoutNames.length
                              ? [
                                    {
                                        content: 'Edit layouts…',
                                        onClick() {
                                            state.layoutsModalMode.setValue(
                                                TabLayoutsModalMode.Edit,
                                            );
                                        },
                                    },
                                ]
                              : []),
                      ],
                  ];
        layoutMenusByLayoutKey.set(layoutKey, {
            cacheKey: layoutMenuCacheKey,
            groups: layoutMenuGroups,
        });

        return keyed(
            `${scope}:${folder}`,
            html`
                <${VirPaneGroup.assign({
                    folder,
                    active: true,
                    context,
                    scope,
                    createDefaultLayout() {
                        return createThreadLayout({
                            layoutThreadId: threadId || '',
                            isReview: isReviewWanted,
                            repoPath: groupPath,
                        });
                    },
                    layoutMenuGroups,
                })}
                    ${listen(VirAiChat.events.threadCreated, async (event) => {
                        const newThreadId = event.detail.thread.id;
                        if (threadId) {
                            return;
                        }
                        const draftLayout = context.uiLayout.getTabLayout(layoutKey);
                        /**
                         * A pane group only lists the terminals in its own scope, so the thread's
                         * copy of the draft's terminal tabs would close unless their sessions move
                         * to the thread before it opens.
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
                         * The thread keeps the draft's tabs and splits. Its AI Chat tab already
                         * points at the new thread, so this copy happens before that's cleared.
                         */
                        context.uiLayout.updateTabLayout({
                            folder: toPaneGroupKey({
                                folder: event.detail.thread.cwd || event.detail.thread.repoPath,
                                scope: toThreadScope(newThreadId),
                            }),
                            update(current) {
                                return current ? undefined : draftLayout;
                            },
                        });
                        /**
                         * The draft starts over, so the next new thread neither opens on this one
                         * (its AI Chat tab already stores the new thread) nor inherits its tabs.
                         */
                        context.uiLayout.updateTabLayout({
                            folder: layoutKey,
                            update() {
                                return createThreadLayout({
                                    layoutThreadId: '',
                                    isReview: isReviewWanted,
                                    repoPath: groupPath,
                                });
                            },
                        });
                        state.draftRepoPath.setValue(undefined);
                        buildMemory.selectedThread.write(newThreadId);
                        /**
                         * Replaced, so Back skips the draft, whose route only redirects back to
                         * this thread once the draft is cleared.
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
                            /**
                             * Back to the composer, which has the failed message, unless the user
                             * moved on.
                             */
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
                <${VirTabLayoutsModal.assign({
                    mode: state.layoutsModalMode.value,
                    names: layoutNames,
                })}
                    ${listen(VirTabLayoutsModal.events.close, () => {
                        state.layoutsModalMode.setValue(undefined);
                    })}
                    ${listen(VirTabLayoutsModal.events.save, (event) => {
                        saveNamedLayout(event.detail);
                    })}
                    ${listen(VirTabLayoutsModal.events.rename, (event) => {
                        uiLayout.renameNamedTabLayout(event.detail);
                    })}
                    ${listen(VirTabLayoutsModal.events.delete, (event) => {
                        uiLayout.setNamedTabLayout({
                            name: event.detail,
                            layout: undefined,
                        });
                    })}
                ></${VirTabLayoutsModal}>
            `,
        );
    },
    findTitle({state, subPaths}) {
        const [threadId] = subPaths;
        return threadId ? findStateThread(state, threadId)?.title : undefined;
    },
    findShownPaneAttentions(scope) {
        return scope?.startsWith(toThreadScope('')) ? paneAttentionPriority : noPaneAttentions;
    },
    findCount({state}) {
        const threads = state.threads.value;
        if (!threads?.length) {
            return undefined;
        }
        const approvalCount = getOrSetFromMap(approvalCountsByThreadList, threads, () => {
            return threads.reduce((count, thread) => {
                return (
                    count + (readShownThreadStatus(thread) === ThreadStatus.NeedsApproval ? 1 : 0)
                );
            }, 0);
        });
        return approvalCount || undefined;
    },
    findRestoredSubPaths({state}) {
        if (state.draftRepoPath.value) {
            return [
                newThreadSubPath,
            ];
        }
        const rememberedId = buildMemory.selectedThread.read();
        return rememberedId && findStateThread(state, rememberedId)
            ? [
                  rememberedId,
              ]
            : undefined;
    },
    findRedirect: findBuildRedirect,
    startWithApp({state, services}) {
        const stopThreadSync = startThreadSync(state);
        const removeViewerListener = buildClient.listen('showViewerFile', ({threadId, path}) => {
            const thread = state.threads.value?.find((each) => each.id === threadId);
            const chat = findChatTab({
                tabLayouts: services.uiLayout.value.layout?.tabLayouts || {},
                threadId,
                preferredLayoutKey:
                    thread &&
                    toPaneGroupKey({
                        folder: thread.cwd || thread.repoPath,
                        scope: toThreadScope(thread.id),
                    }),
            });
            if (chat) {
                services.uiLayout.updateTabLayout({
                    folder: chat.layoutKey,
                    update(current) {
                        return (
                            current &&
                            showViewerTab(current, {
                                path,
                                chatTabId: chat.tabId,
                            })
                        );
                    },
                });
            }
        });
        return () => {
            stopThreadSync();
            void removeViewerListener();
        };
    },
});
