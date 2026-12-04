// cspell:words unarchived
import {
    hideRepoEndpoint,
    removeRepoEndpoint,
    settingsEndpoint,
    SidebarSorting,
    touchRepoEndpoint,
    unhideRepoEndpoint,
    type FolderInfo,
    type SavedRepo,
} from '@agent-storm/common';
import {
    countElementsBefore,
    createSettingsTarget,
    defineAppElement,
    fetchApi,
    ScreenSize,
    SettingsSection,
    sidebarContextMenuOffset,
    sidebarFolderMenuStyles,
    trackPointerDrag,
    VirSidebarOptionsMenu,
    VirSidebarSearch,
    type ActivityRoute,
    type AppContext,
} from '@agent-storm/core/frontend';
import {reviewClient} from '@agent-storm/plugin-review';
import {check} from '@augment-vir/assert';
import {arrayToObject, extractErrorMessage, getOrSetFromMap} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {HttpMethod, type EndpointRequestType} from '@rest-vir/api';
import {classMap, css, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideChevronDownIcon,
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
import {type Thread} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {setRepoCollapsed} from '../../util/build-local-db.client.js';
import {buildMemory} from '../../util/build-memory.js';
import {
    confirmThreadArchive,
    findThreadRepos,
    loadThreads,
    newThreadSubPath,
    removeThread,
    storeThread,
    type BuildState,
} from '../../util/build-state.js';
import {arrangeRepoGroups, moveInManualOrder} from '../../util/sidebar-groups.js';
import {isThreadWorking} from '../../util/thread-activity.js';
import {groupThreadsByRepo} from '../../util/thread-timeline.js';
import {folderSettingsSection} from './build-settings-sections.js';
import {
    paneThreadSidebarStatus,
    sidebarStatusDisplays,
    sideChatSidebarStatus,
} from './thread-display.js';
import {VirBuildAddFolderModal} from './vir-build-add-folder-modal.element.js';
import {VirBuildArchivedThreadsModal} from './vir-build-archived-threads-modal.element.js';
import {VirBuildSidebarHeader} from './vir-build-sidebar-header.element.js';
import {VirBuildThreadRow} from './vir-build-thread-row.element.js';
import {VirFolderSettingsModal} from './vir-folder-settings-modal.element.js';

const chevronIcon = createSizedIcon(LucideChevronDownIcon, 10);
const dropLineThicknessPx = 2;
const newThreadIcon = createSizedIcon(LucideSquarePenIcon, 12);
type SavedRepoList = ReadonlyArray<Readonly<SavedRepo>>;
const emptySavedRepos: SavedRepoList = [];
const hiddenRepoPathsByList = new WeakMap<SavedRepoList, ReadonlySet<SavedRepo['path']>>();
const collapsedRepoPathsByList = new WeakMap<
    BuildState['collapsedRepoPaths']['value'],
    ReadonlySet<string>
>();
const emptyThreads: NonNullable<BuildState['threads']['value']> = [];
const sideChatActivityByList = new WeakMap<
    BuildState['sideChats']['value'],
    ReturnType<typeof collectSideChatActivity>
>();
/** Skips recollecting the folders with working or asking panes while the pane list is unchanged. */
const paneActivityByList = new WeakMap<
    BuildState['paneThreads']['value'],
    ReturnType<typeof collectPaneActivity>
>();
const groupsByRepos = new WeakMap<
    ReturnType<typeof findThreadRepos>,
    WeakMap<NonNullable<BuildState['threads']['value']>, ReturnType<typeof groupSidebarThreads>>
>();

const folderDotByThreads = new WeakMap<
    ReadonlyArray<Readonly<Thread>>,
    (typeof sidebarStatusDisplays)[Thread['status']]['folderDot']
>();

function collectSideChatActivity(sideChats: BuildState['sideChats']['value']) {
    const workingParentIds = new Set<Thread['id']>();
    const askingParentIds = new Set<Thread['id']>();
    const unreadParentIds = new Set<Thread['id']>();
    sideChats.forEach((sideChat) => {
        const parentThreadId = sideChat.parentThreadId;
        if (parentThreadId == undefined) {
            return;
        }
        if (isThreadWorking(sideChat)) {
            workingParentIds.add(parentThreadId);
        }
        if (sideChat.isAskingQuestion) {
            askingParentIds.add(parentThreadId);
        }
        if (sideChat.hasUnreadReply) {
            unreadParentIds.add(parentThreadId);
        }
    });
    return {
        workingParentIds,
        askingParentIds,
        unreadParentIds,
    };
}

function collectPaneActivity(paneThreads: BuildState['paneThreads']['value']) {
    return {
        workingFolders: new Set(paneThreads.filter(isThreadWorking).map(({cwd}) => cwd)),
        askingFolders: new Set(
            paneThreads.filter(({isAskingQuestion}) => isAskingQuestion).map(({cwd}) => cwd),
        ),
    };
}

function groupSidebarThreads(grouping: Parameters<typeof groupThreadsByRepo>[0]) {
    const allGroups = groupThreadsByRepo(grouping);
    return {
        allGroups,
        allThreadsByRepo: arrayToObject(allGroups, ({repo, threads}) => {
            return {
                key: repo.path,
                value: threads,
            };
        }),
    };
}

function findPriorityTooltip({
    thread,
    folderInfo,
    context,
}: Readonly<{
    thread: Readonly<Thread>;
    folderInfo: Readonly<FolderInfo> | undefined;
    context: AppContext;
}>) {
    const ownPriorityTooltip = thread.isPriority ? 'Priority' : undefined;
    if (!context.priorityReasonSources.length) {
        return ownPriorityTooltip;
    }
    const names = [
        thread.title,
        folderInfo?.name,
        folderInfo?.branch,
    ].filter(check.isTruthy);
    const reasons = context.priorityReasonSources.flatMap((source) => {
        return source.findReasons({
            names,
            context,
        });
    });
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
            /** Lit reuses folder menu triggers by list position when the sidebar reorders. */
            openFolderMenuIndexes: [] satisfies ReadonlyArray<number> as ReadonlyArray<number>,
            archivingThreadIds: [] satisfies ReadonlyArray<string> as ReadonlyArray<string>,
            /** Undefined while the archived threads modal is closed. */
            archivedThreadsModal: undefined as
                | {
                      repoPath: string | undefined;
                  }
                | undefined,
            /** The folder whose settings files the approval modal shows. Undefined while closed. */
            settingsModalFolder: undefined as string | undefined,
            /** Where a dragged folder or thread would land, relative to the host. */
            dropLineTop: undefined as number | undefined,
        };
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

                &.drafting {
                    background-color: ${viraThemeByKeys.blue['behind-fg']['small-body'].background
                        .value};
                }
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
                & .new-thread-wrapper {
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
        `;
    },
    render({inputs, state, updateState, host}) {
        const search = state.search;
        const threads = inputs.buildState.threads.value;
        const sideChats = inputs.buildState.sideChats.value;
        const sideChatActivity = getOrSetFromMap(sideChatActivityByList, sideChats, () => {
            return collectSideChatActivity(sideChats);
        });
        const paneThreads = inputs.buildState.paneThreads.value;
        const paneActivity = getOrSetFromMap(paneActivityByList, paneThreads, () => {
            return collectPaneActivity(paneThreads);
        });
        const loadError = inputs.buildState.loadError.value;
        const draftRepoPath = inputs.buildState.draftRepoPath.value;
        const activeThreadId =
            inputs.route.subPaths[0] === newThreadSubPath ? undefined : inputs.route.subPaths[0];
        const threadRepos = findThreadRepos(inputs.context);
        const groupsByThreadList = getOrSetFromMap(groupsByRepos, threadRepos, () => new WeakMap());
        const threadList = threads || emptyThreads;
        const {allGroups, allThreadsByRepo} = getOrSetFromMap(
            groupsByThreadList,
            threadList,
            () => {
                return groupSidebarThreads({
                    repos: threadRepos,
                    threads: threadList,
                });
            },
        );
        const {folderInfo: folderInfoByPath, snapshot} = inputs.context.folderData.value;
        const repos = snapshot?.repos || emptySavedRepos;
        const showHidden = inputs.buildState.showHiddenRepos.value;
        const hiddenRepoPaths = getOrSetFromMap(hiddenRepoPathsByList, repos, () => {
            return new Set(repos.filter((repo) => repo.hiddenAtMs).map((repo) => repo.path));
        });
        const groups = arrangeRepoGroups({
            groups: allGroups,
            folderInfo: folderInfoByPath,
            repos,
            sorting: snapshot?.settings.sidebarSorting,
            folderOrder: snapshot?.settings.sidebarFolderOrder,
            threadOrder: snapshot?.settings.sidebarThreadOrder,
            onlyShowRecent: snapshot?.settings.onlyShowRecent,
            showHidden,
            searchQuery: search.query,
        });
        if (state.openFolderMenuIndexes.some((index) => index >= groups.length)) {
            updateState({
                openFolderMenuIndexes: state.openFolderMenuIndexes.filter(
                    (index) => index < groups.length,
                ),
            });
        }
        const isManualSorting = snapshot?.settings.sidebarSorting === SidebarSorting.Manual;
        const isSearching = !!search.query.trim();
        /** A collapsed folder would hide the threads a search matched. */
        const collapsedRepoPathList =
            groups.length && !isSearching ? inputs.buildState.collapsedRepoPaths.value : undefined;
        const collapsedRepoPaths =
            collapsedRepoPathList &&
            getOrSetFromMap(collapsedRepoPathsByList, collapsedRepoPathList, () => {
                return new Set(collapsedRepoPathList);
            });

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
         * Drags `row` among the other `li`s in its list and reports where it was dropped. A press
         * in the rename input stays a press, so it can place the caret.
         */
        function startManualDrag({
            event,
            row,
            onDrop,
        }: Readonly<{
            event: PointerEvent;
            row: Element;
            onDrop: (insertIndex: number) => Promise<void>;
        }>) {
            if (
                !isManualSorting ||
                event.composedPath().some((target) => target instanceof HTMLInputElement)
            ) {
                return;
            }
            const rows = Array.from(row.parentElement?.children || []);
            const startIndex = rows.indexOf(row);
            const others = rows.filter((element) => element !== row);

            function findInsertIndex(position: number) {
                return countElementsBefore({
                    elements: others,
                    position,
                    isVertical: true,
                });
            }

            trackPointerDrag({
                event,
                captureElement: host,
                onStart() {},
                onMove(moveEvent) {
                    const insertIndex = findInsertIndex(moveEvent.clientY);
                    const edge =
                        others[insertIndex]?.getBoundingClientRect().top ??
                        others[insertIndex - 1]?.getBoundingClientRect().bottom ??
                        row.getBoundingClientRect().top;
                    updateState({
                        dropLineTop:
                            edge - host.getBoundingClientRect().top - dropLineThicknessPx / 2,
                    });
                },
                async onEnd(endEvent) {
                    updateState({
                        dropLineTop: undefined,
                    });
                    const insertIndex = endEvent && findInsertIndex(endEvent.clientY);
                    if (insertIndex != undefined && insertIndex !== startIndex) {
                        await onDrop(insertIndex);
                    }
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

        /** Opening a thread counts as reading it, even when its AI chat pane isn't shown. */
        async function selectThread(thread: Readonly<Thread>) {
            void touchFolder(thread.repoPath);
            inputs.buildState.draftRepoPath.setValue(undefined);
            inputs.buildState.markedUnreadThreadId.setValue(undefined);
            buildMemory.selectedThread.write(thread.id);
            inputs.route.navigate([
                thread.id,
            ]);
            if (thread.hasUnreadReply) {
                await runAction(async () => {
                    await buildClient.call('markThreadRead', {
                        threadId: thread.id,
                    });
                });
            }
        }

        async function archiveThread(thread: Readonly<Thread>) {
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
                    await buildClient.call('archiveThread', {
                        threadId: thread.id,
                        deleteWorktree: true,
                    });
                    removeThread(inputs.buildState, thread.id);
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

        return html`
            <${VirBuildSidebarHeader.assign({
                mobileModal: inputs.context.screenSize === ScreenSize.Mobile,
                searchQuery: search.query,
                hasSearchResult: isSearching && !!groups.length,
                sidebarSorting: snapshot?.settings.sidebarSorting,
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
                        await selectThread(firstThread);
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
                          <div class="message">Loading threads…</div>
                      `}
                ${allGroups.length || !threads
                    ? nothing
                    : html`
                          <div class="message">
                              No projects yet. Add a folder to start a thread in it.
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
                <ul>
                    ${groups.map((group, groupIndex) => {
                        const repoFolderInfo = folderInfoByPath.get(group.repo.path);
                        /** A worktree root's changes show on each worktree's thread instead. */
                        const isRepoDirty =
                            !!repoFolderInfo &&
                            !repoFolderInfo.isWorktreeRoot &&
                            repoFolderInfo.git.dirty;
                        const isCollapsed = collapsedRepoPaths?.has(group.repo.path) ?? false;
                        const isDrafting =
                            draftRepoPath === group.repo.path &&
                            inputs.route.subPaths[0] === newThreadSubPath;
                        const folderDot =
                            isCollapsed && group.threads.length
                                ? getOrSetFromMap(folderDotByThreads, group.threads, () => {
                                      const threadWithDot = group.threads.find(
                                          ({status}) => sidebarStatusDisplays[status].folderDot,
                                      );
                                      return (
                                          threadWithDot &&
                                          sidebarStatusDisplays[threadWithDot.status].folderDot
                                      );
                                  })
                                : undefined;
                        const allThreads = allThreadsByRepo[group.repo.path] ?? group.threads;
                        /** Counted before search filtering. */
                        const threadCount = allThreads.length;
                        const isHidden = hiddenRepoPaths.has(group.repo.path);
                        const menuItems = state.openFolderMenuIndexes.includes(groupIndex)
                            ? renderMenuItemEntries([
                                  {
                                      content: 'New thread',
                                      async onClick() {
                                          await startDraft(group.repo.path);
                                      },
                                  },
                                  {
                                      content: 'Settings…',
                                      onClick() {
                                          inputs.context.openSettings(
                                              createSettingsTarget({
                                                  section: folderSettingsSection,
                                                  details: {
                                                      folder: group.repo.path,
                                                  },
                                              }),
                                          );
                                      },
                                  },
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
                                  {
                                      content: 'Remove folder',
                                      async onClick() {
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
                                                      await buildClient.call('archiveThread', {
                                                          threadId: thread.id,
                                                      });
                                                      removeThread(inputs.buildState, thread.id);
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
                              ])
                            : nothing;
                        return html`
                            <li class="project">
                                <${ViraCollapsibleWrapper.assign({
                                    expanded: !isCollapsed,
                                })}
                                    ${listen(
                                        ViraCollapsibleWrapper.events.expandChange,
                                        async (event) => {
                                            if (!group.threads.length) {
                                                return;
                                            }
                                            await setRepoCollapsed({
                                                repoPath: group.repo.path,
                                                isCollapsed: !event.detail,
                                            });
                                        },
                                    )}
                                >
                                    <${ViraMenuTrigger.assign({
                                        trigger: PopoverTrigger.ContextMenu,
                                        popoverAnchor: PopoverAnchor.Mouse,
                                        popoverOffset: sidebarContextMenuOffset,
                                    })}
                                        slot=${ViraCollapsibleWrapper.slotNames[
                                            'vira-collapsible-wrapper-header'
                                        ]}
                                        ${listen(ViraMenuTrigger.events.openChange, (event) => {
                                            if (
                                                event.target === event.currentTarget &&
                                                state.openFolderMenuIndexes.includes(groupIndex) !==
                                                    event.detail
                                            ) {
                                                updateState({
                                                    openFolderMenuIndexes: event.detail
                                                        ? [
                                                              ...state.openFolderMenuIndexes,
                                                              groupIndex,
                                                          ]
                                                        : state.openFolderMenuIndexes.filter(
                                                              (index) => index !== groupIndex,
                                                          ),
                                                });
                                            }
                                        })}
                                        ${listen('click', async (event) => {
                                            /**
                                             * The menu and the whole header sit inside the
                                             * collapsible header's button, which toggles on any
                                             * click that reaches it, so only a chevron click may.
                                             */
                                            const clickedClasses = event
                                                .composedPath()
                                                .flatMap((target) => {
                                                    return target instanceof HTMLElement
                                                        ? [
                                                              ...target.classList,
                                                          ]
                                                        : [];
                                                });
                                            if (clickedClasses.includes('chevron')) {
                                                return;
                                            }
                                            event.stopPropagation();
                                            if (clickedClasses.includes('project-header')) {
                                                await startDraft(group.repo.path);
                                            }
                                        })}
                                    >
                                        <div
                                            class=${classMap({
                                                'project-header': true,
                                                drafting: isDrafting,
                                            })}
                                            ${tooltip(group.repo.path)}
                                            ${listen('pointerdown', (event) => {
                                                const row = extractEventTarget(
                                                    event,
                                                    HTMLElement,
                                                ).closest('li');
                                                if (!row) {
                                                    return;
                                                }
                                                startManualDrag({
                                                    event,
                                                    row,
                                                    async onDrop(insertIndex) {
                                                        await updateSettings({
                                                            sidebarFolderOrder: moveInManualOrder({
                                                                order:
                                                                    inputs.context.folderData.value
                                                                        .snapshot?.settings
                                                                        .sidebarFolderOrder ?? [],
                                                                existing: allGroups.map(
                                                                    ({repo}) => repo.path,
                                                                ),
                                                                shown: groups.map(
                                                                    ({repo}) => repo.path,
                                                                ),
                                                                moved: group.repo.path,
                                                                insertIndex,
                                                            }),
                                                        });
                                                    },
                                                });
                                            })}
                                            data-sidebar-search-result
                                            slot=${ViraMenuTrigger.slotNames[
                                                'vira-menu-trigger-trigger'
                                            ]}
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
                                                          <span class="thread-count">
                                                              (${threadCount})
                                                          </span>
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
                                                ? html`
                                                      <span
                                                          class=${classMap({
                                                              chevron: true,
                                                              collapsed: isCollapsed,
                                                          })}
                                                      >
                                                          <${ViraIcon.assign({
                                                              icon: chevronIcon,
                                                          })}></${ViraIcon}>
                                                      </span>
                                                  `
                                                : nothing}
                                        </div>
                                        ${menuItems}
                                    </${ViraMenuTrigger}>
                                    <ul>
                                        ${group.threads.map((thread) => {
                                            const folderInfo =
                                                thread.cwd === group.repo.path
                                                    ? repoFolderInfo
                                                    : folderInfoByPath.get(thread.cwd);
                                            const companionSpinner =
                                                sideChatActivity.workingParentIds.has(thread.id)
                                                    ? sideChatSidebarStatus
                                                    : paneActivity.workingFolders.has(thread.cwd)
                                                      ? paneThreadSidebarStatus
                                                      : undefined;
                                            return html`
                                                <li
                                                    data-sidebar-search-result
                                                    ${listen('pointerdown', (event) => {
                                                        startManualDrag({
                                                            event,
                                                            row: extractEventTarget(
                                                                event,
                                                                HTMLLIElement,
                                                            ),
                                                            async onDrop(insertIndex) {
                                                                await updateSettings({
                                                                    sidebarThreadOrder:
                                                                        moveInManualOrder({
                                                                            order:
                                                                                inputs.context
                                                                                    .folderData
                                                                                    .value.snapshot
                                                                                    ?.settings
                                                                                    .sidebarThreadOrder ??
                                                                                [],
                                                                            existing:
                                                                                threadList.map(
                                                                                    ({id}) => id,
                                                                                ),
                                                                            shown: group.threads.map(
                                                                                ({id}) => id,
                                                                            ),
                                                                            moved: thread.id,
                                                                            insertIndex,
                                                                        }),
                                                                });
                                                            },
                                                        });
                                                    })}
                                                >
                                                    <${VirBuildThreadRow.assign({
                                                        thread,
                                                        folderInfo,
                                                        priorityTooltip: findPriorityTooltip({
                                                            thread,
                                                            folderInfo,
                                                            context: inputs.context,
                                                        }),
                                                        isActive: thread.id === activeThreadId,
                                                        isMarkedUnread:
                                                            inputs.buildState.markedUnreadThreadId
                                                                .value === thread.id,
                                                        isArchiving:
                                                            state.archivingThreadIds.includes(
                                                                thread.id,
                                                            ),
                                                        hasUnreadReply:
                                                            thread.hasUnreadReply ||
                                                            sideChatActivity.unreadParentIds.has(
                                                                thread.id,
                                                            ),
                                                        companionSpinner,
                                                        isCompanionAsking:
                                                            sideChatActivity.askingParentIds.has(
                                                                thread.id,
                                                            ) ||
                                                            paneActivity.askingFolders.has(
                                                                thread.cwd,
                                                            ),
                                                        mobileModal:
                                                            inputs.context.screenSize ===
                                                            ScreenSize.Mobile,
                                                    })}
                                                        ${listen(
                                                            VirBuildThreadRow.events.selected,
                                                            async () => {
                                                                await selectThread(thread);
                                                            },
                                                        )}
                                                        ${listen(
                                                            VirBuildThreadRow.events.renamed,
                                                            async (event) => {
                                                                await runAction(async () => {
                                                                    const renamed =
                                                                        await buildClient.call(
                                                                            'renameThread',
                                                                            {
                                                                                threadId: thread.id,
                                                                                title: event.detail,
                                                                            },
                                                                        );
                                                                    storeThread(
                                                                        inputs.buildState,
                                                                        renamed.thread,
                                                                    );
                                                                });
                                                            },
                                                        )}
                                                        ${listen(
                                                            VirBuildThreadRow.events
                                                                .priorityChanged,
                                                            async (event) => {
                                                                await runAction(async () => {
                                                                    const changed =
                                                                        await buildClient.call(
                                                                            'setThreadPriority',
                                                                            {
                                                                                threadId: thread.id,
                                                                                isPriority:
                                                                                    event.detail,
                                                                            },
                                                                        );
                                                                    storeThread(
                                                                        inputs.buildState,
                                                                        changed.thread,
                                                                    );
                                                                });
                                                            },
                                                        )}
                                                        ${listen(
                                                            VirBuildThreadRow.events.markedUnread,
                                                            async () => {
                                                                if (thread.id === activeThreadId) {
                                                                    inputs.buildState.markedUnreadThreadId.setValue(
                                                                        thread.id,
                                                                    );
                                                                }
                                                                await runAction(async () => {
                                                                    const changed =
                                                                        await buildClient.call(
                                                                            'markThreadUnread',
                                                                            {
                                                                                threadId: thread.id,
                                                                            },
                                                                        );
                                                                    storeThread(
                                                                        inputs.buildState,
                                                                        changed.thread,
                                                                    );
                                                                });
                                                            },
                                                        )}
                                                        ${listen(
                                                            VirBuildThreadRow.events.watchChanged,
                                                            async (event) => {
                                                                await runAction(async () => {
                                                                    await reviewClient.call(
                                                                        'setWatchMode',
                                                                        {
                                                                            folder: thread.cwd,
                                                                            isEnabled: event.detail,
                                                                        },
                                                                    );
                                                                });
                                                            },
                                                        )}
                                                        ${listen(
                                                            VirBuildThreadRow.events.archived,
                                                            async () => {
                                                                await archiveThread(thread);
                                                            },
                                                        )}
                                                        ${listen(
                                                            VirBuildThreadRow.events
                                                                .settingsReviewOpened,
                                                            () => {
                                                                updateState({
                                                                    settingsModalFolder: thread.cwd,
                                                                });
                                                            },
                                                        )}
                                                    ></${VirBuildThreadRow}>
                                                </li>
                                            `;
                                        })}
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
                                        aria-label=${`New thread in ${group.repo.name}`}
                                        ${tooltip(`New thread in ${group.repo.name}`)}
                                        ${listen('click', async () => {
                                            await startDraft(group.repo.path);
                                        })}
                                    >
                                        <${ViraIcon.assign({
                                            icon: newThreadIcon,
                                        })}></${ViraIcon}>
                                    </button>
                                </span>
                            </li>
                        `;
                    })}
                </ul>
            </div>
            ${state.dropLineTop == undefined
                ? nothing
                : html`
                      <div
                          class="drop-line"
                          style=${css`
                              top: ${state.dropLineTop}px;
                          `}
                      ></div>
                  `}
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
                              async (event) => {
                                  updateState({
                                      archivedThreadsModal: undefined,
                                  });
                                  storeThread(inputs.buildState, event.detail);
                                  await selectThread(event.detail);
                              },
                          )}
                      ></${VirBuildArchivedThreadsModal}>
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
