import {
    diffPaneId,
    diffTabStateShape,
    DiffView,
    PaneKind,
    type DiffTabState,
} from '@agent-storm/common';
import {
    DefaultTabPosition,
    findExtensionRun,
    PaneMounting,
    resolveTabState,
    updateTabState,
    type PaneDefinition,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {isReviewFolder, reviewExtension} from '@agent-storm/plugin-review';
import {check} from '@augment-vir/assert';
import {getEnumValues} from '@augment-vir/common';
import {html, listen} from 'element-vir';
import {createSizedIcon, LucideFileDiffIcon, ViraDropdown} from 'vira';
import {type RenderDiffCodeView} from '../../util/diff-code-view.js';
import {resolveDiffView} from '../../util/diff-view.js';
import {VirPaneDiff} from './vir-pane-diff.element.js';

const diffViewLabels: Readonly<Record<DiffView, string>> = {
    [DiffView.Source]: 'Source',
    [DiffView.ManualReview]: 'Manual review',
    [DiffView.PullRequest]: 'Full pull request',
};

function renderDiff(
    params: PaneRenderParams<typeof diffTabStateShape>,
    renderCodeView: RenderDiffCodeView | undefined,
) {
    const paneReview = findExtensionRun(params, reviewExtension);
    const info = params.context.folderData.value.folderInfo.get(params.folder);
    const diff = resolveDiffView({
        chosen: params.tabState.diffView,
        hasChanges: !!info?.git.dirty,
        reviewCopyFolder: paneReview.value.reviewCopyFolder,
        review: paneReview.value.review,
        isManualReviewStarting: paneReview.value.isManualReviewStarting,
        hasPullRequest: !!info?.prBaseBranch,
    });
    if (paneReview.value.isManualReviewStarting && diff.isAvailable[DiffView.ManualReview]) {
        paneReview.setManualReviewStarting(false);
    }
    const isViewSelectable: Readonly<Record<DiffView, boolean>> = {
        [DiffView.Source]: diff.isAvailable[DiffView.Source],
        [DiffView.ManualReview]: diff.isManualReviewSelectable,
        [DiffView.PullRequest]: diff.isAvailable[DiffView.PullRequest],
    };
    const isReview = isReviewFolder(params);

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
            pullRequestBaseBranch: info?.prBaseBranch || undefined,
            /** A review folder's own checkout is the manual review, with no other diff to pick. */
            sourcePicker: isReview
                ? undefined
                : html`
                      <${ViraDropdown.assign({
                          options: getEnumValues(DiffView).map((view) => {
                              return {
                                  value: view,
                                  label: diffViewLabels[view],
                                  disabled: !isViewSelectable[view],
                              };
                          }),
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
