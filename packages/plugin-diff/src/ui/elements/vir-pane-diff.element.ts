import {
    DiffView,
    ManualReviewStatus,
    ManualReviewVerdict,
    type DiffSelection,
    type DiffTabState,
} from '@agent-storm/common';
import {
    defineAppElement,
    spinAnimationCss,
    spinKeyframesCss,
    type ScreenSize,
} from '@agent-storm/core/frontend';
import {
    ManualReviewAction,
    canPostVerdict,
    isReviewBusy,
    type PaneReviewObservable,
} from '@agent-storm/plugin-review';
import {
    css,
    defineElementEvent,
    html,
    keyed,
    listen,
    nothing,
    type HtmlInterpolation,
} from 'element-vir';
import {
    LucideLoaderIcon,
    ViraButton,
    ViraColorVariant,
    ViraIcon,
    ViraSize,
    createSizedIcon,
    viraThemeByKeys,
} from 'vira';
import {type RenderDiffCodeView} from '../../util/diff-code-view.js';
import {VirDiffPane} from './vir-diff-pane.element.js';
import {diffPlaceholderStyles} from './vir-diff-whole-file.element.js';

const loaderIcon = createSizedIcon(LucideLoaderIcon, 24);

/**
 * A pane group's Diff tab: the folder's own diff and, for a Build folder, its manual review copy's
 * diff. Lays its panes over the pane group's body, so it stays mounted while another tab shows.
 */
export const VirPaneDiff = defineAppElement<{
    folder: string;
    /** Whether the pane group is active and on its Diff tab. */
    isShown: boolean;
    diffView: DiffView;
    diffSelections: Readonly<DiffTabState['diffSelections']>;
    /** Its review copy is mounted once the skill has made one, even while it can't be shown. */
    paneReview: PaneReviewObservable;
    isReviewCopyReady: boolean;
    /** A review folder's own diff carries the verdict buttons and accepts comments. */
    isReviewFolder: boolean;
    screenSize: ScreenSize;
    /** Draws the open file's diff instead of the built-in CodeMirror view. */
    renderCodeView?: RenderDiffCodeView | undefined;
    /** Picks which diff shows. Kept reachable while the manual review is starting. */
    sourcePicker?: HtmlInterpolation | undefined;
    /** The branch the folder's PR merges into, which mounts the pull request diff. */
    pullRequestBaseBranch: string | undefined;
    /** The PR's own branch when `HEAD` isn't on it, such as in a review folder. */
    pullRequestHeadBranch?: string | undefined;
}>()({
    tagName: 'vir-pane-diff',
    events: {
        /** One checkout's list changed what it has open, with only the changed value set. */
        diffSelectionChange: defineElementEvent<{
            diffView: DiffView;
            selection: DiffSelection;
        }>(),
    },
    styles: css`
        :host {
            display: contents;
        }

        .diff-pane {
            position: absolute;
            inset: 0;
            display: flex;
            flex-direction: row;
            overflow: hidden;
        }

        .diff-pane[data-hidden] {
            /*
             * Keep the hidden side mounted so its scroll position survives a tab switch. Hiding by
             * visibility preserves it, and killing pointer events makes the hidden side inert to
             * clicks.
             */
            visibility: hidden;
            pointer-events: none;
        }

        .starting-pane {
            flex-direction: column;
            font-size: 13px;

            & .placeholder ${ViraIcon} {
                ${spinAnimationCss}
            }
        }

        .starting-toolbar {
            display: flex;
            align-items: center;
            justify-content: flex-end;
            flex-grow: 0;
            flex-shrink: 0;
            padding: 6px 8px;
            border-bottom: 1px solid
                ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        ${spinKeyframesCss}

        ${diffPlaceholderStyles}
    `,
    render({inputs, dispatch, events}) {
        const isVerdictAllowed = canPostVerdict(inputs.paneReview.value);
        const {review, reviewCopyFolder} = inputs.paneReview.value;
        /**
         * `manual-review` fails a start when it finds staged changes it didn't stage itself, so the
         * diff's stage buttons can't be reachable until the start finishes.
         */
        const isReviewStarting = review?.status === ManualReviewStatus.Started && review.isPending;
        const isSourceChosen = inputs.isShown && inputs.diffView === DiffView.Source;
        const isSourceShown = isSourceChosen && !(inputs.isReviewFolder && isReviewStarting);
        const isManualReviewChosen = inputs.isShown && inputs.diffView === DiffView.ManualReview;
        const isReviewCopyShown =
            isManualReviewChosen && inputs.isReviewCopyReady && !isReviewStarting;
        const isPullRequestShown = inputs.isShown && inputs.diffView === DiffView.PullRequest;
        const verdictButtons = (
            [
                {
                    text: 'Approve',
                    color: ViraColorVariant.Positive,
                    verdict: ManualReviewVerdict.Approve,
                },
                {
                    text: 'Request Changes',
                    color: ViraColorVariant.Danger,
                    verdict: ManualReviewVerdict.RequestChanges,
                },
            ] as const
        ).map(({text, color, verdict}) => {
            return html`
                <${ViraButton.assign({
                    text,
                    color,
                    buttonSize: ViraSize.Small,
                    isDisabled: !isVerdictAllowed,
                })}
                    ${listen('click', async () => {
                        if (isVerdictAllowed) {
                            await inputs.paneReview.requestVerdict(verdict);
                        }
                    })}
                ></${ViraButton}>
            `;
        });
        const staleFileCount = inputs.paneReview.value.staleReviewFiles.length;
        const isUpdateDisabled = isReviewBusy(inputs.paneReview.value);
        const staleBanner = staleFileCount
            ? html`
                  <span>
                      This manual review is stale: it shows ${staleFileCount}
                      ${staleFileCount === 1 ? 'file' : 'files'} this PR doesn't change. Update
                      brings it up to date with the PR.
                  </span>
                  <${ViraButton.assign({
                      text: 'Update',
                      buttonSize: ViraSize.Small,
                      isDisabled: isUpdateDisabled,
                  })}
                      ${listen('click', async () => {
                          if (!isUpdateDisabled) {
                              await inputs.paneReview.runManualReview(ManualReviewAction.Start);
                          }
                      })}
                  ></${ViraButton}>
              `
            : undefined;

        return html`
            <div class="diff-pane" ?data-hidden=${!isSourceShown}>
                <${VirDiffPane.assign({
                    folder: inputs.folder,
                    active: isSourceShown,
                    screenSize: inputs.screenSize,
                    renderCodeView: inputs.renderCodeView,
                    sidebarHeader: inputs.isReviewFolder ? verdictButtons : undefined,
                    banner: inputs.isReviewFolder ? staleBanner : undefined,
                    toolbarTrailing: inputs.sourcePicker,
                    enableComments: inputs.isReviewFolder,
                    savedSelection: inputs.diffSelections[DiffView.Source],
                })}
                    ${listen(VirDiffPane.events.selectionChange, (event) => {
                        dispatch(
                            new events.diffSelectionChange({
                                detail: {
                                    diffView: DiffView.Source,
                                    selection: event.detail,
                                },
                            }),
                        );
                    })}
                ></${VirDiffPane}>
            </div>
            ${inputs.pullRequestBaseBranch
                ? keyed(
                      JSON.stringify([
                          inputs.folder,
                          inputs.pullRequestBaseBranch,
                          inputs.pullRequestHeadBranch,
                      ]),
                      html`
                          <div class="diff-pane" ?data-hidden=${!isPullRequestShown}>
                              <${VirDiffPane.assign({
                                  folder: inputs.folder,
                                  active: isPullRequestShown,
                                  screenSize: inputs.screenSize,
                                  renderCodeView: inputs.renderCodeView,
                                  sidebarHeader: inputs.isReviewFolder ? verdictButtons : undefined,
                                  toolbarTrailing: inputs.sourcePicker,
                                  enableComments: inputs.isReviewFolder,
                                  savedSelection: inputs.diffSelections[DiffView.PullRequest],
                                  pullRequestBaseBranch: inputs.pullRequestBaseBranch,
                                  pullRequestHeadBranch: inputs.pullRequestHeadBranch,
                              })}
                                  ${listen(VirDiffPane.events.selectionChange, (event) => {
                                      dispatch(
                                          new events.diffSelectionChange({
                                              detail: {
                                                  diffView: DiffView.PullRequest,
                                                  selection: event.detail,
                                              },
                                          }),
                                      );
                                  })}
                              ></${VirDiffPane}>
                          </div>
                      `,
                  )
                : nothing}
            ${reviewCopyFolder
                ? html`
                      <div class="diff-pane" ?data-hidden=${!isReviewCopyShown}>
                          <${VirDiffPane.assign({
                              folder: reviewCopyFolder,
                              active: isReviewCopyShown,
                              screenSize: inputs.screenSize,
                              renderCodeView: inputs.renderCodeView,
                              sidebarHeader: verdictButtons,
                              banner: staleBanner,
                              toolbarTrailing: inputs.sourcePicker,
                              enableComments: true,
                              savedSelection: inputs.diffSelections[DiffView.ManualReview],
                          })}
                              ${listen(VirDiffPane.events.selectionChange, (event) => {
                                  dispatch(
                                      new events.diffSelectionChange({
                                          detail: {
                                              diffView: DiffView.ManualReview,
                                              selection: event.detail,
                                          },
                                      }),
                                  );
                              })}
                          ></${VirDiffPane}>
                      </div>
                  `
                : nothing}
            ${(isSourceChosen && !isSourceShown) || (isManualReviewChosen && !isReviewCopyShown)
                ? html`
                      <div class="diff-pane starting-pane">
                          ${inputs.sourcePicker
                              ? html`
                                    <div class="starting-toolbar">${inputs.sourcePicker}</div>
                                `
                              : nothing}
                          <div class="placeholder">
                              <${ViraIcon.assign({
                                  icon: loaderIcon,
                              })}></${ViraIcon}>
                              <span>Starting the manual review…</span>
                          </div>
                      </div>
                  `
                : nothing}
        `;
    },
});
