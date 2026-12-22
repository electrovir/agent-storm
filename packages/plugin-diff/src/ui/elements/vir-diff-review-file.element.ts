import {type GitDiffSide, type ReviewComment} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, getOrSetFromMap, pickObjectKeys} from '@augment-vir/common';
import {type Extension, type Text} from '@codemirror/state';
import {
    css,
    defineElementEvent,
    guard,
    html,
    listen,
    nothing,
    onDomCreated,
    type HtmlInterpolation,
} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {type GitDiffFile, type GitDiffFileContents} from '../../diff-api.js';
import {type RenderDiffCodeView} from '../../util/diff-code-view.js';
import {hasCompleteCommittedDiff} from '../../util/diff-status.js';
import {loadSyntaxExtensions} from '../../util/diff-syntax.js';
import {toDisplayedOldContent} from '../../util/diff-whitespace.js';
import {type AddCommentRequest, type EditCommentRequest} from './diff-editor-comments.js';
import {
    createDiffCommentHandlers,
    remountChangedDiffEditor,
    syncDiffEditorComments,
    type RenderedDiff,
} from './diff-editor.js';
import {diffClient} from './diff-pane-requests.js';
import {chunkSelectionAtLine} from './diff-selection-at-line.js';
import {chunkSelectionsAtPointer, type SelectedChunk} from './diff-selection.js';
import {VirDiffExplanation} from './vir-diff-explanation.element.js';
import {
    diffFileHeaderFields,
    stageActionLabels,
    VirDiffFileHeader,
} from './vir-diff-file-header.element.js';
import {VirFileComments} from './vir-file-comments.element.js';
import {toSvgImageContent, VirImageDiff} from './vir-image-diff.element.js';

const fileHeadersByHost = new WeakMap<
    HTMLElement,
    Readonly<{
        file: Readonly<GitDiffFile>;
        headerInputs: Readonly<typeof VirDiffFileHeader.InputsType>;
        binding: HtmlInterpolation;
    }>
>();

enum ExplanationPlacement {
    Beside = 'beside',
    Inline = 'inline',
}

const fileExplanationsByHost = new WeakMap<
    HTMLElement,
    Readonly<{
        explanation: string | undefined;
        placement: ExplanationPlacement;
        binding: HtmlInterpolation;
    }>
>();
const editorBindingsByHost = new WeakMap<HTMLElement, HtmlInterpolation>();

/** Pixel height of one editor line, for sizing a file before its editor exists. */
const estimatedLineHeight = 14;

/** Placeholder lines a file reserves past its changed ones, standing in for the context around them. */
const estimatedContextLines = 8;

/**
 * Cap on a placeholder's height, so a file rewritten end to end doesn't push every file after it
 * out past where the reader can scroll to before it loads.
 */
const maxPlaceholderHeight = 4000;

const loadingNotesByHeight = new Map<number, HtmlInterpolation>();
const fileCommentsByHost = new WeakMap<
    HTMLElement,
    Readonly<{
        path: string;
        comments: ReadonlyArray<ReviewComment>;
        binding: HtmlInterpolation;
    }>
>();
const noLineChangesNote = html`
    <div class="note">No line changes.</div>
`;
const whitespaceOnlyNote = html`
    <div class="note">Only whitespace changed.</div>
`;

const imagePreviewsByContent = new WeakMap<
    Readonly<GitDiffFileContents>,
    Readonly<{svgPath: string | undefined; preview: HtmlInterpolation}>
>();

function renderImagePreview(content: Readonly<GitDiffFileContents>, svgPath?: string | undefined) {
    const cached = imagePreviewsByContent.get(content);
    if (cached && cached.svgPath === svgPath) {
        return cached.preview;
    }
    const imageContent =
        svgPath == undefined
            ? content
            : toSvgImageContent({
                  path: svgPath,
                  content,
              });
    const preview = imageContent
        ? guard(
              [
                  content,
                  svgPath,
              ],
              () => {
                  return html`
                      <${VirImageDiff.assign({
                          content: imageContent,
                      })}></${VirImageDiff}>
                  `;
              },
          )
        : nothing;
    imagePreviewsByContent.set(content, {
        svgPath,
        preview,
    });
    return preview;
}

const fileObserversByScrollRoot = new WeakMap<
    Element,
    ReturnType<typeof createReviewFileObserver>
>();

function createReviewFileObserver(scrollRoot: Element) {
    const listeners = new Map<Element, (isNear: boolean) => void>();

    function reportVisibility(entries: ReadonlyArray<IntersectionObserverEntry>) {
        if (!entries.length) {
            return;
        } else if (check.isLengthExactly(entries, 1)) {
            listeners.get(entries[0].target)?.(entries[0].isIntersecting);
            return;
        } else if (check.isLengthExactly(entries, 2)) {
            if (entries[0].target !== entries[1].target) {
                listeners.get(entries[0].target)?.(entries[0].isIntersecting);
            }
            listeners.get(entries[1].target)?.(entries[1].isIntersecting);
            return;
        }
        const latestByTarget = new Map<Element, boolean>();
        entries.forEach(({target, isIntersecting}) => {
            latestByTarget.set(target, isIntersecting);
        });
        latestByTarget.forEach((isNear, target) => {
            listeners.get(target)?.(isNear);
        });
    }

    /**
     * Measured against the scrolling review rather than the viewport: the viewport's margin never
     * reaches past the review's clipped edges, so nothing below the fold would start loading until
     * it was already on screen.
     */
    const observer = new IntersectionObserver(reportVisibility, {
        root: scrollRoot,
        rootMargin: '1000px 0px',
    });

    return function observeFile(target: Element, onNearChange: (isNear: boolean) => void) {
        listeners.set(target, onNearChange);
        observer.observe(target);

        return () => {
            listeners.delete(target);
            if (listeners.size) {
                observer.unobserve(target);
                /** A moved row can register again before its queued entries are delivered. */
                reportVisibility(observer.takeRecords());
            } else {
                observer.disconnect();
                fileObserversByScrollRoot.delete(scrollRoot);
            }
        };
    };
}

/**
 * One file of the stacked review: its header, then the same diff editor the pane shows for a single
 * file. Nothing is read or mounted until the file scrolls near `scrollRoot`, so opening a review of
 * a large change set costs only the files on screen.
 */
export const VirDiffReviewFile = defineAppElement<{
    folder: string;
    side: GitDiffSide;
    /** The status's `pullRequestBase`, which a pull request side's files are read against. */
    baseCommit: string | undefined;
    headCommit: string | undefined;
    file: GitDiffFile;
    /** The scrolling ancestor, which is what "near the screen" is measured against. */
    scrollRoot: Element;
    hideWhitespace: boolean;
    unified: boolean;
    collapseUnchanged: boolean;
    softWrap: boolean;
    isDark: boolean;
    isMobile: boolean;
    /** This file's comments only. */
    reviewComments: ReadonlyArray<ReviewComment>;
    enableComments: boolean;
    /** 1-based line the open comment composer is writing about in this file. */
    commentingLine: number | undefined;
    /** Draws the diff instead of the built-in CodeMirror view. */
    renderCodeView?: RenderDiffCodeView | undefined;
    /** Whether to show the explanation column, even for a file the skill wrote none for. */
    isExplanationShown?: boolean | undefined;
    explanation?: string | undefined;
}>()({
    tagName: 'vir-diff-review-file',
    events: {
        /** The stage button was clicked: the pane moves the whole file across the index. */
        stageFile: defineElementEvent<GitDiffFile>(),
        /** The pane owns the comment composer, so this only says where it should open. */
        addCommentRequested: defineElementEvent<
            AddCommentRequest & {
                path: string;
            }
        >(),
        editCommentRequested: defineElementEvent<EditCommentRequest>(),
        deleteCommentRequested: defineElementEvent<ReviewComment>(),
        /**
         * A right-click landed on changed lines. The pane owns the stage menu, so this carries
         * everything it needs to stage them: the chunks and the texts they were built from.
         */
        chunkMenuRequested: defineElementEvent<{
            x: number;
            y: number;
            file: GitDiffFile;
            selections: ReadonlyArray<SelectedChunk>;
            oldText: Text;
            newText: Text;
        }>(),
    },
    cssVars: {
        'vir-diff-review-file-explanation-max-height': 'none',
    },
    state() {
        return {
            stopObserving: undefined as (() => void) | undefined,
            /**
             * Whether the file is near the screen right now. Only a near file reads, but one that
             * has been read stays mounted after it scrolls away.
             */
            isNear: false,
            /**
             * The `file` input the newest read was started for. Line counts can stay the same
             * across edits to the index or working tree, so a new status object signals a reread.
             */
            loadedFile: undefined as GitDiffFile | undefined,
            /**
             * Whether a read is still running. A newer `file` waits for it, so polls on a busy
             * machine don't pile up reads, and the render after it lands starts the newest one.
             */
            isLoading: false,
            /**
             * Undefined until the first read lands. A re-read keeps showing the previous contents
             * until it does, so a poll that picked up an edit doesn't flash the file empty.
             */
            content: undefined as GitDiffFileContents | undefined,
            loadError: undefined as string | undefined,
            /** Resolved grammar for `syntaxPath`, which the editor waits for rather than remounting. */
            syntaxExtensions: [] as ReadonlyArray<Extension>,
            syntaxPath: undefined as string | undefined,
            syntaxLoading: false,
            editorParent: undefined as HTMLElement | undefined,
            rendered: undefined as RenderedDiff | undefined,
            /** What `renderCodeView` last reported, undefined until it has drawn. */
            codeViewChunkCount: undefined as number | undefined,
        };
    },
    styles({cssVars}) {
        return css`
            :host {
                display: flex;
                flex-direction: row;
                flex-shrink: 0;
                border-bottom: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }

            .file-main {
                display: flex;
                flex-direction: column;
                flex-grow: 1;
                min-width: 0;
            }

            /*
             * Sticks to the top of the review while its file scrolls past, the way the file header
             * does. Its max-height comes from the review's measured height, because a size container
             * on the review breaks its scrolling.
             */
            ${VirDiffExplanation}.beside {
                position: sticky;
                top: 0;
                align-self: flex-start;
                max-height: ${cssVars['vir-diff-review-file-explanation-max-height'].value};
            }

            /*
             * The editor's own theme fills its parent, which in a stack of files would be nothing:
             * here it grows to its content and the review around it does the scrolling. Isolated so
             * CodeMirror's sticky gutters can't stack over the sticky file header.
             */
            .editor {
                isolation: isolate;

                & .cm-editor {
                    height: auto;
                }
            }

            .note {
                padding: 8px 10px;
                font-size: 11px;
                color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            }

            .error {
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            }
        `;
    },
    init({inputs: {scrollRoot}, host, state, updateState}) {
        const observeFile = getOrSetFromMap(fileObserversByScrollRoot, scrollRoot, () => {
            return createReviewFileObserver(scrollRoot);
        });
        updateState({
            stopObserving: observeFile(host, (isNear) => {
                if (state.isNear !== isNear) {
                    updateState({
                        isNear,
                    });
                }
            }),
        });
    },
    cleanup({state}) {
        state.stopObserving?.();
        state.rendered?.editor?.destroy();
    },
    render({inputs, state, updateState, host, dispatch, events}) {
        const file = inputs.file;
        const content = state.content;
        /** VirDiffReview remounts this row when its checkout, side, commits, or paths change. */
        if (
            state.isNear &&
            !state.isLoading &&
            state.loadedFile !== file &&
            (state.loadError || !hasCompleteCommittedDiff(inputs, file, content))
        ) {
            updateState({
                loadedFile: file,
                isLoading: true,
            });
            void diffClient
                .call('readFile', {
                    folder: inputs.folder,
                    path: file.path,
                    oldPath: file.oldPath || undefined,
                    side: inputs.side,
                    baseCommit: inputs.baseCommit,
                    headCommit: inputs.headCommit,
                    allowLarge: false,
                })
                .then(
                    (content) => {
                        updateState({
                            ...(state.content && check.entriesEqual(state.content, content)
                                ? {}
                                : {
                                      content,
                                  }),
                            loadError: undefined,
                            isLoading: false,
                        });
                    },
                    (error: unknown) => {
                        updateState({
                            loadError: extractErrorMessage(error),
                            isLoading: false,
                        });
                    },
                );
        }

        if (
            !inputs.renderCodeView &&
            state.isNear &&
            state.syntaxPath !== inputs.file.path &&
            !state.syntaxLoading
        ) {
            const path = inputs.file.path;
            const syntax = loadSyntaxExtensions(path);
            function showSyntax(syntaxExtensions: ReadonlyArray<Extension>) {
                updateState({
                    syntaxExtensions,
                    syntaxPath: path,
                    syntaxLoading: false,
                });
            }
            if (check.isPromise(syntax)) {
                updateState({
                    syntaxLoading: true,
                });
                void syntax.then(showSyntax);
            } else {
                showSyntax(syntax);
            }
        }

        const isText = !!content && !content.isImage && !content.tooLargeOrBinary;
        if (content && !isText && state.rendered) {
            state.rendered.editor?.destroy();
            state.editorParent?.replaceChildren();
            updateState({
                rendered: undefined,
            });
        }
        if (
            !inputs.renderCodeView &&
            state.editorParent &&
            content &&
            isText &&
            state.syntaxPath === file.path
        ) {
            const rendered = remountChangedDiffEditor({
                parent: state.editorParent,
                root: host.shadowRoot,
                rendered: state.rendered,
                display: {
                    fileKey: file.path,
                    oldContent: toDisplayedOldContent({
                        content,
                        hideWhitespace: inputs.hideWhitespace,
                    }),
                    newContent: content.newContent,
                    unified: inputs.unified,
                    collapseUnchanged: inputs.collapseUnchanged,
                    softWrap: inputs.softWrap,
                    isDark: inputs.isDark,
                    isMobile: inputs.isMobile,
                    syntaxExtensions: state.syntaxExtensions,
                    enableComments: inputs.enableComments,
                },
                skipEmptyDiff: true,
                createCommentHandlers() {
                    return createDiffCommentHandlers({
                        dispatch,
                        events,
                        path: file.path,
                    });
                },
            });
            if (rendered) {
                updateState({
                    rendered,
                });
            }
        }

        const commentsShown =
            state.rendered?.enableComments &&
            state.rendered.editor &&
            syncDiffEditorComments({
                rendered: state.rendered,
                commentingLine: inputs.commentingLine,
                comments: inputs.reviewComments,
            });
        if (commentsShown) {
            updateState({
                rendered: commentsShown,
            });
        }

        /**
         * Re-dispatched as this element's own events, since those are what the pane listens for on
         * the stacked review.
         */
        function renderFileComments() {
            if (!inputs.enableComments) {
                return '';
            }
            const path = file.path;
            const comments = inputs.reviewComments;
            const cached = fileCommentsByHost.get(host);
            if (cached?.path === path && cached.comments === comments) {
                return cached.binding;
            }
            const binding = guard(
                [
                    path,
                    comments,
                ],
                () => {
                    return html`
                        <${VirFileComments.assign({
                            path,
                            comments,
                        })}
                            ${listen(VirFileComments.events.addCommentRequested, (event) => {
                                dispatch(
                                    new events.addCommentRequested({
                                        detail: event.detail,
                                    }),
                                );
                            })}
                            ${listen(VirFileComments.events.editCommentRequested, (event) => {
                                dispatch(
                                    new events.editCommentRequested({
                                        detail: event.detail,
                                    }),
                                );
                            })}
                            ${listen(VirFileComments.events.deleteCommentRequested, (event) => {
                                dispatch(
                                    new events.deleteCommentRequested({
                                        detail: event.detail,
                                    }),
                                );
                            })}
                        ></${VirFileComments}>
                    `;
                },
            );
            fileCommentsByHost.set(host, {
                path,
                comments,
                binding,
            });
            return binding;
        }

        const isDrawn = inputs.renderCodeView
            ? state.codeViewChunkCount != undefined
            : !!state.rendered;
        const drawnChunkCount = inputs.renderCodeView
            ? state.codeViewChunkCount
            : state.rendered?.chunks.length;

        function renderNote() {
            if (state.loadError && !content) {
                return html`
                    <div class="note error">${state.loadError}</div>
                `;
            } else if (!content || (isText && !isDrawn)) {
                const height = Math.min(
                    maxPlaceholderHeight,
                    (file.insertions + file.deletions + estimatedContextLines) *
                        estimatedLineHeight,
                );
                const cached = loadingNotesByHeight.get(height);
                if (cached) {
                    return cached;
                }
                const note = guard([height], () => {
                    return html`
                        <div
                            class="note"
                            style=${css`
                                min-height: ${height}px;
                            `}
                        >
                            Loading…
                        </div>
                    `;
                });
                loadingNotesByHeight.set(height, note);
                return note;
            } else if (content.isImage) {
                return html`
                    ${renderFileComments()} ${renderImagePreview(content)}
                `;
            } else if (content.tooLargeOrBinary) {
                return html`
                    ${renderFileComments()}
                    <div class="note">
                        ${content.canShowAnyway
                            ? 'Too large to diff here — open the file to see it.'
                            : 'Binary or oversized file — no diff shown.'}
                    </div>
                `;
            } else if (drawnChunkCount) {
                return '';
            } else {
                return inputs.hideWhitespace && content.oldContent !== content.newContent
                    ? whitespaceOnlyNote
                    : noLineChangesNote;
            }
        }

        function renderExplanation(placement: ExplanationPlacement) {
            if (
                !inputs.isExplanationShown ||
                (placement === ExplanationPlacement.Inline) !== inputs.isMobile
            ) {
                return nothing;
            }
            const explanation = inputs.explanation;
            const cached = fileExplanationsByHost.get(host);
            if (cached?.placement === placement && cached.explanation === explanation) {
                return cached.binding;
            }
            const binding = guard(
                [
                    explanation,
                    placement,
                ],
                () => {
                    return html`
                        <${VirDiffExplanation.assign({
                            explanation,
                        })}
                            class=${placement}
                        ></${VirDiffExplanation}>
                    `;
                },
            );
            fileExplanationsByHost.set(host, {
                explanation,
                placement,
                binding,
            });
            return binding;
        }

        function renderHeader() {
            const cached = fileHeadersByHost.get(host);
            const side = inputs.side;
            if (cached?.headerInputs.side === side) {
                if (cached.file === file) {
                    return cached.binding;
                } else if (
                    diffFileHeaderFields.every(
                        (field) => cached.headerInputs[field] === file[field],
                    )
                ) {
                    fileHeadersByHost.set(host, {
                        ...cached,
                        file,
                    });
                    return cached.binding;
                }
            }
            const headerInputs = {
                ...pickObjectKeys(file, diffFileHeaderFields),
                side,
            };
            const binding = guard([headerInputs], () => {
                return html`
                    <${VirDiffFileHeader.assign(headerInputs)}
                        ${listen(VirDiffFileHeader.events.stageFile, () => {
                            dispatch(
                                new events.stageFile({
                                    detail: host.instanceInputs.file,
                                }),
                            );
                        })}
                    ></${VirDiffFileHeader}>
                `;
            });
            fileHeadersByHost.set(host, {
                file,
                headerInputs,
                binding,
            });
            return binding;
        }

        function renderEditor() {
            const cached = editorBindingsByHost.get(host);
            if (cached) {
                return cached;
            }
            const binding = guard([state], () => {
                return html`
                    <div
                        class="editor"
                        ${listen('contextmenu', (event) => {
                            const rendered = state.rendered;
                            const view = rendered?.editor?.view;
                            if (!rendered || !view) {
                                return;
                            }
                            const selections = chunkSelectionsAtPointer({
                                view,
                                chunks: rendered.chunks,
                                event,
                                oldText: rendered.oldText,
                            });
                            if (!selections.length) {
                                return;
                            }
                            event.preventDefault();
                            dispatch(
                                new events.chunkMenuRequested({
                                    detail: {
                                        x: event.clientX,
                                        y: event.clientY,
                                        file: host.instanceInputs.file,
                                        selections,
                                        oldText: rendered.oldText,
                                        newText: rendered.newText,
                                    },
                                }),
                            );
                        })}
                        ${onDomCreated((element) => {
                            if (element instanceof HTMLElement && !state.editorParent) {
                                updateState({
                                    editorParent: element,
                                });
                            }
                        })}
                    ></div>
                `;
            });
            editorBindingsByHost.set(host, binding);
            return binding;
        }

        return html`
            <div class="file-main">
                ${renderHeader()} ${renderExplanation(ExplanationPlacement.Inline)} ${renderNote()}
                ${inputs.renderCodeView && content && isText
                    ? inputs.renderCodeView({
                          fileKey: file.path,
                          path: file.path,
                          content,
                          hideWhitespace: inputs.hideWhitespace,
                          unified: inputs.unified,
                          collapseUnchanged: inputs.collapseUnchanged,
                          softWrap: inputs.softWrap,
                          isDark: inputs.isDark,
                          chunkScroll: undefined,
                          isHidden: false,
                          setChunkCount(chunkCount) {
                              updateState({
                                  codeViewChunkCount: chunkCount,
                              });
                          },
                          canStage: !!stageActionLabels[inputs.side],
                          requestHunkMenu({x, y, lineNumber, isRemovedLine}) {
                              const chunkSelection = chunkSelectionAtLine({
                                  content,
                                  hideWhitespace: inputs.hideWhitespace,
                                  lineNumber,
                                  isRemovedLine,
                              });
                              if (chunkSelection) {
                                  dispatch(
                                      new events.chunkMenuRequested({
                                          detail: {
                                              ...chunkSelection,
                                              x,
                                              y,
                                              file: inputs.file,
                                          },
                                      }),
                                  );
                              }
                          },
                      })
                    : state.loadedFile && renderEditor()}
                ${isText ? renderImagePreview(content, file.path) : nothing}
            </div>
            ${renderExplanation(ExplanationPlacement.Beside)}
        `;
    },
});
