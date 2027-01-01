// cspell:words unarchived
import {
    buildPluginId,
    hideRepoEndpoint,
    removeRepoEndpoint,
    revealRepoEndpoint,
    settingsEndpoint,
    SidebarGrouping,
    SidebarSorting,
    touchRepoEndpoint,
    unhideRepoEndpoint,
    type FolderInfo,
    type SavedRepo,
} from '@agent-storm/common';
import {
    countElementsBefore,
    defineAppElement,
    fetchApi,
    isAdminLoggedIn,
    isPointerDragPress,
    matchesShortcut,
    ScreenSize,
    SettingsSection,
    sidebarContextMenuOffset,
    sidebarFolderMenuStyles,
    spinAnimationCss,
    spinKeyframesCss,
    trackPointerDrag,
    VirSidebarOptionsMenu,
    VirSidebarSearch,
    type ActivityRoute,
    type AppContext,
} from '@agent-storm/core/frontend';
import {reviewClient} from '@agent-storm/plugin-review';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    getOrSetFromMap,
    randomString,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {extractEventTarget, queryThroughShadow, waitForAnimationFrame} from '@augment-vir/web';
import {HttpMethod, type EndpointRequestType} from '@rest-vir/api';
import {classMap, css, guard, html, listen, nothing, onDomRendered, repeat} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronDownIcon,
    LucideLoaderIcon,
    LucideSquarePenIcon,
    PopoverAnchor,
    PopoverTrigger,
    renderMenuItemEntries,
    tooltip,
    ViraCollapsibleWrapper,
    ViraIcon,
    ViraMenuTrigger,
    viraThemeByKeys,
    type ViraMenuItemEntry,
} from 'vira';
import {
    ThreadStatus,
    type SidebarThread,
    type SidebarThreadId,
    type Thread,
} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {setRepoCollapsed} from '../../util/build-local-db.client.js';
import {buildMemory} from '../../util/build-memory.js';
import {
    confirmThreadArchive,
    findSidebarThread,
    findThreadRepos,
    loadThreads,
    newThreadSubPath,
    removeSidebarThread,
    storeChat,
    storeSidebarThread,
    type BuildState,
} from '../../util/build-state.js';
import {groupSidebarFolders, moveFolderToGroup} from '../../util/sidebar-folder-groups.js';
import {
    arrangeRepoGroups,
    getSavedReposByPath,
    moveInManualOrder,
} from '../../util/sidebar-groups.js';
import {isThreadWorking, statusPriority} from '../../util/thread-activity.js';
import {groupThreadsByRepo, type ThreadRepoGroup} from '../../util/thread-timeline.js';
import {paneThreadSidebarStatus, sidebarStatusDisplays} from './thread-display.js';
import {VirBuildAddFolderModal} from './vir-build-add-folder-modal.element.js';
import {VirBuildArchivedThreadsModal} from './vir-build-archived-threads-modal.element.js';
import {
    quickSearchShortcutAction,
    VirBuildQuickSearchModal,
} from './vir-build-quick-search-modal.element.js';
import {VirBuildSidebarFolderGroup} from './vir-build-sidebar-folder-group.element.js';
import {VirBuildSidebarHeader} from './vir-build-sidebar-header.element.js';
import {VirBuildThreadRow, type SidebarThreadActivity} from './vir-build-thread-row.element.js';
import {VirFolderSettingsModal} from './vir-folder-settings-modal.element.js';

const repoChevronIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideChevronDownIcon, 10),
});
const expandedRepoWrapper = ViraCollapsibleWrapper.assign({
    expanded: true,
});
const collapsedRepoWrapper = ViraCollapsibleWrapper.assign({
    expanded: false,
});
const folderMenuTrigger = ViraMenuTrigger.assign({
    trigger: PopoverTrigger.ContextMenu,
    popoverAnchor: PopoverAnchor.Mouse,
    popoverOffset: sidebarContextMenuOffset,
});

function renderRepoChevron(isCollapsed: boolean) {
    return html`
        <span class=${isCollapsed ? 'chevron collapsed' : 'chevron'}>
            <${repoChevronIcon}></${ViraIcon}>
        </span>
    `;
}

const expandedRepoChevron = renderRepoChevron(false);
const collapsedRepoChevron = renderRepoChevron(true);
const dropLineThicknessPx = 2;
const loadingIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideLoaderIcon, 14),
});

const newThreadIcon = ViraIcon.assign({
    icon: createSizedIcon(LucideSquarePenIcon, 12),
});
const emptySavedRepos: ReadonlyArray<Readonly<SavedRepo>> = [];
const collapsedRepoPathsByList = new WeakMap<
    BuildState['collapsedRepoPaths']['value'],
    ReadonlySet<string>
>();
const emptyThreads: NonNullable<BuildState['threads']['value']> = [];
const emptySidebarThreadActivity: SidebarThreadActivity = {
    status: ThreadStatus.Idle,
    isAskingQuestion: false,
    backgroundTaskCount: 0,
    hasUnreadReply: false,
    hasActiveChat: false,
};
const chatActivityByState = new WeakMap<
    Readonly<BuildState['chats']>,
    Readonly<{
        chats: BuildState['chats']['value'];
        activity: ReturnType<typeof collectChatActivity>;
    }>
>();
const folderDotsByActivity = new WeakMap<
    ReturnType<typeof collectChatActivity>['activityBySidebarId'],
    WeakMap<
        ReadonlyArray<Readonly<SidebarThread>>,
        (typeof sidebarStatusDisplays)[ThreadStatus]['folderDot']
    >
>();
/** Skips recollecting the folders with working or asking panes while the pane list is unchanged. */
const paneActivityByList = new WeakMap<
    BuildState['paneThreads']['value'],
    ReturnType<typeof collectPaneActivity>
>();
const groupsByRepos = new WeakMap<
    ReturnType<typeof findThreadRepos>,
    WeakMap<NonNullable<BuildState['threads']['value']>, ReturnType<typeof groupThreadsByRepo>>
>();
const threadIndexesByGroups = new WeakMap<
    ReadonlyArray<Readonly<ThreadRepoGroup>>,
    ReadonlyMap<SidebarThread['repoPath'], ReadonlyArray<Readonly<SidebarThread>>>
>();

const folderGroupsByList = new WeakMap<
    ReturnType<typeof arrangeRepoGroups>,
    Readonly<
        Omit<Parameters<typeof groupSidebarFolders>[0], 'folders'> & {
            folderGroups: ReturnType<typeof groupSidebarFolders>;
        }
    >
>();
/**
 * The groups each open-menu paths array was last checked against, so the check is skipped until
 * either changes.
 */
const visibleGroupsByOpenFolderMenuPaths = new WeakMap<
    ReadonlyArray<string>,
    ReturnType<typeof arrangeRepoGroups>
>();

/**
 * Whether the pointer is over `element`, leaving out `edgeFraction` of its height at its top and
 * bottom.
 */
function isPointerOver({
    element,
    clientX,
    clientY,
    edgeFraction,
}: Readonly<{
    element: Element;
    clientX: number;
    clientY: number;
    edgeFraction: number;
}>) {
    const rect = element.getBoundingClientRect();
    const edge = rect.height * edgeFraction;
    return (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top + edge &&
        clientY <= rect.bottom - edge
    );
}

function threadFromRowEvent(event: Event) {
    return extractEventTarget(event, VirBuildThreadRow, {
        useOriginalTarget: true,
    }).instanceInputs.thread;
}

function collectChatActivity({
    chats,
    previousActivity,
    previousMessageAt,
}: Readonly<{
    chats: BuildState['chats']['value'];
    previousActivity: ReadonlyMap<SidebarThread['id'], SidebarThreadActivity> | undefined;
    previousMessageAt: ReadonlyMap<SidebarThread['id'], number> | undefined;
}>) {
    const activityBySidebarId = new Map<SidebarThread['id'], SidebarThreadActivity>();
    const latestChatBySidebarId = new Map<SidebarThread['id'], Readonly<Thread>>();
    const messageAtBySidebarId = new Map<SidebarThread['id'], number>();
    chats.forEach((chat) => {
        const sidebarThreadId = chat.sidebarThreadId;
        if (sidebarThreadId == undefined) {
            return;
        }
        const existing = activityBySidebarId.get(sidebarThreadId);
        const previous = previousActivity?.get(sidebarThreadId);
        const status =
            existing && statusPriority[existing.status] > statusPriority[chat.status]
                ? existing.status
                : chat.status;
        const isAskingQuestion = !!existing?.isAskingQuestion || chat.isAskingQuestion;
        const backgroundTaskCount = (existing?.backgroundTaskCount ?? 0) + chat.backgroundTaskCount;
        const hasUnreadReply = !!existing?.hasUnreadReply || chat.hasUnreadReply;
        activityBySidebarId.set(
            sidebarThreadId,
            previous?.status === status &&
                previous.isAskingQuestion === isAskingQuestion &&
                previous.backgroundTaskCount === backgroundTaskCount &&
                previous.hasUnreadReply === hasUnreadReply
                ? previous
                : {
                      status,
                      isAskingQuestion,
                      backgroundTaskCount,
                      hasUnreadReply,
                      hasActiveChat: true,
                  },
        );
        const previousLatest = latestChatBySidebarId.get(sidebarThreadId);
        if (!previousLatest || chat.updatedAt > previousLatest.updatedAt) {
            latestChatBySidebarId.set(sidebarThreadId, chat);
        }
        messageAtBySidebarId.set(
            sidebarThreadId,
            Math.max(messageAtBySidebarId.get(sidebarThreadId) ?? 0, chat.lastUserMessageAt),
        );
    });

    function readMessageTimes() {
        if (previousMessageAt?.size !== messageAtBySidebarId.size) {
            return messageAtBySidebarId;
        }
        for (const [
            sidebarThreadId,
            messageAt,
        ] of messageAtBySidebarId) {
            if (!Object.is(previousMessageAt.get(sidebarThreadId), messageAt)) {
                return messageAtBySidebarId;
            }
        }
        return previousMessageAt;
    }

    return {
        activityBySidebarId,
        latestChatBySidebarId,
        messageAtBySidebarId: readMessageTimes(),
    };
}

function readChatActivity(chatState: Readonly<BuildState['chats']>) {
    const chats = chatState.value;
    const previous = chatActivityByState.get(chatState);
    if (previous?.chats === chats) {
        return previous.activity;
    }
    const activity = collectChatActivity({
        chats,
        previousActivity: previous?.activity.activityBySidebarId,
        previousMessageAt: previous?.activity.messageAtBySidebarId,
    });
    chatActivityByState.set(chatState, {
        chats,
        activity,
    });
    return activity;
}

function collectPaneActivity(paneThreads: BuildState['paneThreads']['value']) {
    const workingFolders = new Set<Thread['cwd']>();
    const askingFolders = new Set<Thread['cwd']>();
    paneThreads.forEach((paneThread) => {
        if (isThreadWorking(paneThread)) {
            workingFolders.add(paneThread.cwd);
        }
        if (paneThread.isAskingQuestion) {
            askingFolders.add(paneThread.cwd);
        }
    });
    return {
        workingFolders,
        askingFolders,
    };
}

function readSidebarThreadsByRepo(groups: ReadonlyArray<Readonly<ThreadRepoGroup>>) {
    return getOrSetFromMap(threadIndexesByGroups, groups, () => {
        const threadsByRepo = new Map<
            SidebarThread['repoPath'],
            ReadonlyArray<Readonly<SidebarThread>>
        >();
        groups.forEach(({repo, threads}) => {
            threadsByRepo.set(repo.path, threads);
        });
        return threadsByRepo;
    });
}

const priorityNamesByThread = new WeakMap<
    Readonly<SidebarThread>,
    Readonly<{
        folderName: FolderInfo['name'] | undefined;
        branch: FolderInfo['branch'] | undefined;
        prTitle: FolderInfo['prTitle'];
        names: ReadonlyArray<string>;
    }>
>();

function findPriorityTooltip({
    thread,
    folderInfo,
    context,
}: Readonly<{
    thread: Readonly<SidebarThread>;
    folderInfo: Readonly<FolderInfo> | undefined;
    context: AppContext;
}>) {
    const ownPriorityTooltip = thread.isPriority ? 'Priority' : undefined;
    if (!context.priorityReasonSources.length) {
        return ownPriorityTooltip;
    }
    const cached = priorityNamesByThread.get(thread);
    const names =
        cached &&
        cached.folderName === folderInfo?.name &&
        cached.branch === folderInfo?.branch &&
        cached.prTitle === folderInfo?.prTitle
            ? cached.names
            : [
                  thread.title,
                  folderInfo?.name,
                  folderInfo?.branch,
                  folderInfo?.prTitle,
              ].filter(check.isTruthy);
    if (names !== cached?.names) {
        priorityNamesByThread.set(thread, {
            folderName: folderInfo?.name,
            branch: folderInfo?.branch,
            prTitle: folderInfo?.prTitle,
            names,
        });
    }
    const reasonInputs = {
        names,
        context,
    };
    /**
     * The usual single source skips the intermediate array `flatMap` allocates for every thread
     * row.
     */
    const reasons = check.isLengthExactly(context.priorityReasonSources, 1)
        ? context.priorityReasonSources[0].findReasons(reasonInputs)
        : context.priorityReasonSources.flatMap((source) => source.findReasons(reasonInputs));
    return reasons.length
        ? `${thread.isPriority ? 'Marked as priority. ' : ''}${reasons.join(' ')}`
        : ownPriorityTooltip;
}

/** The Build tab's sidebar: every thread, grouped under its repo, with a new-thread button each. */
export const VirBuildSidebar = defineAppElement<{
    context: AppContext;
    route: ActivityRoute;
    buildState: Readonly<BuildState>;
}>()({
    tagName: 'vir-build-sidebar',
    state() {
        return {
            actionError: undefined as string | undefined,
            search: {
                query: '',
            },
            isAddFolderModalOpen: false,
            openFolderMenuRepoPaths: [] satisfies ReadonlyArray<string> as ReadonlyArray<string>,
            archivingThreadIds: [] satisfies ReadonlyArray<string> as ReadonlyArray<string>,
            /** Undefined while the archived threads modal is closed. */
            archivedThreadsModal: undefined as
                | {
                      repoPath: string | undefined;
                  }
                | undefined,
            /** The folder whose settings files the approval modal shows. Undefined while closed. */
            settingsModalFolder: undefined as string | undefined,
            /** The manual folder group a drag just made, whose name opens for editing. */
            newFolderGroupId: undefined as string | undefined,
            isQuickSearchOpen: false,
            removeQuickSearchListener: undefined as (() => void) | undefined,
        };
    },
    init({host, updateState}) {
        /**
         * Capture phase, so the shortcut still opens the search while the composer or a terminal
         * has focus and a handler there would otherwise consume the key first. The Build activity
         * stays mounted while another is shown, so a hidden sidebar leaves the key alone.
         */
        function toggleQuickSearch(event: KeyboardEvent) {
            if (
                event.repeat ||
                !host.checkVisibility() ||
                !matchesShortcut({
                    event,
                    shortcuts: host.instanceInputs.context.readShortcuts(quickSearchShortcutAction),
                })
            ) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            updateState({
                isQuickSearchOpen: !host.instanceState.isQuickSearchOpen,
            });
        }
        globalThis.addEventListener('keydown', toggleQuickSearch, true);
        updateState({
            removeQuickSearchListener() {
                globalThis.removeEventListener('keydown', toggleQuickSearch, true);
            },
        });
    },
    cleanup({state}) {
        state.removeQuickSearchListener?.();
    },
    hostClasses: {
        'vir-build-sidebar-mobile'({inputs}) {
            return inputs.context.screenSize === ScreenSize.Mobile;
        },
    },
    styles({hostClasses}) {
        return css`
            ${sidebarFolderMenuStyles}

            :host {
                position: relative;
                display: flex;
                flex-direction: column;
                min-height: 0;
            }

            .drop-line {
                position: absolute;
                right: 0;
                left: 0;
                z-index: 3;
                height: ${dropLineThicknessPx}px;
                background: ${viraThemeByKeys.blue.foreground.body.foreground.value};
                pointer-events: none;
            }

            .sidebar {
                display: flex;
                box-sizing: border-box;
                flex-direction: column;
                flex-grow: 1;
                width: 100%;
                min-width: 0;
                min-height: 0;
                overflow-y: auto;
                padding: 4px 0;
                user-select: none;
                -webkit-user-select: none;
            }

            .message {
                padding: 4px 8px;
                font-size: 12px;
                overflow-wrap: anywhere;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

                &.loading {
                    display: flex;
                    align-items: center;
                    gap: 6px;

                    & .spinner {
                        ${spinAnimationCss}
                    }
                }

                &.error {
                    display: flex;
                    flex-direction: column;
                    align-items: flex-start;
                    gap: 6px;
                    color: ${viraThemeByKeys.red.foreground.body.foreground.value};
                }
            }

            .retry {
                height: 24px;
                padding: 0 8px;
                border: 1px solid ${viraThemeByKeys.grey.foreground.decoration.foreground.value};
                border-radius: 6px;
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                font: inherit;
                font-size: 12px;
                cursor: pointer;
                color: ${viraThemeByKeys.grey.foreground.body.foreground.value};

                &:hover {
                    background-color: ${viraThemeByKeys.grey['behind-fg']['highest-contrast']
                        .background.value};
                }
            }

            ul {
                display: flex;
                flex-direction: column;
                margin: 0;
                padding: 0;
                list-style: none;
            }

            li {
                list-style: none;
            }

            .project {
                position: relative;
            }

            /* A menu trigger is inline by default, which would shrink the header to its content. */
            .project ${ViraMenuTrigger} {
                display: flex;
                width: 100%;
            }

            .project-header {
                display: flex;
                flex-grow: 1;
                box-sizing: border-box;
                width: 100%;
                height: 22px;
                align-items: center;
                gap: 10px;
                padding: 0 5px;
                background: transparent;
                font: inherit;
                text-align: left;
                color: ${viraThemeByKeys.grey.foreground['highest-contrast'].foreground.value};

                &:hover {
                    background-color: ${viraThemeByKeys.grey['behind-fg']['small-body'].background
                        .value};
                }

                &.drafting,
                &[data-drop-target] {
                    background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                        .value};
                }
            }

            .folder-group[data-drop-target] {
                outline: 1px solid ${viraThemeByKeys.blue.foreground.body.foreground.value};
                outline-offset: -1px;
            }

            /* Only the chevron collapses the folder, so it gets a hit area bigger than its icon. */
            .chevron {
                display: inline-flex;
                flex-shrink: 0;
                /* Any larger and it reaches past the header's padding, overflowing the sidebar. */
                margin: -5px;
                padding: 5px;
                transition: transform 120ms;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

                &.collapsed {
                    transform: rotate(-90deg);
                }
            }

            .project-label {
                display: flex;
                flex-grow: 1;
                min-width: 0;
                gap: 4px;
            }

            .project-name {
                min-width: 0;
                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
                font-size: 13px;
                font-weight: 500;

                &.hidden-folder {
                    color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                }
            }

            .folder-dot {
                width: 6px;
                height: 6px;
                flex-shrink: 0;
                border-radius: 50%;
            }

            .screen-reader-only {
                position: absolute;
                width: 1px;
                height: 1px;
                overflow: hidden;
                clip-path: inset(50%);
                white-space: nowrap;
            }

            .thread-count {
                flex-shrink: 0;
                font-size: 13px;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            .new-thread-wrapper {
                position: absolute;
                top: 0;
                right: 22px;
                display: flex;
                height: 22px;
                align-items: center;
                opacity: 0;

                &.empty-project {
                    right: 2px;
                }
            }

            .project:hover .new-thread-wrapper,
            .new-thread-wrapper:focus-within {
                opacity: 1;
            }

            @media (pointer: coarse) {
                .new-thread-wrapper {
                    opacity: 1;
                }
            }

            .new-thread {
                display: inline-flex;
                width: 24px;
                height: 24px;
                align-items: center;
                justify-content: center;
                border: none;
                border-radius: 6px;
                background: transparent;
                cursor: pointer;
                outline: none;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

                &:hover {
                    background-color: ${viraThemeByKeys.grey['behind-fg']['highest-contrast']
                        .background.value};
                    color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
                }

                &:focus-visible {
                    outline: 2px solid ${viraThemeByKeys.blue.foreground.body.foreground.value};
                    outline-offset: -2px;
                }
            }

            /* Sized for fingers, inside the mobile drawer. */
            ${hostClasses['vir-build-sidebar-mobile'].selector} {
                & .message {
                    padding: 8px 16px;
                    font-size: 15px;
                }

                & .project-header {
                    height: 48px;
                    gap: 12px;
                    padding: 0 16px;
                }

                & .project-name,
                & .thread-count {
                    font-size: 17px;
                }

                & .folder-dot {
                    width: 8px;
                    height: 8px;
                }

                & .chevron {
                    margin: -12px;
                    padding: 12px;
                }

                & .new-thread-wrapper {
                    right: 48px;
                    height: 48px;

                    &.empty-project {
                        right: 8px;
                    }
                }

                & .new-thread {
                    width: 40px;
                    height: 40px;
                }
            }

            ${spinKeyframesCss}
        `;
    },
    render({inputs, state, updateState, host}) {
        const isAdmin = isAdminLoggedIn();
        const isMobile = inputs.context.screenSize === ScreenSize.Mobile;
        const search = state.search;
        const threads = inputs.buildState.threads.value;
        const chatActivity = readChatActivity(inputs.buildState.chats);
        const paneThreads = inputs.buildState.paneThreads.value;
        const paneActivity = getOrSetFromMap(paneActivityByList, paneThreads, () => {
            return collectPaneActivity(paneThreads);
        });
        const loadError = inputs.buildState.loadError.value;
        const draftRepoPath = inputs.buildState.draftRepoPath.value;
        const activeThreadId =
            inputs.route.subPaths[0] === newThreadSubPath ? undefined : inputs.route.subPaths[0];
        const markedUnreadThreadId = inputs.buildState.markedUnreadThreadId.value;
        const threadRepos = findThreadRepos(inputs.context);
        const groupsByThreadList = getOrSetFromMap(groupsByRepos, threadRepos, () => new WeakMap());
        const threadList = threads || emptyThreads;
        const allGroups = getOrSetFromMap(groupsByThreadList, threadList, () => {
            return groupThreadsByRepo({
                repos: threadRepos,
                threads: threadList,
            });
        });
        const {folderInfo: folderInfoByPath, snapshot, live} = inputs.context.folderData.value;
        const fileManagerName = live?.listing.fileManagerName || 'file manager';
        const repos = snapshot?.repos || emptySavedRepos;
        const showHidden = inputs.buildState.showHiddenRepos.value;
        function arrangeGroups(searchQuery: string) {
            return arrangeRepoGroups({
                groups: allGroups,
                folderInfo: folderInfoByPath,
                repos,
                sorting: snapshot?.settings.sidebarSorting,
                sortFolders: snapshot?.settings.sortSidebarFolders,
                folderOrder: snapshot?.settings.sidebarFolderOrder,
                threadOrder: snapshot?.settings.sidebarThreadOrder,
                chatMessageAt: chatActivity.messageAtBySidebarId,
                onlyShowRecent: snapshot?.settings.onlyShowRecent,
                showHidden,
                searchQuery,
            });
        }
        const groups = arrangeGroups(search.query);
        if (
            state.openFolderMenuRepoPaths.length &&
            visibleGroupsByOpenFolderMenuPaths.get(state.openFolderMenuRepoPaths) !== groups
        ) {
            const shownOpenFolderMenuRepoPaths = state.openFolderMenuRepoPaths.filter(
                (repoPath) => {
                    return groups.some((group) => group.repo.path === repoPath);
                },
            );
            const menusChanged =
                shownOpenFolderMenuRepoPaths.length !== state.openFolderMenuRepoPaths.length;
            visibleGroupsByOpenFolderMenuPaths.set(
                menusChanged ? shownOpenFolderMenuRepoPaths : state.openFolderMenuRepoPaths,
                groups,
            );
            if (menusChanged) {
                updateState({
                    openFolderMenuRepoPaths: shownOpenFolderMenuRepoPaths,
                });
            }
        }
        const isManualSorting = snapshot?.settings.sidebarSorting === SidebarSorting.Manual;
        const canReorderFolders = isManualSorting && !!snapshot.settings.sortSidebarFolders;
        const grouping = snapshot?.settings.sidebarGrouping;
        const isManualGrouping = grouping === SidebarGrouping.Manual;
        const manualGroups = snapshot?.settings.sidebarFolderGroups;
        const cachedFolderGroups = folderGroupsByList.get(groups);
        const folderGroups =
            cachedFolderGroups &&
            cachedFolderGroups.grouping === grouping &&
            cachedFolderGroups.manualGroups === manualGroups &&
            cachedFolderGroups.allFolders === allGroups
                ? cachedFolderGroups.folderGroups
                : groupSidebarFolders({
                      folders: groups,
                      allFolders: allGroups,
                      grouping,
                      manualGroups,
                  });
        if (folderGroups !== cachedFolderGroups?.folderGroups) {
            folderGroupsByList.set(groups, {
                grouping,
                manualGroups,
                allFolders: allGroups,
                folderGroups,
            });
        }
        const isSearching = !!search.query.trim();
        const notificationThread =
            activeThreadId &&
            !inputs.context.isInActivityTab &&
            live &&
            inputs.buildState.hasLoadedThreads.value &&
            inputs.context.consumeNotificationOpen(buildPluginId)
                ? findSidebarThread(
                      inputs.buildState,
                      activeThreadId satisfies string as SidebarThreadId,
                  )
                : undefined;
        if (notificationThread) {
            if (
                isSearching &&
                !readSidebarThreadsByRepo(groups)
                    .get(notificationThread.repoPath)
                    ?.includes(notificationThread)
            ) {
                updateState({
                    search: {
                        query: '',
                    },
                });
            }
            const notificationGroups = isSearching
                ? groupSidebarFolders({
                      folders: arrangeGroups(''),
                      allFolders: allGroups,
                      grouping,
                      manualGroups,
                  })
                : folderGroups;
            const group = notificationGroups?.find(({folders}) => {
                return folders.some(({repo}) => repo.path === notificationThread.repoPath);
            });
            void runAction(async () => {
                await Promise.all([
                    setRepoCollapsed({
                        repoPath: notificationThread.repoPath,
                        isCollapsed: false,
                    }),
                    group &&
                        setRepoCollapsed({
                            repoPath: group.key,
                            isCollapsed: false,
                        }),
                ]);
            });
        }
        const searchThreadsByRepo =
            isSearching && groups.length ? readSidebarThreadsByRepo(allGroups) : undefined;
        const reposByPath = showHidden || isSearching ? getSavedReposByPath(repos) : undefined;
        /** A collapsed folder would hide the threads a search matched. */
        const collapsedRepoPathList =
            groups.length && !isSearching ? inputs.buildState.collapsedRepoPaths.value : undefined;
        const collapsedRepoPaths = collapsedRepoPathList?.length
            ? getOrSetFromMap(collapsedRepoPathsByList, collapsedRepoPathList, () => {
                  return new Set(collapsedRepoPathList);
              })
            : undefined;

        async function scrollToNotificationThread(list: Element) {
            /** Expanding folders above the thread can move it even after its own group opens. */
            let height: number;
            do {
                height = list.getBoundingClientRect().height;
                await waitForAnimationFrame(2);
                if (!list.isConnected || inputs.route.subPaths[0] !== activeThreadId) {
                    return;
                }
            } while (height !== list.getBoundingClientRect().height);
            queryThroughShadow(list, '[aria-current="page"]')?.scrollIntoView({
                block: 'center',
            });
        }

        async function runAction(action: () => Promise<void>) {
            try {
                updateState({
                    actionError: undefined,
                });
                await action();
            } catch (error) {
                updateState({
                    actionError: extractErrorMessage(error),
                });
            }
        }

        /** Counts as use of the folder for the "Hide Inactive" filter, and clears its hidden mark. */
        function touchFolder(folder: string) {
            return fetchApi(touchRepoEndpoint, HttpMethod.Post, {
                requestData: {
                    folder,
                },
            }).catch(() => undefined);
        }

        async function updateSettings(
            change: Readonly<EndpointRequestType<typeof settingsEndpoint, typeof HttpMethod.Patch>>,
        ) {
            await runAction(async () => {
                await fetchApi(settingsEndpoint, HttpMethod.Patch, {
                    requestData: change,
                });
                await inputs.context.folderData.refresh();
            });
        }

        /**
         * Drags `row` among the other `li`s in its list and reports where it was dropped, or which
         * of `dropTargets` it was dropped on. A press in the rename input stays a press, so it can
         * place the caret.
         */
        function startManualDrag({
            event,
            row,
            onDrop,
            dropTargets,
        }: Readonly<
            {
                event: PointerEvent;
                row: Element;
                /** Undefined when the row can only be dropped on one of `dropTargets`. */
                onDrop: ((insertIndex: number) => Promise<void>) | undefined;
            } & PartialWithUndefined<{
                dropTargets: Readonly<{
                    find: (clientX: number, clientY: number) => HTMLElement | undefined;
                    onDrop: (target: HTMLElement) => Promise<void>;
                }>;
            }>
        >) {
            if (
                !isPointerDragPress(event) ||
                event.composedPath().some((target) => target instanceof HTMLInputElement)
            ) {
                return;
            }
            const rows = Array.from(row.parentElement?.children || []);
            const startIndex = rows.indexOf(row);
            const others = rows.filter((element) => element !== row);
            const dropLine = host.shadowRoot.querySelector<HTMLDivElement>('.drop-line');
            const dropPreview: {
                clientX: number;
                clientY: number;
                frameId: number | undefined;
                target: HTMLElement | undefined;
            } = {
                clientX: event.clientX,
                clientY: event.clientY,
                frameId: undefined,
                target: undefined,
            };

            function findInsertIndex(position: number) {
                return countElementsBefore({
                    elements: others,
                    position,
                    isVertical: true,
                });
            }

            function markDropTarget(target: HTMLElement | undefined) {
                if (target !== dropPreview.target) {
                    dropPreview.target?.removeAttribute('data-drop-target');
                    target?.setAttribute('data-drop-target', '');
                    dropPreview.target = target;
                }
            }

            trackPointerDrag({
                event,
                captureElement: host,
                onStart() {},
                onMove({clientX, clientY}) {
                    dropPreview.clientX = clientX;
                    dropPreview.clientY = clientY;
                    dropPreview.frameId ??= requestAnimationFrame(() => {
                        dropPreview.frameId = undefined;
                        const target = dropTargets?.find(dropPreview.clientX, dropPreview.clientY);
                        markDropTarget(target);
                        if (!dropLine) {
                            return;
                        } else if (target || !onDrop) {
                            dropLine.hidden = true;
                            return;
                        }
                        const insertIndex = findInsertIndex(dropPreview.clientY);
                        const edge =
                            others[insertIndex]?.getBoundingClientRect().top ??
                            others[insertIndex - 1]?.getBoundingClientRect().bottom ??
                            row.getBoundingClientRect().top;
                        dropLine.style.top = `${edge - host.getBoundingClientRect().top - dropLineThicknessPx / 2}px`;
                        dropLine.hidden = false;
                    });
                },
                async onEnd(endEvent) {
                    if (dropPreview.frameId != undefined) {
                        cancelAnimationFrame(dropPreview.frameId);
                    }
                    if (dropLine) {
                        dropLine.hidden = true;
                    }
                    markDropTarget(undefined);
                    if (!endEvent) {
                        return;
                    }
                    const target = dropTargets?.find(endEvent.clientX, endEvent.clientY);
                    const insertIndex = findInsertIndex(endEvent.clientY);
                    if (target) {
                        await dropTargets?.onDrop(target);
                    } else if (onDrop && insertIndex !== startIndex) {
                        await onDrop(insertIndex);
                    }
                },
            });
        }

        /**
         * Reorders the folder among `siblings`, the folders listed with it, while folders are
         * sorted manually. While grouping manually, dropping it on another folder's header or on
         * another group moves it into that group instead.
         */
        function startFolderDrag({
            event,
            repoPath,
            siblings,
        }: Readonly<{
            event: PointerEvent;
            repoPath: SavedRepo['path'];
            siblings: ReadonlyArray<ThreadRepoGroup>;
        }>) {
            const row = extractEventTarget(event, HTMLElement).closest('li');
            if (!row) {
                return;
            }
            startManualDrag({
                event,
                row,
                onDrop: canReorderFolders
                    ? async (insertIndex) => {
                          await updateSettings({
                              sidebarFolderOrder: moveInManualOrder({
                                  order:
                                      inputs.context.folderData.value.snapshot?.settings
                                          .sidebarFolderOrder || [],
                                  existing: allGroups.map(({repo}) => repo.path),
                                  shown: siblings.map(({repo}) => repo.path),
                                  moved: repoPath,
                                  insertIndex,
                              }),
                          });
                      }
                    : undefined,
                dropTargets: isManualGrouping
                    ? {
                          find(clientX, clientY) {
                              /**
                               * While folders also reorder, a header's top and bottom edges are where a
                               * drop reorders.
                               */
                              const folderHeader = [
                                  ...host.shadowRoot.querySelectorAll<HTMLElement>(
                                      '[data-drop-folder]',
                                  ),
                              ].find((element) => {
                                  return (
                                      element.dataset.dropFolder !== repoPath &&
                                      isPointerOver({
                                          element,
                                          clientX,
                                          clientY,
                                          edgeFraction: canReorderFolders ? 0.25 : 0,
                                      })
                                  );
                              });
                              return (
                                  folderHeader ||
                                  [
                                      ...host.shadowRoot.querySelectorAll<HTMLElement>(
                                          '.folder-group',
                                      ),
                                  ].find((element) => {
                                      return (
                                          !element.contains(row) &&
                                          isPointerOver({
                                              element,
                                              clientX,
                                              clientY,
                                              edgeFraction: 0,
                                          })
                                      );
                                  })
                              );
                          },
                          async onDrop(target) {
                              const targetFolder = target.dataset.dropFolder;
                              const targetGroup = folderGroups?.find((folderGroup) => {
                                  return targetFolder
                                      ? folderGroup.folders.some(
                                            (folder) => folder.repo.path === targetFolder,
                                        )
                                      : folderGroup.key === target.dataset.folderGroup;
                              });
                              const newGroup =
                                  targetFolder && !targetGroup?.manualGroup
                                      ? {
                                            id: randomString(),
                                            name: 'New group',
                                            folders: [
                                                targetFolder,
                                                repoPath,
                                            ],
                                        }
                                      : undefined;
                              if (newGroup) {
                                  updateState({
                                      newFolderGroupId: newGroup.id,
                                  });
                              }
                              await updateSettings({
                                  sidebarFolderGroups: moveFolderToGroup({
                                      manualGroups: manualGroups || [],
                                      folder: repoPath,
                                      target: newGroup
                                          ? {
                                                newGroup,
                                            }
                                          : targetGroup?.manualGroup && {
                                                groupId: targetGroup.manualGroup.id,
                                            },
                                  }),
                              });
                          },
                      }
                    : undefined,
            });
        }

        function startThreadDrag({
            event,
            threadId,
            threads,
        }: Readonly<{
            event: PointerEvent;
            threadId: SidebarThread['id'];
            threads: ReadonlyArray<Readonly<SidebarThread>>;
        }>) {
            startManualDrag({
                event,
                row: extractEventTarget(event, HTMLLIElement),
                async onDrop(insertIndex) {
                    await updateSettings({
                        sidebarThreadOrder: moveInManualOrder({
                            order:
                                inputs.context.folderData.value.snapshot?.settings
                                    .sidebarThreadOrder || [],
                            existing: threadList.map(({id}) => id),
                            shown: threads.map(({id}) => id),
                            moved: threadId,
                            insertIndex,
                        }),
                    });
                },
            });
        }

        /**
         * Leaves the search only once the folder data holds the touch, so a hidden or inactive
         * folder doesn't drop out of the sidebar in between.
         */
        async function startDraft(repoPath: string) {
            inputs.buildState.draftRepoPath.setValue(repoPath);
            inputs.route.navigate([
                newThreadSubPath,
            ]);
            await touchFolder(repoPath);
            await inputs.context.folderData.refresh();
            if (
                search.query &&
                state.search === search &&
                inputs.route.subPaths[0] === newThreadSubPath &&
                inputs.buildState.draftRepoPath.value === repoPath
            ) {
                updateState({
                    search: {
                        query: '',
                    },
                });
            }
        }

        function selectThread(thread: Readonly<SidebarThread>) {
            void touchFolder(thread.repoPath);
            inputs.buildState.draftRepoPath.setValue(undefined);
            inputs.buildState.markedUnreadThreadId.setValue(undefined);
            buildMemory.selectedThread.write(thread.id);
            inputs.route.navigate([
                thread.id,
            ]);
        }

        async function archiveThread(thread: Readonly<SidebarThread>) {
            if (state.archivingThreadIds.includes(thread.id)) {
                return;
            }
            updateState({
                archivingThreadIds: [
                    ...state.archivingThreadIds,
                    thread.id,
                ],
            });
            try {
                if (
                    !(await confirmThreadArchive({
                        context: inputs.context,
                        thread,
                    }))
                ) {
                    return;
                }
                await runAction(async () => {
                    await buildClient.call('archiveSidebarThread', {
                        sidebarThreadId: thread.id,
                        deleteWorktree: true,
                    });
                    removeSidebarThread(inputs.buildState, thread.id);
                    if (thread.id === inputs.route.subPaths[0]) {
                        inputs.route.navigate([]);
                    }
                });
            } finally {
                updateState({
                    archivingThreadIds: state.archivingThreadIds.filter((id) => id !== thread.id),
                });
            }
        }

        function findFolderDot(threads: ReadonlyArray<Readonly<SidebarThread>>) {
            const dotsByThreadList = getOrSetFromMap(
                folderDotsByActivity,
                chatActivity.activityBySidebarId,
                () => new WeakMap(),
            );
            return getOrSetFromMap(dotsByThreadList, threads, () => {
                for (const {id} of threads) {
                    const dot =
                        sidebarStatusDisplays[
                            chatActivity.activityBySidebarId.get(id)?.status || ThreadStatus.Idle
                        ].folderDot;
                    if (dot) {
                        return dot;
                    }
                }
                return undefined;
            });
        }

        function renderFolder(
            group: Readonly<ThreadRepoGroup>,
            siblings: ReadonlyArray<ThreadRepoGroup>,
        ) {
            const repoFolderInfo = folderInfoByPath.get(group.repo.path);
            /** A worktree root's changes show on each worktree's thread instead. */
            const isRepoDirty =
                !!repoFolderInfo && !repoFolderInfo.isWorktreeRoot && repoFolderInfo.git.dirty;
            const isCollapsed = collapsedRepoPaths?.has(group.repo.path) ?? false;
            const isDrafting =
                draftRepoPath === group.repo.path && inputs.route.subPaths[0] === newThreadSubPath;
            const folderDot = isCollapsed ? findFolderDot(group.threads) : undefined;
            /** Counted before search filtering. */
            const threadCount = (searchThreadsByRepo?.get(group.repo.path) || group.threads).length;
            const isHidden = !!reposByPath?.get(group.repo.path)?.hiddenAtMs;
            const menuItems = state.openFolderMenuRepoPaths.includes(group.repo.path)
                ? renderMenuItemEntries([
                      {
                          content: 'New thread',
                          async onClick() {
                              await startDraft(group.repo.path);
                          },
                      },
                      {
                          content: `Reveal in ${fileManagerName}`,
                          async onClick() {
                              await runAction(async () => {
                                  await fetchApi(revealRepoEndpoint, HttpMethod.Post, {
                                      requestData: {
                                          folder: group.repo.path,
                                      },
                                  });
                              });
                          },
                      },
                      ...(isAdmin
                          ? [
                                {
                                    content: 'Settings…',
                                    onClick() {
                                        inputs.context.openSettings({
                                            section: SettingsSection.Folders,
                                            folder: group.repo.path,
                                        });
                                    },
                                },
                            ]
                          : []),
                      {
                          content: 'Archived threads…',
                          onClick() {
                              updateState({
                                  archivedThreadsModal: {
                                      repoPath: group.repo.path,
                                  },
                              });
                          },
                      },
                      {
                          content: isHidden ? 'Unhide folder' : 'Hide folder',
                          async onClick() {
                              const repoThreads = isHidden
                                  ? []
                                  : [
                                        ...threadList,
                                        ...paneThreads,
                                    ].filter((thread) => thread.repoPath === group.repo.path);
                              if (
                                  repoThreads.length &&
                                  !globalThis.confirm(
                                      `Hide ${group.repo.name}? All open threads in this folder and its worktrees will be stopped and archived, including all of their AI chats and automated work. Files and worktrees will be kept.`,
                                  )
                              ) {
                                  return;
                              }
                              await runAction(async () => {
                                  await fetchApi(
                                      isHidden ? unhideRepoEndpoint : hideRepoEndpoint,
                                      HttpMethod.Post,
                                      {
                                          requestData: {
                                              folder: group.repo.path,
                                          },
                                      },
                                  );
                                  await inputs.context.folderData.refresh();
                                  if (repoThreads.some(({id}) => id === inputs.route.subPaths[0])) {
                                      inputs.route.navigate([]);
                                  }
                              });
                          },
                      },
                      ...inputs.context.folderMenuSources
                          .flatMap((source) => {
                              return source.findEntries({
                                  folder: group.repo.path,
                                  context: inputs.context,
                              });
                          })
                          .map((entry): ViraMenuItemEntry => {
                              return {
                                  ...entry,
                                  async onClick(params) {
                                      await runAction(async () => {
                                          await entry.onClick?.(params);
                                      });
                                  },
                              };
                          }),
                      ...(isAdmin
                          ? [
                                {
                                    content: 'Remove folder',
                                    async onClick() {
                                        const allThreads =
                                            readSidebarThreadsByRepo(allGroups).get(
                                                group.repo.path,
                                            ) || group.threads;
                                        if (
                                            !globalThis.confirm(
                                                [
                                                    `Remove ${group.repo.name} from Agent Storm?`,
                                                    ...(allThreads.length
                                                        ? [
                                                              allThreads.length === 1
                                                                  ? 'Its thread will be stopped and archived.'
                                                                  : `Its ${allThreads.length} threads will be stopped and archived.`,
                                                          ]
                                                        : []),
                                                    'Nothing is deleted from disk.',
                                                ].join('\n\n'),
                                            )
                                        ) {
                                            return;
                                        }
                                        await runAction(async () => {
                                            await Promise.all(
                                                allThreads.map(async (thread) => {
                                                    await buildClient.call('archiveSidebarThread', {
                                                        sidebarThreadId: thread.id,
                                                    });
                                                    removeSidebarThread(
                                                        inputs.buildState,
                                                        thread.id,
                                                    );
                                                }),
                                            );
                                            await fetchApi(removeRepoEndpoint, HttpMethod.Post, {
                                                requestData: {
                                                    folder: group.repo.path,
                                                },
                                            });
                                            await inputs.context.folderData.refresh();
                                            if (
                                                allThreads.some((thread) => {
                                                    return thread.id === inputs.route.subPaths[0];
                                                })
                                            ) {
                                                inputs.route.navigate([]);
                                            }
                                        });
                                    },
                                },
                            ]
                          : []),
                  ])
                : nothing;
            const newThreadLabel = `New thread in ${group.repo.name}`;
            return html`
                <li class="project">
                    <${isCollapsed ? collapsedRepoWrapper : expandedRepoWrapper}
                        ${listen(ViraCollapsibleWrapper.events.expandChange, async (event) => {
                            if (!group.threads.length) {
                                return;
                            }
                            await setRepoCollapsed({
                                repoPath: group.repo.path,
                                isCollapsed: !event.detail,
                            });
                        })}
                    >
                        <${folderMenuTrigger}
                            slot=${ViraCollapsibleWrapper.slotNames[
                                'vira-collapsible-wrapper-header'
                            ]}
                            ${listen(ViraMenuTrigger.events.openChange, (event) => {
                                if (
                                    event.target === event.currentTarget &&
                                    state.openFolderMenuRepoPaths.includes(group.repo.path) !==
                                        event.detail
                                ) {
                                    updateState({
                                        openFolderMenuRepoPaths: event.detail
                                            ? [
                                                  ...state.openFolderMenuRepoPaths,
                                                  group.repo.path,
                                              ]
                                            : state.openFolderMenuRepoPaths.filter((repoPath) => {
                                                  return repoPath !== group.repo.path;
                                              }),
                                    });
                                }
                            })}
                            ${listen('click', async (event) => {
                                /**
                                 * The menu and the whole header sit inside the collapsible header's button, which
                                 * toggles on any click that reaches it, so only a chevron click may.
                                 */
                                let clickedProjectHeader = false;
                                for (const target of event.composedPath()) {
                                    if (!(target instanceof HTMLElement)) {
                                        continue;
                                    }
                                    if (target.classList.contains('chevron')) {
                                        return;
                                    }
                                    clickedProjectHeader ||=
                                        target.classList.contains('project-header');
                                }
                                event.stopPropagation();
                                if (clickedProjectHeader) {
                                    await startDraft(group.repo.path);
                                }
                            })}
                        >
                            <div
                                class=${classMap({
                                    'project-header': true,
                                    drafting: isDrafting,
                                })}
                                ${guard([group.repo.path], () => {
                                    return tooltip(group.repo.path);
                                })}
                                @pointerdown=${canReorderFolders || isManualGrouping
                                    ? (event: PointerEvent) => {
                                          startFolderDrag({
                                              event,
                                              repoPath: group.repo.path,
                                              siblings,
                                          });
                                      }
                                    : nothing}
                                data-drop-folder=${group.repo.path}
                                data-sidebar-search-result
                                slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                            >
                                <span class="project-label">
                                    <span
                                        class=${classMap({
                                            'project-name': true,
                                            'hidden-folder': isHidden,
                                        })}
                                    >
                                        ${group.repo.name}${isRepoDirty ? '*' : ''}
                                    </span>
                                    ${threadCount > 1
                                        ? html`
                                              <span class="thread-count">(${threadCount})</span>
                                          `
                                        : nothing}
                                </span>
                                ${folderDot
                                    ? html`
                                          <span
                                              class="folder-dot"
                                              style=${css`
                                                  background-color: ${viraThemeByKeys[
                                                      folderDot.color
                                                  ].foreground.body.foreground.value};
                                              `}
                                          >
                                              <span class="screen-reader-only">
                                                  ${folderDot.label}
                                              </span>
                                          </span>
                                      `
                                    : nothing}
                                ${group.threads.length
                                    ? isCollapsed
                                        ? collapsedRepoChevron
                                        : expandedRepoChevron
                                    : nothing}
                            </div>
                            ${menuItems}
                        </${ViraMenuTrigger}>
                        <ul>
                            ${repeat(
                                group.threads,
                                (thread) => thread.id,
                                (thread) => {
                                    const folderInfo =
                                        thread.cwd === group.repo.path
                                            ? repoFolderInfo
                                            : folderInfoByPath.get(thread.cwd);
                                    const activity =
                                        chatActivity.activityBySidebarId.get(thread.id) ||
                                        emptySidebarThreadActivity;
                                    const companionSpinner = paneActivity.workingFolders.has(
                                        thread.cwd,
                                    )
                                        ? paneThreadSidebarStatus
                                        : undefined;
                                    return html`
                                        <li
                                            data-sidebar-search-result
                                            @pointerdown=${isManualSorting
                                                ? (event: PointerEvent) => {
                                                      startThreadDrag({
                                                          event,
                                                          threadId: thread.id,
                                                          threads: group.threads,
                                                      });
                                                  }
                                                : nothing}
                                        >
                                            <${VirBuildThreadRow.assign({
                                                thread,
                                                activity,
                                                folderInfo,
                                                priorityTooltip: findPriorityTooltip({
                                                    thread,
                                                    folderInfo,
                                                    context: inputs.context,
                                                }),
                                                isActive: thread.id === activeThreadId,
                                                isMarkedUnread: markedUnreadThreadId === thread.id,
                                                isArchiving: state.archivingThreadIds.includes(
                                                    thread.id,
                                                ),
                                                companionSpinner,
                                                isCompanionAsking: paneActivity.askingFolders.has(
                                                    thread.cwd,
                                                ),
                                                mobileModal: isMobile,
                                            })}></${VirBuildThreadRow}>
                                        </li>
                                    `;
                                },
                            )}
                        </ul>
                    </${ViraCollapsibleWrapper}>
                    <span
                        class=${classMap({
                            'new-thread-wrapper': true,
                            'empty-project': !group.threads.length,
                        })}
                    >
                        <button
                            type="button"
                            class="new-thread"
                            aria-label=${newThreadLabel}
                            ${guard([newThreadLabel], () => {
                                return tooltip(newThreadLabel);
                            })}
                            ${listen('click', async () => {
                                await startDraft(group.repo.path);
                            })}
                        >
                            <${newThreadIcon}></${ViraIcon}>
                        </button>
                    </span>
                </li>
            `;
        }

        return html`
            <${VirBuildSidebarHeader.assign({
                mobileModal: isMobile,
                searchQuery: search.query,
                hasSearchResult: isSearching && !!groups.length,
                sidebarSorting: snapshot?.settings.sidebarSorting,
                sidebarGrouping: grouping,
                sortFolders: snapshot?.settings.sortSidebarFolders,
                onlyShowRecent: snapshot?.settings.onlyShowRecent,
                showHidden,
                themeClient: inputs.context.themeClient,
            })}
                ${listen(VirSidebarSearch.events.searchQueryChange, (event) => {
                    updateState({
                        search: {
                            query: event.detail,
                        },
                    });
                })}
                ${listen(VirSidebarSearch.events.searchSubmit, async () => {
                    const [firstGroup] = groups;
                    const [firstThread] = firstGroup?.threads || [];
                    if (firstThread) {
                        selectThread(firstThread);
                    } else if (firstGroup) {
                        await startDraft(firstGroup.repo.path);
                    }
                })}
                ${listen(VirBuildSidebarHeader.events.addFolderRequest, () => {
                    updateState({
                        isAddFolderModalOpen: true,
                    });
                })}
                ${listen(VirBuildSidebarHeader.events.sortingSelect, async (event) => {
                    await updateSettings({
                        sidebarSorting: event.detail,
                    });
                })}
                ${listen(VirBuildSidebarHeader.events.groupingSelect, async (event) => {
                    await updateSettings({
                        sidebarGrouping: event.detail,
                    });
                })}
                ${listen(VirBuildSidebarHeader.events.sortFoldersChange, async (event) => {
                    await updateSettings({
                        sortSidebarFolders: event.detail,
                    });
                })}
                ${listen(VirBuildSidebarHeader.events.hideInactiveChange, async (event) => {
                    await updateSettings({
                        onlyShowRecent: event.detail,
                    });
                })}
                ${listen(VirBuildSidebarHeader.events.showHiddenChange, (event) => {
                    inputs.buildState.showHiddenRepos.setValue(event.detail);
                })}
                ${listen(VirBuildSidebarHeader.events.archivedThreadsRequest, () => {
                    updateState({
                        archivedThreadsModal: {
                            repoPath: undefined,
                        },
                    });
                })}
                ${listen(VirSidebarOptionsMenu.events.settingsRequest, () => {
                    inputs.context.openSettings({
                        section: SettingsSection.General,
                    });
                })}
            ></${VirBuildSidebarHeader}>
            <div class="sidebar">
                ${loadError
                    ? html`
                          <div class="message error">
                              Couldn't load threads. ${loadError}
                              <button
                                  type="button"
                                  class="retry"
                                  ${listen('click', async () => {
                                      await loadThreads(inputs.buildState);
                                  })}
                              >
                                  Retry
                              </button>
                          </div>
                      `
                    : nothing}
                ${state.actionError
                    ? html`
                          <div class="message error">${state.actionError}</div>
                      `
                    : nothing}
                ${threads || loadError
                    ? nothing
                    : html`
                          <div class="message loading">
                              <${loadingIcon} class="spinner"></${ViraIcon}>
                              ${inputs.context.folderData.value.live?.listing.startingPlugins.find(
                                  (startingPlugin) => startingPlugin.pluginId === buildPluginId,
                              )?.status || 'Loading threads…'}
                          </div>
                      `}
                ${allGroups.length || !threads
                    ? nothing
                    : html`
                          <div class="message">
                              ${isAdmin
                                  ? 'No projects yet. Add a folder to start a thread in it.'
                                  : 'No folders yet. Ask an admin to share a folder with you.'}
                          </div>
                      `}
                ${groups.length || !allGroups.length
                    ? nothing
                    : html`
                          <div class="message">
                              ${isSearching
                                  ? 'No matching folders or threads.'
                                  : 'No folders to show. Toggle Hide Inactive or Show Hidden to show more.'}
                          </div>
                      `}
                <ul
                    ${notificationThread ? onDomRendered(scrollToNotificationThread) : nothing}
                    ${listen(VirBuildThreadRow.events.selected, (event) => {
                        selectThread(threadFromRowEvent(event));
                    })}
                    ${listen(VirBuildThreadRow.events.renamed, async (event) => {
                        const thread = threadFromRowEvent(event);
                        await runAction(async () => {
                            const renamed = await buildClient.call('renameSidebarThread', {
                                sidebarThreadId: thread.id,
                                title: event.detail,
                            });
                            storeSidebarThread(inputs.buildState, renamed.sidebarThread);
                        });
                    })}
                    ${listen(VirBuildThreadRow.events.priorityChanged, async (event) => {
                        const thread = threadFromRowEvent(event);
                        await runAction(async () => {
                            const changed = await buildClient.call('setSidebarThreadPriority', {
                                sidebarThreadId: thread.id,
                                isPriority: event.detail,
                            });
                            storeSidebarThread(inputs.buildState, changed.sidebarThread);
                        });
                    })}
                    ${listen(VirBuildThreadRow.events.markedUnread, async (event) => {
                        const thread = threadFromRowEvent(event);
                        const latestChat = chatActivity.latestChatBySidebarId.get(thread.id);
                        if (!latestChat) {
                            return;
                        }
                        if (thread.id === activeThreadId) {
                            inputs.buildState.markedUnreadThreadId.setValue(thread.id);
                        }
                        await runAction(async () => {
                            const changed = await buildClient.call('markThreadUnread', {
                                threadId: latestChat.id,
                            });
                            storeChat(inputs.buildState, changed.thread);
                        });
                    })}
                    ${listen(VirBuildThreadRow.events.watchChanged, async (event) => {
                        const thread = threadFromRowEvent(event);
                        await runAction(async () => {
                            await reviewClient.call('setWatchMode', {
                                folder: thread.cwd,
                                isEnabled: event.detail,
                            });
                        });
                    })}
                    ${listen(VirBuildThreadRow.events.archived, async (event) => {
                        await archiveThread(threadFromRowEvent(event));
                    })}
                    ${listen(VirBuildThreadRow.events.settingsReviewOpened, (event) => {
                        updateState({
                            settingsModalFolder: threadFromRowEvent(event).cwd,
                        });
                    })}
                >
                    ${folderGroups
                        ? repeat(
                              folderGroups,
                              (folderGroup) => folderGroup.key,
                              (folderGroup) => {
                                  return html`
                                      <li class="folder-group" data-folder-group=${folderGroup.key}>
                                          <${VirBuildSidebarFolderGroup.assign({
                                              name: folderGroup.name,
                                              isCollapsed:
                                                  collapsedRepoPaths?.has(folderGroup.key) ?? false,
                                              isManual: !!folderGroup.manualGroup,
                                              startsRenaming:
                                                  !!folderGroup.manualGroup &&
                                                  folderGroup.manualGroup.id ===
                                                      state.newFolderGroupId,
                                              mobileModal: isMobile,
                                          })}
                                              ${listen(
                                                  VirBuildSidebarFolderGroup.events.collapseChange,
                                                  async (event) => {
                                                      await setRepoCollapsed({
                                                          repoPath: folderGroup.key,
                                                          isCollapsed: event.detail,
                                                      });
                                                  },
                                              )}
                                              ${listen(
                                                  VirBuildSidebarFolderGroup.events.renamed,
                                                  async (event) => {
                                                      updateState({
                                                          newFolderGroupId: undefined,
                                                      });
                                                      await updateSettings({
                                                          sidebarFolderGroups: manualGroups?.map(
                                                              (manualGroup) => {
                                                                  return manualGroup.id ===
                                                                      folderGroup.manualGroup?.id
                                                                      ? {
                                                                            ...manualGroup,
                                                                            name: event.detail,
                                                                        }
                                                                      : manualGroup;
                                                              },
                                                          ),
                                                      });
                                                  },
                                              )}
                                              ${listen(
                                                  VirBuildSidebarFolderGroup.events.ungrouped,
                                                  async () => {
                                                      await updateSettings({
                                                          sidebarFolderGroups: manualGroups?.filter(
                                                              (manualGroup) => {
                                                                  return (
                                                                      manualGroup.id !==
                                                                      folderGroup.manualGroup?.id
                                                                  );
                                                              },
                                                          ),
                                                      });
                                                  },
                                              )}
                                          >
                                              <ul>
                                                  ${repeat(
                                                      folderGroup.folders,
                                                      (group) => group.repo.path,
                                                      (group) => {
                                                          return renderFolder(
                                                              group,
                                                              folderGroup.folders,
                                                          );
                                                      },
                                                  )}
                                              </ul>
                                          </${VirBuildSidebarFolderGroup}>
                                      </li>
                                  `;
                              },
                          )
                        : repeat(
                              groups,
                              (group) => group.repo.path,
                              (group) => renderFolder(group, groups),
                          )}
                </ul>
            </div>
            <div class="drop-line" hidden></div>
            <${VirBuildAddFolderModal.assign({
                open: state.isAddFolderModalOpen,
            })}
                ${listen(VirBuildAddFolderModal.events.close, () => {
                    updateState({
                        isAddFolderModalOpen: false,
                    });
                })}
                ${listen(VirBuildAddFolderModal.events.errorReport, (event) => {
                    updateState({
                        actionError: event.detail,
                    });
                })}
                ${listen(VirBuildAddFolderModal.events.folderAdd, async (event) => {
                    await inputs.context.folderData.refresh();
                    await startDraft(event.detail);
                })}
            ></${VirBuildAddFolderModal}>
            ${state.archivedThreadsModal
                ? html`
                      <${VirBuildArchivedThreadsModal.assign({
                          context: inputs.context,
                          repoPath: state.archivedThreadsModal.repoPath,
                      })}
                          ${listen(VirBuildArchivedThreadsModal.events.close, () => {
                              updateState({
                                  archivedThreadsModal: undefined,
                              });
                          })}
                          ${listen(
                              VirBuildArchivedThreadsModal.events.threadUnarchived,
                              (event) => {
                                  updateState({
                                      archivedThreadsModal: undefined,
                                  });
                                  storeSidebarThread(inputs.buildState, event.detail.sidebarThread);
                                  event.detail.chats.forEach((chat) => {
                                      storeChat(inputs.buildState, chat);
                                  });
                                  selectThread(event.detail.sidebarThread);
                              },
                          )}
                      ></${VirBuildArchivedThreadsModal}>
                  `
                : nothing}
            ${state.isQuickSearchOpen
                ? html`
                      <${VirBuildQuickSearchModal.assign({
                          context: inputs.context,
                          arrangeGroups,
                      })}
                          ${listen(VirBuildQuickSearchModal.events.close, () => {
                              updateState({
                                  isQuickSearchOpen: false,
                              });
                          })}
                          ${listen(VirBuildQuickSearchModal.events.threadSelect, (event) => {
                              updateState({
                                  isQuickSearchOpen: false,
                              });
                              selectThread(event.detail);
                          })}
                          ${listen(VirBuildQuickSearchModal.events.folderSelect, async (event) => {
                              updateState({
                                  isQuickSearchOpen: false,
                              });
                              await startDraft(event.detail);
                          })}
                      ></${VirBuildQuickSearchModal}>
                  `
                : nothing}
            ${state.settingsModalFolder
                ? html`
                      <${VirFolderSettingsModal.assign({
                          context: inputs.context,
                          folder: state.settingsModalFolder,
                      })}
                          ${listen(VirFolderSettingsModal.events.close, () => {
                              updateState({
                                  settingsModalFolder: undefined,
                              });
                          })}
                      ></${VirFolderSettingsModal}>
                  `
                : nothing}
        `;
    },
});
