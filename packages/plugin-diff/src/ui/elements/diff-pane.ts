import {
    diffPaneId,
    diffTabStateShape,
    DiffView,
    filesPaneId,
    filesTabStateShape,
    PaneKind,
    toAncestorPaths,
    type DiffTabState,
    type FilesTabState,
} from '@agent-storm/common';
import {
    addTab,
    createTabId,
    DefaultTabPosition,
    findExtensionRun,
    findShownTabIdOfKind,
    findTabGroupId,
    PaneMounting,
    resolveTabState,
    selectTab,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
    type TabLayout,
} from '@agent-storm/core/frontend';
import {isReviewFolder, reviewExtension} from '@agent-storm/plugin-review';
import {check} from '@augment-vir/assert';
import {getEnumValues, removeDuplicates} from '@augment-vir/common';
import {html, listen} from 'element-vir';
import {createSizedIcon, LucideFileDiffIcon, ViraDropdown} from 'vira';
import {type RenderDiffCodeView} from '../../util/diff-code-view.js';
import {resolveDiffView} from '../../util/diff-view.js';
import {VirDiffFileHeader} from './vir-diff-file-header.element.js';
import {VirPaneDiff} from './vir-pane-diff.element.js';

const diffViewLabels: Readonly<Record<DiffView, string>> = {
    [DiffView.Source]: 'Source',
    [DiffView.ManualReview]: 'Manual review',
    [DiffView.PullRequest]: 'Full pull request',
};

/**
 * A review folder's own working tree is the manual review, so its picker drops the separate
 * Build-folder ManualReview copy and labels its working tree accordingly.
 */
const reviewDiffViewOptions: ReadonlyArray<
    Readonly<{
        view: DiffView;
        label: string;
    }>
> = [
    {
        view: DiffView.Source,
        label: diffViewLabels[DiffView.ManualReview],
    },
    {
        view: DiffView.PullRequest,
        label: diffViewLabels[DiffView.PullRequest],
    },
];

/**
 * Opens `path` in the Files tab `filesTabId`, expanding its folders in the tree, or in a new Files
 * tab in `groupId` when the layout doesn't hold that tab.
 */
function showFileInFilesTab(
    layout: Readonly<TabLayout>,
    {
        path,
        filesTabId,
        groupId,
    }: Readonly<{
        path: string;
        filesTabId: string | undefined;
        groupId: string | undefined;
    }>,
) {
    const filesTab = filesTabId ? layout.tabs[filesTabId] : undefined;
    if (!filesTab) {
        return addTab(layout, {
            tab: {
                id: createTabId(filesPaneId),
                kind: filesPaneId,
                state: {
                    openPath: path,
                    expandedPaths: toAncestorPaths(path),
                } satisfies Partial<FilesTabState>,
            },
            groupId,
        });
    }
    const {expandedPaths} = resolveTabState({
        tabStateShape: filesTabStateShape,
        tabState: filesTab.state,
    });
    return selectTab(
        updateTabState(layout, {
            tabId: filesTab.id,
            state: {
                openPath: path,
                expandedPaths: removeDuplicates([
                    ...expandedPaths,
                    ...toAncestorPaths(path),
                ]),
            } satisfies Partial<FilesTabState>,
        }),
        filesTab.id,
    );
}

function renderDiff(
    params: PaneRenderParams<typeof diffTabStateShape>,
    renderCodeView: RenderDiffCodeView | undefined,
) {
    const paneReview = findExtensionRun(params, reviewExtension);
    const info = params.context.folderData.value.folderInfo.get(params.folder);
    const isReview = isReviewFolder(params);
    const pullRequestBaseBranch =
        (isReview ? paneReview.value.pullRequest?.baseBranchName : info?.prBaseBranch) || undefined;
    const pullRequestHeadBranch = isReview
        ? paneReview.value.pullRequest?.branchName || undefined
        : undefined;
    const diff = resolveDiffView({
        chosen: params.tabState.diffView,
        hasChanges: isReview || !!info?.git.dirty,
        reviewCopyFolder: paneReview.value.reviewCopyFolder,
        review: paneReview.value.review,
        isManualReviewStarting: paneReview.value.isManualReviewStarting,
        hasPullRequest: !!pullRequestBaseBranch,
    });
    if (paneReview.value.isManualReviewStarting && diff.isAvailable[DiffView.ManualReview]) {
        paneReview.setManualReviewStarting(false);
    }
    const isViewSelectable: Readonly<Record<DiffView, boolean>> = {
        [DiffView.Source]: diff.isAvailable[DiffView.Source],
        [DiffView.ManualReview]: diff.isManualReviewSelectable,
        [DiffView.PullRequest]: diff.isAvailable[DiffView.PullRequest],
    };
    const pickerOptions = (
        isReview
            ? reviewDiffViewOptions
            : getEnumValues(DiffView).map((view) => {
                  return {
                      view,
                      label: diffViewLabels[view],
                  };
              })
    ).map(({view, label}) => {
        return {
            value: view,
            label,
            disabled: !isViewSelectable[view],
        };
    });

    return html`
        <${VirPaneDiff.assign({
            folder: params.folder,
            isShown: params.isDisplayed && params.isActive,
            diffView: diff.diffView,
            diffSelections: params.tabState.diffSelections,
            paneReview,
            isReviewCopyReady: diff.isAvailable[DiffView.ManualReview],
            isReviewFolder: isReview,
            screenSize: params.context.screenSize,
            renderCodeView,
            pullRequestBaseBranch,
            pullRequestHeadBranch,
            sourcePicker: html`
                <${ViraDropdown.assign({
                    options: pickerOptions,
                    selected: [
                        diff.diffView,
                    ],
                })}
                    ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                        const view = event.detail[0];
                        if (check.isEnumValue(view, DiffView)) {
                            params.writeLayout((current) => {
                                return updateTabState(current, {
                                    tabId: params.tabId,
                                    state: {
                                        diffView: view,
                                    } satisfies Partial<DiffTabState>,
                                });
                            });
                            paneReview.setManualReviewStarting(false);
                        }
                    })}
                ></${ViraDropdown}>
            `,
        })}
            ${listen(VirDiffFileHeader.events.openFile, (event) => {
                const filesPane = params.context.panes.find((pane) => pane.id === filesPaneId);
                /** A tab whose pane isn't loaded stays in the saved layout as a broken tab. */
                if (!filesPane) {
                    return;
                }
                const filesTabId = findShownTabIdOfKind(params.layout, filesPaneId);
                const filesTabState =
                    filesTabId &&
                    resolveTabState({
                        tabStateShape: filesTabStateShape,
                        tabState: params.layout.tabs[filesTabId]?.state,
                    });
                if (
                    filesTabId &&
                    filesTabState &&
                    filesTabState.openPath !== event.detail &&
                    filesPane.confirmClose?.({
                        tabId: filesTabId,
                        tabState: filesTabState,
                        context: params.context,
                    }) === false
                ) {
                    return;
                }
                params.writeLayout((current) => {
                    return showFileInFilesTab(current, {
                        path: event.detail,
                        filesTabId,
                        groupId: findTabGroupId(current, params.tabId),
                    });
                });
            })}
            ${listen(VirPaneDiff.events.diffSelectionChange, (event) => {
                params.writeLayout((current) => {
                    const {diffSelections} = resolveTabState({
                        tabStateShape: diffTabStateShape,
                        tabState: current.tabs[params.tabId]?.state,
                    });
                    return updateTabState(current, {
                        tabId: params.tabId,
                        state: {
                            diffSelections: {
                                ...diffSelections,
                                [event.detail.diffView]: {
                                    ...diffSelections[event.detail.diffView],
                                    ...event.detail.selection,
                                },
                            },
                        } satisfies Partial<DiffTabState>,
                    });
                });
            })}
        ></${VirPaneDiff}>
    `;
}

/**
 * A tab showing the folder's changes, or its manual review's. Another plugin defines its own Diff
 * tab with this, drawing the open file's diff its own way.
 */
export function defineDiffPane({
    id,
    label,
    renderCodeView,
    defaultPlacement,
}: Readonly<{
    id: string;
    label: string;
    /** Draws the open file's diff instead of the built-in CodeMirror view. */
    renderCodeView?: RenderDiffCodeView | undefined;
    /** Omitted for a pane that opens only from the new-tab menu. */
    defaultPlacement?: PaneDefinition<typeof diffTabStateShape>['defaultPlacement'] | undefined;
}>): PaneDefinition<typeof diffTabStateShape> {
    return {
        id,
        tabStateShape: diffTabStateShape,
        label() {
            return label;
        },
        newTabEntries() {
            return [
                {
                    label,
                    state: undefined,
                },
            ];
        },
        icon: createSizedIcon(LucideFileDiffIcon, 14),
        /** The diff costs nothing while hidden (no socket, no subprocess). */
        mounting: PaneMounting.OnceDisplayed,
        isAvailable() {
            return true;
        },
        defaultPlacement,
        render(params) {
            return renderDiff(params, renderCodeView);
        },
    };
}

export const diffPane = defineDiffPane({
    id: diffPaneId,
    label: 'Diff',
    defaultPlacement() {
        return {
            group: PaneKind.Shell,
            position: DefaultTabPosition.End,
        };
    },
});
