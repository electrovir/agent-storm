// cspell:words keymap

import {type ReviewComment} from '@agent-storm/common';
import {getObjectTypedKeys, getOrSetFromMap} from '@augment-vir/common';
import {defaultKeymap, history, historyKeymap} from '@codemirror/commands';
import {bracketMatching, foldGutter} from '@codemirror/language';
import {Chunk, MergeView, unifiedMergeView} from '@codemirror/merge';
import {
    EditorState,
    RangeSetBuilder,
    Text,
    type Extension,
    type StateEffect,
} from '@codemirror/state';
import {
    Decoration,
    EditorView,
    ViewPlugin,
    highlightActiveLineGutter,
    keymap,
    lineNumbers,
    type ViewUpdate,
} from '@codemirror/view';
import {colorsFor} from '../../util/diff-colors.js';
import {foldWhitespaceOnlyChanges} from '../../util/diff-whitespace.js';
import {diffConfig} from '../../util/vscode-diff.js';
import {editorSurfaceTheme} from './diff-editor-colors.js';
import {
    commentingLineField,
    reviewCommentExtension,
    setCommentingLineEffect,
    setReviewCommentsEffect,
    type AddCommentRequest,
    type DiffCommentHandlers,
    type EditCommentRequest,
} from './diff-editor-comments.js';
import {collapsedGapsExtension} from './diff-editor-gaps.js';
import {traceEditorPasses} from './diff-freeze-trail.js';

/**
 * Columns a wrapped row hangs by, so a continuation reads as part of the line above it rather than
 * as a new statement at column zero.
 */
const hangingIndentColumns = 4;
const baseExtensionsBySettings = new Map<string, ReadonlyArray<Extension>>();
type ColorThemeBuilder = (isDark: boolean) => Extension;
const colorThemesByMode = {
    light: new Map<ColorThemeBuilder, Extension>(),
    dark: new Map<ColorThemeBuilder, Extension>(),
};

/**
 * Shared read-only editor extensions. Deliberately minimal: the point of replacing the embedded VS
 * Code is that a phone shouldn't pay for an IDE to read a diff.
 */
function baseExtensions({isDark, softWrap}: Readonly<{isDark: boolean; softWrap: boolean}>) {
    return [
        lineNumbers(),
        highlightActiveLineGutter(),
        foldGutter(),
        bracketMatching(),
        history(),
        keymap.of([
            ...defaultKeymap,
            ...historyKeymap,
        ]),
        ...(softWrap ? [EditorView.lineWrapping] : []),
        EditorState.readOnly.of(true),
        EditorView.theme(
            {
                ...editorSurfaceTheme(isDark),
                /*
                 * The chunk's own 6px of left padding is dropped because a normal line's text
                 * starts flush against the content edge, and 6px is enough to read as a stray extra
                 * indent level.
                 */
                '.cm-deletedChunk': {
                    paddingLeft: '0',
                },
                /* A hanging indent is only visible on a line that wraps. */
                ...(softWrap
                    ? {
                          /*
                           * The hanging indent is one flat amount for every line, applied in CSS.
                           * Matching each line's own indent instead would take a per-line
                           * decoration, and a decoration that changes how a line wraps changes its
                           * height — which is the number the side-by-side layout aligns its two
                           * editors on. When those heights were per line, the aligner drifted and
                           * the new side rendered no text at all.
                           */
                          '.cm-line': {
                              paddingLeft: `${hangingIndentColumns}ch`,
                              textIndent: `-${hangingIndentColumns}ch`,
                          },
                          /*
                           * A removed line in the inline layout is not a `.cm-line` — it is a div
                           * inside the deleted-chunk widget — so it needs the same indent stated
                           * again.
                           */
                          '.cm-deletedChunk > .cm-deletedLine': {
                              paddingLeft: `${hangingIndentColumns}ch`,
                              textIndent: `-${hangingIndentColumns}ch`,
                          },
                      }
                    : {}),
            },
            {
                dark: isDark,
            },
        ),
    ];
}

/**
 * Marks a line whose word-level highlight already covers everything on it. There the darker shade
 * says nothing the pale line tint doesn't, and a whole row of it reads as a second, louder
 * highlight, so the theme rules below flatten those lines back to the line tint alone.
 */
const wholeLineChangedClass = 'agent-storm-whole-line-changed';

/**
 * Read off the chunks rather than off the rendered spans, which is the only version of this that
 * holds: CodeMirror rebuilds a line's DOM whenever the highlighter catches up or the viewport
 * moves, and a class poked onto the element from outside the decoration system goes with it.
 */
function wholeLineChangedExtension({
    chunks,
    text,
    isOldSide,
}: Readonly<{
    chunks: ReadonlyArray<Chunk>;
    text: Text;
    isOldSide: boolean;
}>) {
    const from = isOldSide ? 'fromA' : 'fromB';
    const to = isOldSide ? 'toA' : 'toB';
    const lineDecoration = Decoration.line({
        class: wholeLineChangedClass,
    });
    const ranges = new RangeSetBuilder<Decoration>();
    chunks.forEach((chunk) => {
        const base = chunk[from];
        const end = chunk[to];
        /** A pure insertion has nothing in A, and a pure deletion has nothing in B. */
        if (base >= end) {
            return;
        }
        /** `toA`/`toB` land one past the last line's break, which already belongs to the next line. */
        const firstLineNumber = text.lineAt(Math.min(base, text.length)).number;
        const lastLineNumber = text.lineAt(Math.min(Math.max(base, end - 1), text.length)).number;
        const changes = chunk.changes.values();
        let change = changes.next().value;
        for (
            let lineNumber = firstLineNumber;
            lineNumber <= lastLineNumber && change;
            lineNumber++
        ) {
            const line = text.line(lineNumber);
            const firstCharacter = line.to - line.text.trimStart().length - base;
            const afterLastCharacter = line.from + line.text.trimEnd().length - base;
            if (firstCharacter >= afterLastCharacter) {
                continue;
            }

            let covered = firstCharacter;
            /** Changes are ordered. Keep the last covering change in case it spans the next line. */
            while (change && change[from] <= covered) {
                covered = Math.max(covered, change[to]);
                if (covered >= afterLastCharacter) {
                    ranges.add(line.from, line.from, lineDecoration);
                    break;
                }
                change = changes.next().value;
            }
        }
    });
    return EditorView.decorations.of(ranges.finish());
}

/**
 * The same flattening for the inline layout's removed lines, which no decoration can reach: they
 * live inside a widget CodeMirror builds itself. Reading the DOM is sound here in a way it is not
 * for real lines — a deletion widget's element is built once per chunk and cached, so no redraw
 * drops the class.
 */
function deletedLineFlattenExtension() {
    return ViewPlugin.fromClass(
        class {
            protected readonly measuredDeletedLines = new WeakSet<Element>();

            constructor(view: EditorView) {
                this.markLines(view);
            }

            public update(update: ViewUpdate) {
                if (update.docChanged || update.viewportChanged || update.geometryChanged) {
                    this.markLines(update.view);
                }
            }

            protected markLines(view: EditorView) {
                view.requestMeasure({
                    key: this,
                    read: () => {
                        const lines: {line: Element; isWhole: boolean}[] = [];
                        for (const line of view.contentDOM.querySelectorAll(
                            '.cm-deletedChunk > .cm-deletedLine',
                        )) {
                            if (!this.measuredDeletedLines.has(line)) {
                                lines.push({
                                    line,
                                    isWhole: isFullyDeletedLine(line),
                                });
                            }
                        }
                        return lines;
                    },
                    write: (lines) => {
                        lines.forEach(({line, isWhole}) => {
                            line.classList.toggle(wholeLineChangedClass, isWhole);
                            this.measuredDeletedLines.add(line);
                        });
                    },
                });
            }
        },
    );
}

function isFullyDeletedLine(line: Element) {
    let hasDeletion = false;
    const walker = line.ownerDocument.createTreeWalker(
        line,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION,
        {
            acceptNode(node) {
                if (node instanceof Element) {
                    if (node.classList.contains('cm-deletedText')) {
                        hasDeletion = true;
                        return NodeFilter.FILTER_REJECT;
                    }
                } else if (node.textContent?.trim()) {
                    return NodeFilter.FILTER_ACCEPT;
                }
                return NodeFilter.FILTER_SKIP;
            },
        },
    );
    return !walker.nextNode() && hasDeletion;
}

/**
 * Every within-line rule below has to name its editor's `cm-merge-a` / `cm-merge-b` class and use
 * the `background` shorthand. `@codemirror/merge`'s base theme styles `.cm-changedText` through
 * `&light.cm-merge-a .cm-changedText` with a `background:` gradient — three classes and a
 * shorthand, so a two-class `backgroundColor` here loses the cascade and gets reset to transparent
 * by the shorthand.
 */
function deletionColorTheme(isDark: boolean) {
    return EditorView.theme({
        '&.cm-merge-a .cm-changedLine': {
            background: colorsFor(isDark).removedLine,
        },
        '&.cm-merge-a .cm-changedText': {
            background: colorsFor(isDark).removedText,
        },
        [`&.cm-merge-a .cm-changedLine.${wholeLineChangedClass} .cm-changedText`]: {
            background: colorsFor(isDark).removedLine,
        },
    });
}

function insertionColorTheme(isDark: boolean) {
    return EditorView.theme({
        '&.cm-merge-b .cm-changedLine': {
            background: colorsFor(isDark).addedLine,
        },
        '&.cm-merge-b .cm-changedText': {
            background: colorsFor(isDark).addedText,
        },
        [`&.cm-merge-b .cm-changedLine.${wholeLineChangedClass} .cm-changedText`]: {
            background: colorsFor(isDark).addedLine,
        },
    });
}

/** The unified view stacks both sides in one `cm-merge-b` editor, so it needs both color families. */
function unifiedColorTheme(isDark: boolean) {
    return EditorView.theme({
        '& .cm-deletedChunk': {
            background: colorsFor(isDark).removedChunk,
        },
        '& .cm-deletedChunk .cm-deletedLine': {
            background: colorsFor(isDark).removedLine,
        },
        '& .cm-deletedChunk .cm-deletedText, &.cm-merge-b .cm-deletedText': {
            background: colorsFor(isDark).removedText,
        },
        '&.cm-merge-b .cm-insertedLine, &.cm-merge-b .cm-changedLine': {
            background: colorsFor(isDark).addedLine,
        },
        /**
         * A chunk small enough for CodeMirror to show old and new text on one line, rather than as
         * separate deleted and inserted lines. It is a new line carrying its old text inline, so it
         * takes the added tint and the removed words show through in red.
         */
        '&.cm-merge-b .cm-inlineChangedLine': {
            background: colorsFor(isDark).addedLine,
        },
        '&.cm-merge-b .cm-changedText': {
            background: colorsFor(isDark).addedText,
        },
        [`& .cm-deletedChunk .cm-deletedLine.${wholeLineChangedClass} .cm-deletedText`]: {
            background: colorsFor(isDark).removedLine,
        },
        [`&.cm-merge-b .cm-changedLine.${wholeLineChangedClass} .cm-changedText`]: {
            background: colorsFor(isDark).addedLine,
        },
    });
}

type DiffGeometryChangeListener = (view: EditorView, chunks: ReadonlyArray<Chunk>) => void;

/**
 * Build the diff editor into `parent`. Side-by-side uses a real {@link MergeView}; the inline layout
 * uses {@link unifiedMergeView}, a single editor with the old lines interleaved, because two
 * horizontally-scrolling code columns on a phone are unreadable.
 */
function mountDiffEditor({
    parent,
    root,
    oldContent,
    newContent,
    unified,
    collapseUnchanged,
    softWrap,
    chunks,
    oldText,
    newText,
    syntaxExtensions,
    isDark,
    isMobile,
    commentHandlers,
    onGeometryChange,
}: Readonly<{
    parent: HTMLElement;
    /**
     * CodeMirror measures against this root. It must be the shadow root the editor actually lives
     * in, or its cursor and scroll math is computed against the wrong tree.
     */
    root: ShadowRoot;
    oldContent: string;
    newContent: string;
    unified: boolean;
    /** Fold long unchanged runs between chunks behind a bar with expand buttons. */
    collapseUnchanged: boolean;
    /** Wrap long lines, rather than scrolling the code pane sideways. */
    softWrap: boolean;
    chunks: ReadonlyArray<Chunk>;
    /** Both sides as {@link Text}, which the caller already built to diff them. */
    oldText: Text;
    newText: Text;
    /** Grammar plus highlight style for this file's type, already resolved by the caller. */
    syntaxExtensions: ReadonlyArray<Extension>;
    /**
     * Theme mode to build the editor for. A change remounts the editor rather than reconfiguring
     * it: the merge view holds two editors plus its own gutter, and the mode changes about as often
     * as the user changes their mind about it.
     */
    isDark: boolean;
    /** Touch layout: bigger comment buttons. */
    isMobile: boolean;
    /** Omitted for a diff that takes no review comments: no comment buttons, no comments drawn. */
    commentHandlers?: DiffCommentHandlers | undefined;
    /**
     * Fired whenever the new side's layout changes — a resize, a width drag, anything that re-wraps
     * lines. The ruler's marks are pixel positions, so they go stale exactly when this fires.
     */
    onGeometryChange?: DiffGeometryChangeListener | undefined;
}>) {
    traceEditorPasses();
    /**
     * The `Text` objects are split on `\n` only, so a `\r` stays inside its line. CodeMirror also
     * splits a string document on `\r`, so content with one goes in as a string to keep its line
     * numbers matching the diff chunks, which are built from the `Text` objects.
     */
    const oldDoc = oldContent.includes('\r') ? oldContent : oldText;
    const newDoc = newContent.includes('\r') ? newContent : newText;
    const sharedExtensions = getOrSetFromMap(
        baseExtensionsBySettings,
        `${isDark}:${softWrap}`,
        () => {
            return baseExtensions({
                isDark,
                softWrap,
            });
        },
    );
    const colorThemes = colorThemesByMode[isDark ? 'dark' : 'light'];
    const reviewComments = commentHandlers
        ? reviewCommentExtension({
              isDark,
              isMobile,
              ...commentHandlers,
          })
        : [];
    const geometryListener = onGeometryChange
        ? EditorView.updateListener.of((update) => {
              if (update.geometryChanged) {
                  onGeometryChange(update.view, chunks);
              }
          })
        : [];

    if (unified) {
        const view = new EditorView({
            parent,
            root,
            doc: newDoc,
            extensions: [
                ...sharedExtensions,
                ...syntaxExtensions,
                getOrSetFromMap(colorThemes, unifiedColorTheme, () => {
                    return unifiedColorTheme(isDark);
                }),
                wholeLineChangedExtension({
                    chunks,
                    text: newText,
                    isOldSide: false,
                }),
                deletedLineFlattenExtension(),
                reviewComments,
                geometryListener,
                unifiedMergeView({
                    original: oldDoc,
                    /** Read-only pane: there is nothing to revert a chunk into. */
                    mergeControls: false,
                    diffConfig,
                }),
                ...(collapseUnchanged ? collapsedGapsExtension(isDark) : []),
            ],
        });
        return {
            view,
            destroy() {
                return view.destroy();
            },
        };
    }
    const merge = new MergeView({
        parent,
        root,
        a: {
            doc: oldDoc,
            extensions: [
                ...sharedExtensions,
                ...syntaxExtensions,
                getOrSetFromMap(colorThemes, deletionColorTheme, () => {
                    return deletionColorTheme(isDark);
                }),
                wholeLineChangedExtension({
                    chunks,
                    text: oldText,
                    isOldSide: true,
                }),
                ...(collapseUnchanged ? collapsedGapsExtension(isDark) : []),
            ],
        },
        b: {
            doc: newDoc,
            extensions: [
                ...sharedExtensions,
                ...syntaxExtensions,
                getOrSetFromMap(colorThemes, insertionColorTheme, () => {
                    return insertionColorTheme(isDark);
                }),
                wholeLineChangedExtension({
                    chunks,
                    text: newText,
                    isOldSide: false,
                }),
                reviewComments,
                geometryListener,
                ...(collapseUnchanged ? collapsedGapsExtension(isDark) : []),
            ],
        },
        gutter: true,
        diffConfig,
    });
    return {
        view: merge.b,
        destroy() {
            return merge.destroy();
        },
    };
}

/**
 * Everything the mounted editor displays. A change to any of it remounts the editor, and a poll
 * that changes none of it leaves the editor, and the reader's scroll position in it, alone.
 */
export type DiffEditorDisplay = Readonly<{
    /**
     * Which file is shown, so two files with identical contents still remount with their own
     * comment handlers.
     */
    fileKey: string;
    oldContent: string;
    newContent: string;
    unified: boolean;
    collapseUnchanged: boolean;
    softWrap: boolean;
    isDark: boolean;
    isMobile: boolean;
    syntaxExtensions: ReadonlyArray<Extension>;
    enableComments: boolean;
}>;

const diffEditorDisplayKeys = getObjectTypedKeys({
    fileKey: true,
    oldContent: true,
    newContent: true,
    unified: true,
    collapseUnchanged: true,
    softWrap: true,
    isDark: true,
    isMobile: true,
    syntaxExtensions: true,
    enableComments: true,
} satisfies Record<keyof DiffEditorDisplay, true>);

/**
 * {@link DiffCommentHandlers} that dispatch the comment events every element hosting a diff editor
 * defines, tagging added comments with `path`.
 */
export function createDiffCommentHandlers({
    dispatch,
    events,
    path,
}: Readonly<{
    dispatch: (event: Event) => unknown;
    events: Readonly<{
        addCommentRequested: new (init: {
            detail: AddCommentRequest & {
                path: string;
            };
        }) => Event;
        editCommentRequested: new (init: {detail: EditCommentRequest}) => Event;
        deleteCommentRequested: new (init: {detail: ReviewComment}) => Event;
    }>;
    path: string;
}>): DiffCommentHandlers {
    return {
        onAddComment(request) {
            dispatch(
                new events.addCommentRequested({
                    detail: {
                        ...request,
                        path,
                    },
                }),
            );
        },
        onEditComment(request) {
            dispatch(
                new events.editCommentRequested({
                    detail: request,
                }),
            );
        },
        onDeleteComment(comment) {
            dispatch(
                new events.deleteCommentRequested({
                    detail: comment,
                }),
            );
        },
    };
}

/** What {@link remountChangedDiffEditor} mounted, and the diff it built to do so. */
export type RenderedDiff = DiffEditorDisplay &
    Readonly<{
        chunks: ReadonlyArray<Chunk>;
        /** Both sides as {@link Text}, which the chunk offsets index into. */
        oldText: Text;
        newText: Text;
        /** Undefined when `skipEmptyDiff` left a diff with no changes unmounted. */
        editor: ReturnType<typeof mountDiffEditor> | undefined;
        /** The editor's current comment list, serialized. */
        shownCommentsKey: string;
    }>;

const emptyReviewCommentsKey = '[]';

/**
 * Mounts the diff editor into `parent` in place of whatever is there, unless `rendered` already
 * shows exactly `display`.
 *
 * @returns The new rendered diff, or undefined when nothing changed and the editor was left alone.
 */
export function remountChangedDiffEditor({
    parent,
    root,
    rendered,
    display,
    skipEmptyDiff,
    createCommentHandlers,
    onGeometryChange,
}: Readonly<{
    parent: HTMLElement;
    /** The shadow root `parent` lives in, which CodeMirror measures against. */
    root: ShadowRoot;
    rendered: RenderedDiff | undefined;
    display: DiffEditorDisplay;
    /** Leave a diff with no changes unmounted, for a caller that shows a note in its place. */
    skipEmptyDiff?: boolean | undefined;
    /** Called only when mounting an editor with comments enabled. */
    createCommentHandlers: () => DiffCommentHandlers;
    /** The chunks index the text shown by this editor. */
    onGeometryChange?: DiffGeometryChangeListener | undefined;
}>) {
    if (rendered && diffEditorDisplayKeys.every((key) => rendered[key] === display[key])) {
        return undefined;
    }
    const oldText =
        rendered?.oldContent === display.oldContent
            ? rendered.oldText
            : Text.of(display.oldContent.split('\n'));
    const isUnchanged = display.oldContent === display.newContent;
    const newText = isUnchanged
        ? oldText
        : rendered?.newContent === display.newContent
          ? rendered.newText
          : Text.of(display.newContent.split('\n'));
    const chunks =
        rendered?.oldText === oldText && rendered.newText === newText
            ? rendered.chunks
            : isUnchanged
              ? []
              : Chunk.build(oldText, newText, diffConfig);
    rendered?.editor?.destroy();
    parent.replaceChildren();
    return {
        ...display,
        chunks,
        oldText,
        newText,
        shownCommentsKey: emptyReviewCommentsKey,
        editor:
            skipEmptyDiff && !chunks.length
                ? undefined
                : mountDiffEditor({
                      parent,
                      root,
                      oldContent: display.oldContent,
                      newContent: display.newContent,
                      unified: display.unified,
                      collapseUnchanged: display.collapseUnchanged,
                      softWrap: display.softWrap,
                      chunks,
                      oldText,
                      newText,
                      syntaxExtensions: display.syntaxExtensions,
                      isDark: display.isDark,
                      isMobile: display.isMobile,
                      commentHandlers: display.enableComments ? createCommentHandlers() : undefined,
                      onGeometryChange,
                  }),
    };
}

const commentKeysByList = new WeakMap<ReadonlyArray<ReviewComment>, string>();

function readReviewCommentsKey(comments: ReadonlyArray<ReviewComment>) {
    if (!comments.length) {
        return emptyReviewCommentsKey;
    }
    const cached = commentKeysByList.get(comments);
    if (cached != undefined) {
        return cached;
    }
    const key = JSON.stringify(comments);
    commentKeysByList.set(comments, key);
    return key;
}

/**
 * Highlights the line the comment composer is writing about and draws `comments` under their lines,
 * dispatching only what changed.
 *
 * @returns `rendered` with `comments` recorded as shown, or undefined when they already were.
 */
export function syncDiffEditorComments({
    rendered,
    commentingLine,
    comments,
}: Readonly<{
    rendered: RenderedDiff | undefined;
    commentingLine: number | undefined;
    comments: ReadonlyArray<ReviewComment>;
}>) {
    const view = rendered?.editor?.view;
    if (!rendered?.enableComments || !view) {
        return undefined;
    }
    const lineChanged = view.state.field(commentingLineField, false) !== commentingLine;
    const commentsKey = readReviewCommentsKey(comments);
    const commentsChanged = rendered.shownCommentsKey !== commentsKey;
    if (!lineChanged && !commentsChanged) {
        return undefined;
    }
    const effects: StateEffect<unknown>[] = [];
    if (lineChanged) {
        effects.push(setCommentingLineEffect.of(commentingLine));
    }
    if (commentsChanged) {
        effects.push(setReviewCommentsEffect.of(comments));
    }
    view.dispatch({
        effects,
    });
    return commentsChanged
        ? {
              ...rendered,
              shownCommentsKey: commentsKey,
          }
        : undefined;
}

/**
 * Drops a diff editor's focus as soon as the reader scrolls `host`, which holds the editor in its
 * shadow root either directly or one custom element deeper. The cursor stays in the editor's
 * state.
 */
export function blurDiffEditorOnScroll(host: Readonly<HTMLElement>) {
    /**
     * CodeMirror re-sets a focused editor's DOM selection whenever scrolling redraws the lines
     * around its cursor, and Safari answers that by scrolling the caret back into view, so
     * scrolling past the cursor kept yanking the view back to it. Blurring alone leaves the DOM
     * selection behind: once the cursor's line scrolls out of the rendered viewport, WebKit moves
     * that selection onto `.cm-content` itself and Safari scrolls it into view, jumping to the top
     * of the file. Clearing it leaves nothing to scroll to, and the cursor still lives in the
     * editor's state.
     */
    function blurFocusedEditor() {
        const focused = host.shadowRoot?.activeElement;
        const editorContent = focused?.shadowRoot?.activeElement || focused;
        if (
            editorContent instanceof HTMLElement &&
            editorContent.classList.contains('cm-content')
        ) {
            editorContent.blur();
            editorContent.ownerDocument.getSelection()?.removeAllRanges();
        }
    }
    /**
     * Kept from reaching CodeMirror's `.cm-content`. Within 100ms of a wheel event CodeMirror
     * corrects its scroll anchor by writing `scrollTop` on an outer scroller (`vir-diff-review`, or
     * the split view's `.editor-host`), and during Safari's async scrolling that write lands on a
     * position the scroll has already left, throwing the view back hundreds of pixels.
     */
    host.addEventListener(
        'wheel',
        (event) => {
            event.stopPropagation();
            blurFocusedEditor();
        },
        {
            passive: true,
            capture: true,
        },
    );
    host.addEventListener('touchmove', blurFocusedEditor, {
        passive: true,
    });
}

/**
 * Each loaded diff's whitespace-folded old side. Folding runs a full line diff, and the pane
 * re-renders on every editor geometry change while scrolling, so recomputing it per render stalls
 * the scroll. File reads keep the same contents object while their results match.
 */
const foldedOldContents = new WeakMap<Readonly<{oldContent: string; newContent: string}>, string>();

/** The old side as the editor should diff it, which is not the file's real old text. */
export function toDisplayedOldContent({
    content,
    hideWhitespace,
}: Readonly<{
    content: Readonly<{oldContent: string; newContent: string}>;
    hideWhitespace: boolean;
}>) {
    if (!hideWhitespace) {
        return content.oldContent;
    }
    const cached = foldedOldContents.get(content);
    if (cached != undefined) {
        return cached;
    }
    const folded = foldWhitespaceOnlyChanges({
        oldContent: content.oldContent,
        newContent: content.newContent,
    });
    foldedOldContents.set(content, folded);
    return folded;
}
