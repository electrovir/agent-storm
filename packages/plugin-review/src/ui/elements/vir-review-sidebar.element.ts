import {type ReviewQueuePr} from '@agent-storm/common';
import {
    createSettingsTarget,
    defineAppElement,
    restartFolderPanes,
    VirSidebarOptionsMenu,
    VirSidebarRepoHeader,
    VirSidebarSearch,
    type PaneRestartedEvent,
    type SettingsTarget,
} from '@agent-storm/core/frontend';
import {extractErrorMessage, getOrSetFromMap} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {css, defineElementEvent, html, listen, nothing, repeat} from 'element-vir';
import {ViraCollapsibleCard, viraThemeByKeys, type ViraThemeClient} from 'vira';
import {
    getHiddenPullRequestKeys,
    groupPullRequestsByHidden,
    PrQueueKind,
    pullRequestRouteKey,
} from '../../util/pr-queues.js';
import {type ReviewedRepo} from '../../util/pr-reviews.js';
import {reviewClient} from '../../util/review-client.js';
import {reviewMemory} from '../../util/review-memory.js';
import {reviewSettingsSection} from './review-settings-section.js';
import {
    combineReviewedPullRequests,
    filterPullRequestsBySearch,
    groupByRepo,
    prQueueTabs,
    type ReviewSidebarQueues,
} from './review-sidebar-display.js';
import {VirReviewSidebarHeader} from './vir-review-sidebar-header.element.js';
import {VirReviewSidebarRow} from './vir-review-sidebar-row.element.js';

/** Spares each render from rebuilding the branch name set while the shown PR list is unchanged. */
const shownBranchNamesByPullRequests = new WeakMap<
    ReadonlyArray<ReviewQueuePr>,
    ReadonlySet<ReviewQueuePr['branchName']> | undefined
>();

/**
 * The Review tab's sidebar: on the Remote tab every open PR waiting on the `gh` account's review,
 * assigned to it, or opened by it that the Build tab hasn't checked out, or on the Local tab the
 * assigned and opened ones it has, grouped under its repo.
 */
export const VirReviewSidebar = defineAppElement<{
    /** {@link pullRequestRouteKey} of the selected PR. */
    activePullRequest: string | undefined;
    /** Undefined until the frontend state loads. */
    queues: ReviewSidebarQueues | undefined;
    /** Picking a list tab only emits `queueSelected`; the parent feeds the pick back in here. */
    selectedQueue?: PrQueueKind | undefined;
    /** Shows only this list, with its label in place of the list tabs. */
    fixedQueue?: PrQueueKind | undefined;
    hideBorder?: boolean | undefined;
    mobileModal?: boolean | undefined;
    themeClient: Readonly<ViraThemeClient>;
}>()({
    tagName: 'vir-review-sidebar',
    events: {
        pullRequestActivated: defineElementEvent<ReviewQueuePr>(),
        queueSelected: defineElementEvent<PrQueueKind>(),
        /** Emitted after a pane restart succeeds so the mounted terminal can reconnect. */
        paneRestarted: defineElementEvent<PaneRestartedEvent>(),
        /** The parent owns the Settings modal's open state. */
        settingsRequested: defineElementEvent<SettingsTarget>(),
    },
    state() {
        return {
            isReviewedExpanded: false,
            actionError: undefined as string | undefined,
            searchQuery: '',
            openMenuRepo: undefined as string | undefined,
            hiddenPullRequests: reviewMemory.hiddenPullRequests.read(),
            removeHiddenListener: undefined as (() => void) | undefined,
        };
    },
    init({updateState}) {
        updateState({
            removeHiddenListener: reviewMemory.hiddenPullRequests.subscribe(
                (hiddenPullRequests) => {
                    updateState({
                        hiddenPullRequests,
                    });
                },
            ),
        });
    },
    cleanup({state}) {
        state.removeHiddenListener?.();
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            height: 100%;
            font-size: 12px;
            border-right: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        :host([data-hide-border]) {
            border-right: none;
        }

        :host([data-mobile-modal]) {
            width: 100%;
            font-size: 15px;
        }

        .list {
            flex-grow: 1;
            min-height: 0;
            overflow-y: auto;
            overflow-x: hidden;
            padding: 4px 0 32px;
            font-size: 13px;
            font-weight: 300;
            letter-spacing: 0.01em;
        }

        .count {
            font-weight: 400;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .error {
            padding: 8px 5px;
            ${colorCss(viraThemeByKeys.red['behind-bg'].body)};
            border-bottom: 1px solid ${viraThemeByKeys.red['behind-bg'].decoration.background.value};
            white-space: pre-wrap;
        }

        .reviewed {
            ${ViraCollapsibleCard.cssVars['vira-collapsible-card-content-gap'].name}: 0;
            margin-top: 8px;
            border-top: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        .reviewed-header {
            padding: 6px 5px 2px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .empty {
            padding: 16px 10px;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            text-align: center;
        }

        :host([data-mobile-modal]) .list {
            font-size: 16px;
        }
    `,
    render({inputs, state, updateState, host, dispatch, events}) {
        if (inputs.hideBorder) {
            host.setAttribute('data-hide-border', '');
        } else {
            host.removeAttribute('data-hide-border');
        }
        if (inputs.mobileModal) {
            host.setAttribute('data-mobile-modal', '');
        } else {
            host.removeAttribute('data-mobile-modal');
        }

        const selectedQueue = inputs.fixedQueue || inputs.selectedQueue || PrQueueKind.Review;
        const shownQueue = inputs.queues?.[selectedQueue];
        const hasLoadedQueue = !!shownQueue?.queue?.updatedAt;
        function activatePullRequest(pr: Readonly<ReviewQueuePr>) {
            dispatch(
                new events.pullRequestActivated({
                    detail: pr,
                }),
            );
        }
        const isSearching = !!state.searchQuery.trim();
        const hiddenKeys = getHiddenPullRequestKeys(state.hiddenPullRequests);
        function toggleHidden(pr: Readonly<ReviewQueuePr>) {
            const key = pullRequestRouteKey(pr);
            reviewMemory.hiddenPullRequests.write(
                state.hiddenPullRequests.includes(key)
                    ? state.hiddenPullRequests.filter((hiddenKey) => hiddenKey !== key)
                    : [
                          ...state.hiddenPullRequests,
                          key,
                      ],
            );
        }
        const queuedPullRequests = shownQueue?.queue?.pullRequests || [];
        const queuedByHidden = hiddenKeys
            ? groupPullRequestsByHidden(queuedPullRequests, hiddenKeys)
            : undefined;
        const pullRequests = filterPullRequestsBySearch(
            queuedByHidden ? queuedByHidden.get(false) || [] : queuedPullRequests,
            state.searchQuery,
        );
        const reviewedPullRequests = filterPullRequestsBySearch(
            combineReviewedPullRequests({
                reviewed:
                    selectedQueue === PrQueueKind.Review
                        ? shownQueue?.queue?.reviewedPullRequests
                        : undefined,
                hidden: queuedByHidden?.get(true),
            }),
            state.searchQuery,
        );
        const pullRequestGroups =
            pullRequests.length && (hasLoadedQueue || isSearching)
                ? groupByRepo(pullRequests)
                : undefined;
        const reviewedPullRequestGroups =
            reviewedPullRequests.length && (hasLoadedQueue || (isSearching && !pullRequestGroups))
                ? groupByRepo(reviewedPullRequests)
                : undefined;
        /** Enter opens the top row as rendered, so it follows the repo grouping. */
        const firstSearchResult = isSearching
            ? pullRequestGroups?.[0]?.pullRequests[0] ||
              reviewedPullRequestGroups?.[0]?.pullRequests[0]
            : undefined;

        const errorMessage = state.actionError || shownQueue?.loadError || shownQueue?.queue?.error;

        function openInitCmdSettings(repo: Readonly<ReviewedRepo> | undefined) {
            dispatch(
                new events.settingsRequested({
                    detail: createSettingsTarget({
                        section: reviewSettingsSection,
                        details: repo && {
                            owner: repo.owner,
                            repoName: repo.repoName,
                        },
                    }),
                }),
            );
        }

        async function restartPullRequestPanes(pr: Readonly<ReviewQueuePr>) {
            updateState({
                actionError: undefined,
            });
            function onError(error: unknown) {
                updateState({
                    actionError: extractErrorMessage(error),
                });
            }
            try {
                const reviewFolder = await reviewClient.call('resolveReviewFolder', {
                    owner: pr.owner,
                    repoName: pr.repoName,
                    number: pr.number,
                    createFolder: false,
                });
                await restartFolderPanes({
                    folder: reviewFolder.folder,
                    emitPaneRestarted(detail) {
                        dispatch(
                            new events.paneRestarted({
                                detail,
                            }),
                        );
                    },
                    onError,
                });
            } catch (error: unknown) {
                onError(error);
            }
        }

        function renderRepoGroups(groups: Readonly<ReturnType<typeof groupByRepo>>) {
            return repeat(
                groups,
                (group) => group.repo,
                (group) => {
                    const shownBranchNames = getOrSetFromMap(
                        shownBranchNamesByPullRequests,
                        group.pullRequests,
                        () => {
                            if (!group.pullRequests.some(({chainDepth}) => chainDepth)) {
                                return undefined;
                            }
                            const branchNames = new Set<ReviewQueuePr['branchName']>();
                            group.pullRequests.forEach(({branchName}) => {
                                branchNames.add(branchName);
                            });
                            return branchNames;
                        },
                    );
                    return html`
                        <${VirSidebarRepoHeader.assign({
                            name: group.repo,
                            count: group.pullRequests.length,
                            isMenuOpen: state.openMenuRepo === group.repo,
                            mobileModal: inputs.mobileModal,
                            menuEntries: [
                                {
                                    content: 'Settings…',
                                    onClick() {
                                        openInitCmdSettings(group);
                                    },
                                },
                            ],
                        })}
                            ${listen(VirSidebarRepoHeader.events.menuOpenChange, (event) => {
                                updateState({
                                    openMenuRepo: event.detail ? group.repo : undefined,
                                });
                            })}
                        ></${VirSidebarRepoHeader}>
                        ${repeat(group.pullRequests, pullRequestRouteKey, (pr) => {
                            const routeKey = pullRequestRouteKey(pr);
                            /**
                             * The server stacks PRs across the whole queue, so a parent can be
                             * filtered out of the shown list.
                             */
                            return html`
                                <${VirReviewSidebarRow.assign({
                                    pr,
                                    queueKind: selectedQueue,
                                    isActive: routeKey === inputs.activePullRequest,
                                    isUnderParent:
                                        !!pr.chainDepth &&
                                        !!shownBranchNames?.has(pr.baseBranchName),
                                    isHidden: !!hiddenKeys?.has(routeKey),
                                    mobileModal: inputs.mobileModal,
                                })}
                                    data-sidebar-search-result
                                    ${listen(VirReviewSidebarRow.events.rowClicked, (event) => {
                                        activatePullRequest(event.detail);
                                    })}
                                    ${listen(
                                        VirReviewSidebarRow.events.restartPanesRequested,
                                        async (event) => {
                                            await restartPullRequestPanes(event.detail);
                                        },
                                    )}
                                    ${listen(VirReviewSidebarRow.events.hiddenToggled, (event) => {
                                        toggleHidden(event.detail);
                                    })}
                                ></${VirReviewSidebarRow}>
                            `;
                        })}
                    `;
                },
            );
        }

        const listContents = hasLoadedQueue
            ? html`
                  ${pullRequestGroups
                      ? renderRepoGroups(pullRequestGroups)
                      : html`
                            <div class="empty">
                                ${isSearching
                                    ? 'No matching pull requests.'
                                    : prQueueTabs[selectedQueue].emptyMessage}
                            </div>
                        `}
                  ${reviewedPullRequestGroups
                      ? html`
                            <${ViraCollapsibleCard.assign({
                                rawCollapsible: true,
                                /** A match hidden in a collapsed section reads as no match. */
                                startExpanded: state.isReviewedExpanded || isSearching,
                            })}
                                class="reviewed"
                                ${listen(ViraCollapsibleCard.events.expandToggle, (event) => {
                                    updateState({
                                        isReviewedExpanded: event.detail,
                                    });
                                })}
                            >
                                <div
                                    class="reviewed-header"
                                    slot=${ViraCollapsibleCard.slotNames[
                                        'vira-collapsible-card-header'
                                    ]}
                                >
                                    Already reviewed
                                    <span class="count">(${reviewedPullRequests.length})</span>
                                </div>
                                ${renderRepoGroups(reviewedPullRequestGroups)}
                            </${ViraCollapsibleCard}>
                        `
                      : nothing}
              `
            : errorMessage
              ? nothing
              : html`
                    <div class="empty">Loading…</div>
                `;

        return html`
            <${VirReviewSidebarHeader.assign({
                queues: inputs.queues,
                selectedQueue,
                fixedQueue: inputs.fixedQueue,
                mobileModal: inputs.mobileModal,
                searchQuery: state.searchQuery,
                hasSearchResult: !!firstSearchResult,
                themeClient: inputs.themeClient,
            })}
                ${listen(VirSidebarSearch.events.searchQueryChange, (event) => {
                    updateState({
                        searchQuery: event.detail,
                    });
                })}
                ${listen(VirSidebarSearch.events.searchSubmit, () => {
                    if (firstSearchResult) {
                        activatePullRequest(firstSearchResult);
                    }
                })}
                ${listen(VirReviewSidebarHeader.events.queueSelected, (event) => {
                    event.stopImmediatePropagation();
                    dispatch(
                        new events.queueSelected({
                            detail: event.detail,
                        }),
                    );
                })}
                ${listen(VirSidebarOptionsMenu.events.settingsRequest, () => {
                    openInitCmdSettings(undefined);
                })}
            ></${VirReviewSidebarHeader}>
            ${errorMessage
                ? html`
                      <div class="error">${errorMessage}</div>
                  `
                : nothing}
            <div class="list">${listContents}</div>
        `;
    },
});
