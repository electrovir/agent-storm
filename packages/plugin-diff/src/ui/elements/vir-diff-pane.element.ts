// cspell:words meslo menlo

import {
    DiffLayout,
    folderSettingsEndpoint,
    settingsEndpoint,
    type DiffSelection,
} from '@agent-storm/common';
import {
    ScreenSize,
    VirFolderTrust,
    defineAppElement,
    fetchApi,
    listenToDarkMode,
    spinAnimationCss,
    spinKeyframesCss,
} from '@agent-storm/core/frontend';
import {VirReviewFolderTrust} from '@agent-storm/plugin-review';
import {extractErrorMessage, getObjectTypedKeys, pickObjectKeys} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {HttpMethod} from '@rest-vir/api';
import {
    asyncProp,
    css,
    defineElementEvent,
    html,
    listen,
    nothing,
    type HtmlInterpolation,
} from 'element-vir';
import {LucideLoaderIcon, ViraIcon, ViraModal, createSizedIcon, viraThemeByKeys} from 'vira';
import {type RenderDiffCodeView} from '../../util/diff-code-view.js';
import {
    filterStatusByPath,
    findSelected,
    hasDiffFiles,
    statusFilesKeys,
} from '../../util/diff-status.js';
import {createDiffPaneComments, getReviewCommentLookup} from './diff-pane-comments.js';
import {
    createDiffPaneController,
    createDiffPaneState,
    type DiffPaneState,
} from './diff-pane-controller.js';
import {stageSide, writeDiffSettings} from './diff-pane-requests.js';
import {chunkSelectionAtLine} from './diff-selection-at-line.js';
import {VirDiffCodeView} from './vir-diff-code-view.element.js';
import {VirDiffCommentComposer} from './vir-diff-comment-composer.element.js';
import {VirDiffCommentList} from './vir-diff-comment-list.element.js';
import {VirDiffExplanation} from './vir-diff-explanation.element.js';
import {
    VirDiffFileHeader,
    diffFileHeaderFields,
    stageActionLabels,
} from './vir-diff-file-header.element.js';
import {VirDiffFileList} from './vir-diff-file-list.element.js';
import {VirDiffFileMenu} from './vir-diff-file-menu.element.js';
import {VirDiffFileSection} from './vir-diff-file-section.element.js';
import {VirDiffHunkMenu} from './vir-diff-hunk-menu.element.js';
import {VirDiffReviewFile} from './vir-diff-review-file.element.js';
import {VirDiffReview} from './vir-diff-review.element.js';
import {VirDiffToolbar, type DiffSettings} from './vir-diff-toolbar.element.js';
import {VirDiffWholeFile, diffPlaceholderStyles} from './vir-diff-whole-file.element.js';
import {VirFileComments} from './vir-file-comments.element.js';
import {VirImageDiff, toSvgImageContent} from './vir-image-diff.element.js';

const loaderIcon = createSizedIcon(LucideLoaderIcon, 24);

const collapsedSidesByState = new WeakMap<
    DiffPaneState['collapsedSides'],
    Readonly<{
        saved: Readonly<NonNullable<DiffSelection['collapsedSides']>>;
        value: DiffPaneState['collapsedSides'];
    }>
>();

function readCollapsedSides(
    local: DiffPaneState['collapsedSides'],
    saved: Readonly<DiffSelection['collapsedSides']>,
) {
    if (!saved || saved === local) {
        return local;
    }
    const cached = collapsedSidesByState.get(local);
    if (cached?.saved === saved) {
        return cached.value;
    }
    const value = {
        ...local,
        ...saved,
    };
    collapsedSidesByState.set(local, {
        saved,
        value,
    });
    return value;
}

export const VirDiffPane = defineAppElement<{
    folder: string;
    /**
     * True when the Diff tab is the visible one. Drives the refresh loop: a hidden pane holds no
     * timer, so background folders cost nothing.
     */
    active: boolean;
    screenSize: ScreenSize;
    /** Draws the open file's diff instead of the built-in CodeMirror view. */
    renderCodeView?: RenderDiffCodeView | undefined;
    /** Shown above the desktop file list. */
    sidebarHeader?: HtmlInterpolation | undefined;
    /** A warning shown above the whole diff. */
    banner?: HtmlInterpolation | undefined;
    /** Shown at the end of the toolbar. */
    toolbarTrailing?: HtmlInterpolation | undefined;
    /**
     * Show and take review comments. Only a manual review's checkout has a review for them to post
     * with; anywhere else they would be written to a review that never gets submitted.
     */
    enableComments?: boolean | undefined;
    /** What this list's tab last had open, which wins over the folder's last value. */
    savedSelection?: Readonly<DiffSelection> | undefined;
    /** Lists the files a PR into this branch changes, read-only, instead of uncommitted changes. */
    pullRequestBaseBranch?: string | undefined;
    /** The PR's own branch when `HEAD` isn't on it, such as in a review folder. */
    pullRequestHeadBranch?: string | undefined;
}>()({
    tagName: 'vir-diff-pane',
    events: {
        /** The open file or the stacked review side changed, with only the changed value set. */
        selectionChange: defineElementEvent<DiffSelection>(),
    },
    state() {
        return {
            ...createDiffPaneState(),
            /**
             * Toolbar choices from the user's settings, so they survive a reload and follow the
             * user across browsers. A `DiffLayout.Auto` layout follows the screen size. The toggles
             * patch this in the same step as writing the settings, rather than waiting on a
             * re-read, so the buttons respond immediately.
             */
            diffSettings: asyncProp({
                async updateCallback(): Promise<DiffSettings> {
                    const settings = await fetchApi(settingsEndpoint, HttpMethod.Get);
                    return {
                        diffLayout: settings.diffLayout || DiffLayout.Auto,
                        /**
                         * A settings file written before this field existed reads as undefined, not
                         * `false`.
                         */
                        hideWhitespace: settings.diffHideWhitespace ?? true,
                        collapseUnchanged: settings.diffCollapseUnchanged ?? true,
                        softWrap: settings.diffSoftWrap,
                        hideAiExplanations: !!settings.diffHideAiExplanations,
                    };
                },
            }),
            /**
             * The trusted or refused folder that covers `folder`, and whether it's a review copy.
             * Staging is refused until there is a trusted folder, and review folders aren't in the
             * folder list, so this is read for the folder itself.
             */
            folderTrust: asyncProp({
                async updateCallback({folder}: Readonly<{folder: string}>) {
                    return pickObjectKeys(
                        await fetchApi(folderSettingsEndpoint, HttpMethod.Post, {
                            requestData: {
                                folder,
                            },
                        }),
                        [
                            'trustedFolder',
                            'refusedFolder',
                            'reviewPullRequest',
                        ],
                    );
                },
            }),
            /** The untrusted folder whose trust modal the user closed. */
            dismissedTrustFolder: '',
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            width: 100%;
            height: 100%;
            min-height: 0;
            font-size: 13px;
        }

        .body {
            position: relative;
            display: flex;
            flex-direction: row;
            flex-grow: 1;
            min-height: 0;
            min-width: 0;
        }

        .main-column {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-width: 0;
            min-height: 0;
        }

        ${VirDiffCodeView}[data-hidden] {
            display: none;
        }

        ${VirImageDiff}.svg-preview {
            flex-grow: 0;
            flex-shrink: 0;
            max-height: 50%;
            border-top: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }

        /*
         * Covers the outgoing diff while the next one loads, instead of unmounting the editor and
         * letting the pane collapse to nothing. The editor underneath keeps its width, so the file
         * list and the toolbar don't jump every time a different file is picked.
         */
        .loading-overlay {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            background: ${viraThemeByKeys.grey['behind-bg'].invisible.background.value};
            opacity: 0.75;
            pointer-events: none;

            & ${ViraIcon} {
                ${spinAnimationCss}
            }
        }

        ${spinKeyframesCss}

        ${diffPlaceholderStyles}

        .index-write-error {
            flex-shrink: 0;
            max-height: 8em;
            overflow: auto;
            overflow-wrap: anywhere;
            padding: 6px 12px;
            white-space: pre-wrap;
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .banner {
            flex-shrink: 0;
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 6px 12px;
            /** The vira palette has no orange. Yellow is its warning slot. */
            ${colorCss(viraThemeByKeys.yellow['behind-bg'].body)};
        }
    `,
    init({updateState}) {
        updateState({
            stopThemeListener: listenToDarkMode((isDark) => {
                updateState({
                    isDark,
                });
            }),
        });
    },
    cleanup({state, updateState}) {
        state.stopThemeListener?.();
        state.stopRefreshing?.();
        updateState({
            armedFolder: undefined,
            stopRefreshing: undefined,
        });
    },
    render({inputs, state, updateState, dispatch, events}) {
        const isMobile = inputs.screenSize === ScreenSize.Mobile;
        state.diffSettings.update();
        state.folderTrust.update({
            folder: inputs.folder,
        });
        /** Until the settings read lands, and if it fails, the toolbar shows these. */
        const diffSettings: DiffSettings = state.diffSettings.isResolved()
            ? state.diffSettings.value
            : {
                  diffLayout: DiffLayout.Auto,
                  hideWhitespace: true,
                  collapseUnchanged: true,
                  softWrap: undefined,
                  hideAiExplanations: false,
              };
        /**
         * A phone scrolls long lines sideways unless the user chose otherwise: wrapped on a narrow
         * screen, every long line turns into a paragraph, and the change that matters is usually at
         * the end of it.
         */
        const softWrap = diffSettings.softWrap ?? !isMobile;
        const unifiedByLayout: Readonly<Record<DiffLayout, boolean>> = {
            [DiffLayout.Auto]: isMobile,
            [DiffLayout.Split]: false,
            [DiffLayout.Inline]: true,
        };
        const unified = unifiedByLayout[diffSettings.diffLayout];
        const selected = findSelected(state.status, state.selectedValue);

        /**
         * Writes the settings so the choice sticks across reloads, and updates the local copy
         * without waiting on the round trip so the toolbar responds immediately.
         */
        async function saveDiffSettings(nextSettings: Readonly<Partial<DiffSettings>>) {
            const settings = {
                ...(state.diffSettings.isResolved() ? state.diffSettings.value : diffSettings),
                ...nextSettings,
            };
            state.diffSettings.setValue(settings);
            try {
                await writeDiffSettings(nextSettings);
            } catch (error) {
                updateState({
                    statusError: extractErrorMessage(error),
                });
            }
        }

        const controller = createDiffPaneController({
            inputs,
            state,
            updateState,
            saveSelection(selection) {
                dispatch(
                    new events.selectionChange({
                        detail: selection,
                    }),
                );
            },
        });
        controller.syncRefreshTimer();
        const comments = createDiffPaneComments({
            inputs,
            state,
            updateState,
        });

        const content = state.fileRead?.content;
        const selectedPath = selected?.file.path;
        const hasFiles = hasDiffFiles(state.status);
        const hasAiExplanations = inputs.enableComments
            ? getObjectTypedKeys(state.fileExplanations).length > 0
            : undefined;
        const shownExplanations =
            hasAiExplanations && !diffSettings.hideAiExplanations
                ? state.fileExplanations
                : undefined;
        const isSelectedExplanationShown = !!shownExplanations && !!selected && !state.reviewSide;

        const toolbarTemplate = html`
            <${VirDiffToolbar.assign({
                isMobile,
                status: state.status,
                selectedValue: state.selectedValue,
                reviewSide: state.reviewSide,
                hasChunks: state.chunkCount > 0,
                unified,
                softWrap,
                diffSettings,
                hasAiExplanations,
                trailing: inputs.toolbarTrailing,
            })}
                ${listen(VirDiffToolbar.events.fileStep, async (event) => {
                    await controller.stepFile(event.detail);
                })}
                ${listen(VirDiffToolbar.events.chunkStep, (event) => {
                    controller.stepChunk(event.detail);
                })}
                ${listen(VirDiffToolbar.events.settingsChange, async (event) => {
                    await saveDiffSettings(event.detail);
                })}
                ${listen(VirDiffFileMenu.events.fileSelect, async (event) => {
                    await controller.selectFile(event.detail);
                })}
                ${listen(VirDiffFileMenu.events.reviewToggle, async (event) => {
                    await controller.toggleReview(event.detail);
                })}
            ></${VirDiffToolbar}>
        `;

        const reviewTemplate = state.reviewSide
            ? html`
                  <${VirDiffReview.assign({
                      enableComments: !!inputs.enableComments,
                      folder: inputs.folder,
                      side: state.reviewSide,
                      baseCommit: state.status?.pullRequestBase || undefined,
                      headCommit: state.status?.pullRequestHead || undefined,
                      files: state.status?.[statusFilesKeys[state.reviewSide]] || [],
                      hideWhitespace: diffSettings.hideWhitespace,
                      unified,
                      collapseUnchanged: diffSettings.collapseUnchanged,
                      softWrap,
                      isDark: state.isDark,
                      isMobile,
                      reviewComments: state.reviewComments,
                      commentingPath: state.commentDraft?.path,
                      commentingLine: state.commentDraft?.line,
                      renderCodeView: inputs.renderCodeView,
                      fileExplanations: shownExplanations,
                  })}
                      ${listen(VirDiffReviewFile.events.addCommentRequested, (event) => {
                          comments.openCommentDraft(event.detail);
                      })}
                      ${listen(VirDiffReviewFile.events.editCommentRequested, (event) => {
                          comments.openEditCommentDraft(event.detail);
                      })}
                      ${listen(VirDiffReviewFile.events.deleteCommentRequested, async (event) => {
                          await comments.onDeleteComment(event.detail);
                      })}
                      ${listen(VirDiffReviewFile.events.chunkMenuRequested, (event) => {
                          if (
                              state.busy ||
                              !state.reviewSide ||
                              !stageActionLabels[state.reviewSide]
                          ) {
                              return;
                          }
                          updateState({
                              hunkMenu: {
                                  ...event.detail,
                                  target: {
                                      side: state.reviewSide,
                                      file: event.detail.file,
                                  },
                              },
                          });
                      })}
                      ${listen(VirDiffReviewFile.events.stageFile, async (event) => {
                          if (state.reviewSide) {
                              await controller.onStageWholeFiles([
                                  {
                                      side: state.reviewSide,
                                      file: event.detail,
                                  },
                              ]);
                          }
                      })}
                  ></${VirDiffReview}>
              `
            : nothing;

        function renderWholeFile(path: string) {
            if (!content || !(content.tooLargeOrBinary || content.isImage)) {
                return nothing;
            }
            return html`
                <${VirDiffWholeFile.assign({
                    path,
                    content,
                    enableComments: !!inputs.enableComments,
                    comments: getReviewCommentLookup(state.reviewComments)(path),
                })}
                    ${listen(VirDiffWholeFile.events.showAnyway, async () => {
                        await controller.showLargeDiffAnyway();
                    })}
                    ${listen(VirFileComments.events.addCommentRequested, (event) => {
                        comments.openCommentDraft(event.detail);
                    })}
                    ${listen(VirFileComments.events.editCommentRequested, (event) => {
                        comments.openEditCommentDraft(event.detail);
                    })}
                    ${listen(VirFileComments.events.deleteCommentRequested, async (event) => {
                        await comments.onDeleteComment(event.detail);
                    })}
                ></${VirDiffWholeFile}>
            `;
        }

        const isStatusLoading = !state.status && !state.statusError;
        const mainTemplate = isStatusLoading
            ? nothing
            : state.reviewSide
              ? reviewTemplate
              : state.statusError || state.diffError
                ? html`
                      <div class="placeholder error">${state.statusError || state.diffError}</div>
                  `
                : hasFiles
                  ? selected
                      ? renderWholeFile(selected.file.path)
                      : html`
                            <div class="placeholder">Select a file to see its diff.</div>
                        `
                  : html`
                        <div class="placeholder">No changes in this folder.</div>
                    `;

        const isCodeViewHidden =
            !!state.reviewSide ||
            !selected ||
            !content ||
            content.tooLargeOrBinary ||
            content.isImage;
        const svgImageContent = isCodeViewHidden
            ? undefined
            : toSvgImageContent({
                  path: selectedPath,
                  content,
              });
        const codeViewTemplate = inputs.renderCodeView
            ? inputs.renderCodeView({
                  fileKey: state.selectedValue,
                  path: selectedPath,
                  content,
                  hideWhitespace: diffSettings.hideWhitespace,
                  unified,
                  collapseUnchanged: diffSettings.collapseUnchanged,
                  softWrap,
                  isDark: state.isDark,
                  chunkScroll: state.chunkScroll,
                  isHidden: isCodeViewHidden,
                  setChunkCount(chunkCount) {
                      updateState({
                          chunkCount,
                      });
                  },
                  canStage: !state.busy && !!selected && !!stageActionLabels[selected.side],
                  requestHunkMenu({x, y, lineNumber, isRemovedLine}) {
                      const target = findSelected(state.status, state.selectedValue);
                      const chunkSelection =
                          content && !content.tooLargeOrBinary && !content.isImage
                              ? chunkSelectionAtLine({
                                    content,
                                    hideWhitespace: diffSettings.hideWhitespace,
                                    lineNumber,
                                    isRemovedLine,
                                })
                              : undefined;
                      if (target && chunkSelection) {
                          updateState({
                              hunkMenu: {
                                  ...chunkSelection,
                                  x,
                                  y,
                                  target,
                              },
                          });
                      }
                  },
              })
            : html`
                  <${VirDiffCodeView.assign({
                      fileKey: state.selectedValue,
                      path: selectedPath,
                      content,
                      hideWhitespace: diffSettings.hideWhitespace,
                      unified,
                      collapseUnchanged: diffSettings.collapseUnchanged,
                      softWrap,
                      isDark: state.isDark,
                      isMobile,
                      enableComments: !!inputs.enableComments,
                      comments: getReviewCommentLookup(state.reviewComments)(selectedPath),
                      commentingLine:
                          state.commentDraft?.path === selectedPath
                              ? state.commentDraft?.line
                              : undefined,
                      canStage: !state.busy && !!selected && !!stageActionLabels[selected.side],
                      chunkScroll: state.chunkScroll,
                      lineScroll: state.lineScroll,
                  })}
                      ?data-hidden=${isCodeViewHidden}
                      ${listen(VirDiffCodeView.events.addCommentRequested, (event) => {
                          comments.openCommentDraft(event.detail);
                      })}
                      ${listen(VirDiffCodeView.events.editCommentRequested, (event) => {
                          comments.openEditCommentDraft(event.detail);
                      })}
                      ${listen(VirDiffCodeView.events.deleteCommentRequested, async (event) => {
                          await comments.onDeleteComment(event.detail);
                      })}
                      ${listen(VirDiffCodeView.events.hunkMenuRequested, (event) => {
                          const target = findSelected(state.status, state.selectedValue);
                          if (target) {
                              updateState({
                                  hunkMenu: {
                                      ...event.detail,
                                      target,
                                  },
                              });
                          }
                      })}
                      ${listen(VirDiffCodeView.events.chunkCountChange, (event) => {
                          updateState({
                              chunkCount: event.detail,
                          });
                      })}
                      ${listen(VirDiffCodeView.events.chunkActivate, (event) => {
                          updateState({
                              activeChunkIndex: event.detail,
                          });
                      })}
                  ></${VirDiffCodeView}>
              `;

        const hunkMenuTemplate = state.hunkMenu
            ? html`
                  <${VirDiffHunkMenu.assign({
                      menu: state.hunkMenu,
                  })}
                      ${listen(VirDiffHunkMenu.events.close, controller.closeHunkMenu)}
                      ${listen(VirDiffHunkMenu.events.stage, async (event) => {
                          controller.closeHunkMenu();
                          await controller.onStageChunks(event.detail);
                      })}
                      ${listen(VirDiffHunkMenu.events.undo, async (event) => {
                          controller.closeHunkMenu();
                          await controller.onUndoChunks(event.detail);
                      })}
                  ></${VirDiffHunkMenu}>
              `
            : nothing;

        const commentComposerTemplate = state.commentDraft
            ? html`
                  <${VirDiffCommentComposer.assign({
                      draft: state.commentDraft,
                  })}
                      ${listen(VirDiffCommentComposer.events.bodyChange, (event) => {
                          comments.setCommentBody(event.detail);
                      })}
                      ${listen(VirDiffCommentComposer.events.cancel, comments.closeCommentDraft)}
                      ${listen(VirDiffCommentComposer.events.save, async () => {
                          await comments.saveCommentDraft();
                      })}
                  ></${VirDiffCommentComposer}>
              `
            : nothing;

        const collapsedSides = readCollapsedSides(
            state.collapsedSides,
            inputs.savedSelection?.collapsedSides,
        );
        const fileListTemplate =
            isMobile || !hasFiles
                ? nothing
                : html`
                      <${VirDiffFileList.assign({
                          status: filterStatusByPath({
                              status: state.status,
                              query: state.fileSearch,
                          }),
                          searchQuery: state.fileSearch,
                          selectedValue: state.selectedValue,
                          markedValues: state.markedValues,
                          reviewSide: state.reviewSide,
                          isBusy: state.busy,
                          collapsedSides,
                          header: inputs.sidebarHeader
                              ? html`
                                    ${inputs.sidebarHeader}
                                    <${VirDiffCommentList.assign({
                                        comments: state.reviewComments,
                                    })}
                                        ${listen(
                                            VirDiffCommentList.events.commentClick,
                                            async (event) => {
                                                await controller.openComment(event.detail);
                                            },
                                        )}
                                    ></${VirDiffCommentList}>
                                `
                              : undefined,
                      })}
                          ${listen(VirDiffFileList.events.searchQueryChange, (event) => {
                              updateState({
                                  fileSearch: event.detail,
                              });
                          })}
                          ${listen(VirDiffFileSection.events.rowClick, async (event) => {
                              await controller.onRowClick(event.detail);
                          })}
                          ${listen(VirDiffFileSection.events.filesStage, async (event) => {
                              await controller.onStageWholeFiles(event.detail);
                          })}
                          ${listen(VirDiffFileSection.events.filesDiscard, async (event) => {
                              await controller.onDiscardFiles(event.detail);
                          })}
                          ${listen(VirDiffFileSection.events.sideStage, async (event) => {
                              const side = event.detail;
                              await controller.runIndexWrite(async (folder) => {
                                  await stageSide({
                                      folder,
                                      side,
                                  });
                              });
                          })}
                          ${listen(VirDiffFileSection.events.unstagedDiscard, async () => {
                              await controller.onDiscardUnstaged();
                          })}
                          ${listen(VirDiffFileSection.events.reviewToggle, async (event) => {
                              await controller.toggleReview(event.detail);
                          })}
                          ${listen(VirDiffFileSection.events.collapseChange, (event) => {
                              const changedSides = {
                                  ...collapsedSides,
                                  [event.detail.side]: event.detail.isCollapsed,
                              };
                              updateState({
                                  collapsedSides: changedSides,
                              });
                              dispatch(
                                  new events.selectionChange({
                                      detail: {
                                          collapsedSides: changedSides,
                                      },
                                  }),
                              );
                          })}
                      ></${VirDiffFileList}>
                  `;

        function renderSelectedExplanation(placement: 'beside' | 'inline') {
            return html`
                <${VirDiffExplanation.assign({
                    explanation: selectedPath ? shownExplanations?.[selectedPath] : undefined,
                })}
                    class=${placement}
                ></${VirDiffExplanation}>
            `;
        }

        /** A refused index write asks again even after the prompt was dismissed or refused. */
        const isTrustPromptShown =
            inputs.active &&
            !inputs.pullRequestBaseBranch &&
            state.folderTrust.isResolved() &&
            !state.folderTrust.value.trustedFolder &&
            ((!state.folderTrust.value.refusedFolder &&
                state.dismissedTrustFolder !== inputs.folder) ||
                state.indexWriteError?.folder === inputs.folder);

        function closeTrustPrompt() {
            updateState({
                dismissedTrustFolder: inputs.folder,
                indexWriteError: undefined,
            });
        }

        function refreshFolderTrust() {
            closeTrustPrompt();
            state.folderTrust.forceUpdate({
                folder: inputs.folder,
            });
        }

        const reviewPullRequest = state.folderTrust.isResolved()
            ? state.folderTrust.value.reviewPullRequest
            : undefined;

        return html`
            ${toolbarTemplate}
            ${isTrustPromptShown
                ? html`
                      <${ViraModal.assign({
                          open: true,
                          modalTitle: reviewPullRequest
                              ? 'Allow this PR to run code?'
                              : 'Trust this folder?',
                          modalSubtitle: reviewPullRequest
                              ? `Review of ${reviewPullRequest.owner}/${reviewPullRequest.repoName} #${reviewPullRequest.number}`
                              : inputs.folder,
                      })}
                          ${listen(ViraModal.events.modalClose, closeTrustPrompt)}
                      >
                          ${reviewPullRequest
                              ? html`
                                    <${VirReviewFolderTrust.assign({
                                        folder: inputs.folder,
                                        pullRequest: reviewPullRequest,
                                    })}
                                        ${listen(
                                            VirReviewFolderTrust.events.trustDeclined,
                                            closeTrustPrompt,
                                        )}
                                        ${listen(
                                            VirReviewFolderTrust.events.trustChange,
                                            refreshFolderTrust,
                                        )}
                                    ></${VirReviewFolderTrust}>
                                `
                              : html`
                                    <${VirFolderTrust.assign({
                                        folder: inputs.folder,
                                        trustedFolder: undefined,
                                        refusedFolder: state.folderTrust.isResolved()
                                            ? state.folderTrust.value.refusedFolder
                                            : undefined,
                                        showCancel: true,
                                    })}
                                        ${listen(VirFolderTrust.events.cancel, closeTrustPrompt)}
                                        ${listen(
                                            VirFolderTrust.events.trustChange,
                                            refreshFolderTrust,
                                        )}
                                    ></${VirFolderTrust}>
                                `}
                      </${ViraModal}>
                  `
                : nothing}
            ${state.indexWriteError?.folder === inputs.folder
                ? html`
                      <div class="index-write-error error" role="alert">
                          ${state.indexWriteError.message}
                      </div>
                  `
                : nothing}
            ${inputs.banner
                ? html`
                      <div class="banner" role="alert">${inputs.banner}</div>
                  `
                : nothing}
            <div class="body">
                <div class="main-column">
                    ${selected && !state.reviewSide
                        ? html`
                              <${VirDiffFileHeader.assign({
                                  ...pickObjectKeys(selected.file, diffFileHeaderFields),
                                  side: selected.side,
                              })}
                                  ${listen(VirDiffFileHeader.events.stageFile, async () => {
                                      await controller.onStageSelectedFile();
                                  })}
                              ></${VirDiffFileHeader}>
                          `
                        : nothing}
                    ${isSelectedExplanationShown && isMobile
                        ? renderSelectedExplanation('inline')
                        : nothing}
                    ${mainTemplate} ${codeViewTemplate}
                    ${svgImageContent
                        ? html`
                              <${VirImageDiff.assign({
                                  content: svgImageContent,
                              })}
                                  class="svg-preview"
                              ></${VirImageDiff}>
                          `
                        : nothing}
                </div>
                ${isSelectedExplanationShown && !isMobile
                    ? renderSelectedExplanation('beside')
                    : nothing}
                ${hunkMenuTemplate} ${commentComposerTemplate}
                ${isStatusLoading || (selected && !content && !state.diffError && !state.reviewSide)
                    ? html`
                          <div class="loading-overlay">
                              <${ViraIcon.assign({
                                  icon: loaderIcon,
                              })}></${ViraIcon}>
                          </div>
                      `
                    : nothing}
                ${fileListTemplate}
            </div>
        `;
    },
});
