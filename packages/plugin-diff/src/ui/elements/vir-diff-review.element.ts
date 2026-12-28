import {type GitDiffSide, type ReviewComment} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {getObjectTypedKeys, pickObjectKeys} from '@augment-vir/common';
import {css, guard, html, keyed, nothing, ref, repeat, type HtmlInterpolation} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {type GitDiffFile} from '../../diff-api.js';
import {type RenderDiffCodeView} from '../../util/diff-code-view.js';
import {blurDiffEditorOnScroll} from './diff-editor.js';
import {emptyReviewComments, getReviewCommentLookup} from './diff-pane-comments.js';
import {probeScrollJumps} from './diff-scroll-probe.js';
import {VirDiffReviewFile} from './vir-diff-review-file.element.js';

/**
 * Files the review mounts before the user scrolls near its end. Each file is cheap until it scrolls
 * into view, but a working tree with thousands of untracked files still froze the page just
 * creating one element per file.
 */
const reviewPageSize = 100;

const shownFilesBySnapshot = new WeakMap<ReadonlyArray<GitDiffFile>, ReadonlyArray<GitDiffFile>>();

function readShownReviewFiles(files: ReadonlyArray<GitDiffFile>, shownFileCount: number) {
    if (files.length <= shownFileCount) {
        return files;
    }
    const cached = shownFilesBySnapshot.get(files);
    if (cached?.length === shownFileCount) {
        return cached;
    }
    const shownFiles = files.slice(0, shownFileCount);
    shownFilesBySnapshot.set(files, shownFiles);
    return shownFiles;
}

const renamedFileKeys = new WeakMap<Readonly<GitDiffFile>, string>();

function readFileKey(file: Readonly<GitDiffFile>) {
    const oldPath = file.oldPath;
    if (oldPath == undefined) {
        return file.path;
    }
    const cached = renamedFileKeys.get(file);
    if (cached != undefined) {
        return cached;
    }
    /** Git file paths cannot contain NUL. */
    const key = `${file.path}\0${oldPath}`;
    renamedFileKeys.set(file, key);
    return key;
}

type ReviewFileInputs = Readonly<typeof VirDiffReviewFile.InputsType>;
type SharedFileInputs = Omit<
    ReviewFileInputs,
    'file' | 'reviewComments' | 'commentingLine' | 'explanation'
>;
type ReviewFileBinding = Readonly<{
    inputs: ReviewFileInputs;
    binding: HtmlInterpolation;
}>;

const copiedFileInputKeys = getObjectTypedKeys({
    folder: true,
    side: true,
    baseCommit: true,
    headCommit: true,
    hideWhitespace: true,
    unified: true,
    collapseUnchanged: true,
    softWrap: true,
    isDark: true,
    isMobile: true,
    enableComments: true,
    renderCodeView: true,
} satisfies Record<keyof Omit<SharedFileInputs, 'scrollRoot' | 'isExplanationShown'>, true>);

const sharedFileInputsByHost = new WeakMap<
    Element,
    Readonly<{
        inputs: SharedFileInputs;
        scope: string;
        rowsByFile: WeakMap<Readonly<GitDiffFile>, ReviewFileBinding>;
    }>
>();

type PendingStageScroll = Readonly<{
    stagedPath: string;
    nextPath: string;
}>;

const scheduledStageScrolls = new WeakSet<PendingStageScroll>();
const stagedFilePresenceByScroll = new WeakMap<
    PendingStageScroll,
    Readonly<{files: ReadonlyArray<GitDiffFile>; isPresent: boolean}>
>();

function isStagedFilePresent(scroll: PendingStageScroll, files: ReadonlyArray<GitDiffFile>) {
    const cached = stagedFilePresenceByScroll.get(scroll);
    if (cached?.files === files) {
        return cached.isPresent;
    }
    const isPresent = files.some((file) => file.path === scroll.stagedPath);
    stagedFilePresenceByScroll.set(scroll, {
        files,
        isPresent,
    });
    return isPresent;
}

const explanationHeightProperty =
    VirDiffReviewFile.cssVars['vir-diff-review-file-explanation-max-height'].name.cssText;

/**
 * Every changed file on one side, stacked in one scroll the way a pull request review reads, each
 * in the same diff editor the pane shows for a single file. The files' own events
 * ({@link VirDiffReviewFile}) bubble out of this element, so listen for them here.
 */
export const VirDiffReview = defineAppElement<{
    folder: string;
    side: GitDiffSide;
    /** The status's `pullRequestBase`, which a pull request side's files are read against. */
    baseCommit: string | undefined;
    headCommit: string | undefined;
    files: ReadonlyArray<GitDiffFile>;
    hideWhitespace: boolean;
    unified: boolean;
    collapseUnchanged: boolean;
    softWrap: boolean;
    isDark: boolean;
    isMobile: boolean;
    reviewComments: ReadonlyArray<ReviewComment>;
    enableComments: boolean;
    /** Where the open comment composer is writing, if anywhere. */
    commentingPath: string | undefined;
    commentingLine: number | undefined;
    /** Draws each file's diff instead of the built-in CodeMirror view. */
    renderCodeView?: RenderDiffCodeView | undefined;
    /**
     * The manual-review skill's explanation of each file, keyed by path, shown beside it. Undefined
     * shows none.
     */
    fileExplanations?: Readonly<Record<string, string>> | undefined;
}>()({
    tagName: 'vir-diff-review',
    state() {
        return {
            /**
             * Set by a file's stage button: once the staged file leaves the list, the file after it
             * is scrolled to the top so the next thing to read is right there.
             */
            pendingScroll: undefined as PendingStageScroll | undefined,
            shownFileCount: reviewPageSize,
            /** Mounts the next page of files once the marker after the last one nears the screen. */
            setLoadMoreMarker: undefined as ((element: Element | undefined) => void) | undefined,
            disposeReview: undefined as (() => void) | undefined,
        };
    },
    init({host, inputs, state, updateState}) {
        blurDiffEditorOnScroll(host);
        probeScrollJumps(host, 'review');
        const resizeObserver = new ResizeObserver((entries) => {
            const height = entries.at(-1)?.contentRect.height;
            if (height != undefined) {
                host.style.setProperty(explanationHeightProperty, height ? `${height}px` : '');
            }
        });
        resizeObserver.observe(host);
        let loadMoreMarker: Element | undefined;
        let loadMoreObserver: IntersectionObserver | undefined = new IntersectionObserver(
            (entries) => {
                if (
                    entries.some(
                        ({target, isIntersecting}) => target === loadMoreMarker && isIntersecting,
                    )
                ) {
                    setLoadMoreMarker(undefined);
                    updateState({
                        shownFileCount: state.shownFileCount + reviewPageSize,
                    });
                }
            },
            {
                root: host,
                rootMargin: '1000px 0px',
            },
        );

        function setLoadMoreMarker(element: Element | undefined) {
            if (!loadMoreObserver || element === loadMoreMarker) {
                return;
            }
            if (loadMoreMarker) {
                loadMoreObserver.unobserve(loadMoreMarker);
            }
            loadMoreMarker = element;
            if (element) {
                loadMoreObserver.observe(element);
            }
        }

        function recordStageScroll(event: Event) {
            if (!(event instanceof VirDiffReviewFile.events.stageFile)) {
                return;
            }
            const index = inputs.files.findIndex((file) => file.path === event.detail.path);
            const nextPath = index < 0 ? undefined : inputs.files[index + 1]?.path;
            updateState({
                pendingScroll: nextPath
                    ? {
                          stagedPath: event.detail.path,
                          nextPath,
                      }
                    : undefined,
            });
        }
        host.shadowRoot.addEventListener(
            VirDiffReviewFile.events.stageFile.type,
            recordStageScroll,
        );
        updateState({
            setLoadMoreMarker,
            disposeReview() {
                resizeObserver.disconnect();
                loadMoreObserver?.disconnect();
                loadMoreObserver = undefined;
                loadMoreMarker = undefined;
                host.shadowRoot.removeEventListener(
                    VirDiffReviewFile.events.stageFile.type,
                    recordStageScroll,
                );
            },
        });
    },
    cleanup({host, state}) {
        state.disposeReview?.();
        host.style.removeProperty(explanationHeightProperty);
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            min-width: 0;
            min-height: 0;
            overflow: auto;
        }

        .note {
            padding: 8px 10px;
            font-size: 11px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, host}) {
        const pendingScroll = state.pendingScroll;
        if (
            pendingScroll &&
            !scheduledStageScrolls.has(pendingScroll) &&
            !isStagedFilePresent(pendingScroll, inputs.files)
        ) {
            scheduledStageScrolls.add(pendingScroll);
            /** After this render commits, so the staged file's editor is already gone. */
            requestAnimationFrame(() => {
                scheduledStageScrolls.delete(pendingScroll);
                if (
                    state.pendingScroll !== pendingScroll ||
                    isStagedFilePresent(pendingScroll, inputs.files)
                ) {
                    return;
                }
                updateState({
                    pendingScroll: undefined,
                });
                const element = host.shadowRoot.querySelector(
                    `${VirDiffReviewFile.tagName}[data-path="${CSS.escape(pendingScroll.nextPath)}"]`,
                );
                if (element instanceof HTMLElement) {
                    host.scrollTop +=
                        element.getBoundingClientRect().top - host.getBoundingClientRect().top;
                }
            });
        }
        if (!inputs.files.length) {
            return html`
                <div class="note">Nothing to review on this side.</div>
            `;
        }
        const findFileComments = inputs.reviewComments.length
            ? getReviewCommentLookup(inputs.reviewComments)
            : undefined;
        const isExplanationShown = !!inputs.fileExplanations;
        const cachedSharedFileInputs = sharedFileInputsByHost.get(host);
        const shared =
            cachedSharedFileInputs &&
            cachedSharedFileInputs.inputs.isExplanationShown === isExplanationShown &&
            copiedFileInputKeys.every((key) => {
                return cachedSharedFileInputs.inputs[key] === inputs[key];
            })
                ? cachedSharedFileInputs
                : {
                      inputs: {
                          ...pickObjectKeys(inputs, copiedFileInputKeys),
                          scrollRoot: host,
                          isExplanationShown,
                      },
                      rowsByFile: new WeakMap<Readonly<GitDiffFile>, ReviewFileBinding>(),
                      /**
                       * A partially staged file can have a different diff for the same path on each
                       * side.
                       */
                      scope: JSON.stringify([
                          inputs.folder,
                          inputs.side,
                          inputs.baseCommit,
                          inputs.headCommit,
                      ]),
                  };
        if (shared !== cachedSharedFileInputs) {
            sharedFileInputsByHost.set(host, shared);
        }
        const commentingPath =
            inputs.commentingLine == undefined ? undefined : inputs.commentingPath;
        const rows = guard(
            [
                inputs.files,
                shared,
                findFileComments,
                commentingPath,
                inputs.commentingLine,
                inputs.fileExplanations,
                state.shownFileCount,
            ],
            () => {
                return keyed(
                    shared.scope,
                    repeat(
                        readShownReviewFiles(inputs.files, state.shownFileCount),
                        readFileKey,
                        (file) => {
                            const reviewComments =
                                findFileComments?.(file.path) || emptyReviewComments;
                            const commentingLine =
                                commentingPath === file.path ? inputs.commentingLine : undefined;
                            const explanation = inputs.fileExplanations?.[file.path];
                            const cached = shared.rowsByFile.get(file);
                            if (
                                cached?.inputs.reviewComments === reviewComments &&
                                cached.inputs.commentingLine === commentingLine &&
                                cached.inputs.explanation === explanation
                            ) {
                                return cached.binding;
                            }
                            const rowInputs = {
                                ...shared.inputs,
                                file,
                                reviewComments,
                                commentingLine,
                                explanation,
                            };
                            const binding = guard([rowInputs], () => {
                                return html`
                                    <${VirDiffReviewFile.assign(rowInputs)}
                                        data-path=${file.path}
                                    ></${VirDiffReviewFile}>
                                `;
                            });
                            shared.rowsByFile.set(file, {
                                inputs: rowInputs,
                                binding,
                            });
                            return binding;
                        },
                    ),
                );
            },
        );
        const hiddenFileCount = inputs.files.length - state.shownFileCount;
        return html`
            ${rows}
            ${hiddenFileCount > 0
                ? keyed(
                      /** A fresh marker per page, so one already on screen reports again. */
                      state.shownFileCount,
                      html`
                          <div class="note" ${ref(state.setLoadMoreMarker)}>
                              ${hiddenFileCount} more files load as you scroll.
                          </div>
                      `,
                  )
                : nothing}
        `;
    },
});
