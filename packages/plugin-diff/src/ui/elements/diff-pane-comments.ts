import {type ReviewComment} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {type AddCommentRequest, type EditCommentRequest} from './diff-editor-comments.js';
import {type DiffPaneContext} from './diff-pane-controller.js';
import {deleteReviewComment, saveReviewComment} from './diff-pane-requests.js';

export const emptyReviewComments: ReadonlyArray<ReviewComment> = [];
const reviewCommentLookups = new WeakMap<
    ReadonlyArray<ReviewComment>,
    (path: string | undefined) => ReadonlyArray<ReviewComment>
>();

function readEmptyReviewComments() {
    return emptyReviewComments;
}

function createReviewCommentLookup(comments: ReadonlyArray<ReviewComment>) {
    if (check.isLengthExactly(comments, 1)) {
        const commentPath = comments[0].path;
        return (path: string | undefined) => {
            return path === commentPath ? comments : emptyReviewComments;
        };
    }
    const commentsByPath = Map.groupBy(comments, ({path}) => path);
    return (path: string | undefined) => {
        return (path == undefined ? undefined : commentsByPath.get(path)) || emptyReviewComments;
    };
}

export function getReviewCommentLookup(comments: ReadonlyArray<ReviewComment>) {
    if (!comments.length) {
        return readEmptyReviewComments;
    }
    const cached = reviewCommentLookups.get(comments);
    if (cached) {
        return cached;
    }
    const lookup = createReviewCommentLookup(comments);
    reviewCommentLookups.set(comments, lookup);
    return lookup;
}

/** The review comment draft's lifecycle, and comment deletes, for `vir-diff-pane`. */
export function createDiffPaneComments({inputs, state, updateState}: DiffPaneContext) {
    /** Opens the composer beside the clicked button, kept inside the viewport. */
    function openCommentDraft({
        path,
        lineNumber,
        anchor,
        lineBottom,
        comment,
    }: Readonly<
        AddCommentRequest & {
            path: string;
            comment?: ReviewComment | undefined;
        }
    >) {
        updateState({
            commentDraft: {
                x: Math.max(8, Math.min(anchor.right + 4, window.innerWidth - 368)),
                y: Math.max(8, Math.min(lineBottom + 2, window.innerHeight - 220)),
                path,
                line: lineNumber,
                commentId: comment?.id,
                body: comment?.body || '',
                isSaving: false,
                error: undefined,
            },
        });
    }

    function openEditCommentDraft({comment, anchor, lineBottom}: Readonly<EditCommentRequest>) {
        openCommentDraft({
            path: comment.path,
            lineNumber: comment.line,
            anchor,
            lineBottom,
            comment,
        });
    }

    /**
     * Show the comment list a write returned, unless the pane moved to another folder while it ran.
     * A poll that read the list before the write would otherwise land after it and put the old list
     * back, so every read already started is marked outdated.
     */
    function showWrittenComments({
        folder,
        reviewComments,
    }: Readonly<{
        folder: string;
        reviewComments: ReadonlyArray<ReviewComment>;
    }>) {
        if (state.armedFolder !== folder || inputs.folder !== folder) {
            return;
        }
        updateState({
            reviewComments,
            firstCurrentRead: state.readsStarted + 1,
        });
    }

    function closeCommentDraft() {
        updateState({
            commentDraft: undefined,
        });
    }

    async function saveCommentDraft() {
        const draft = state.commentDraft;
        const folder = inputs.folder;
        if (!draft || draft.isSaving || !draft.body.trim()) {
            return;
        }
        const savingDraft = {
            ...draft,
            isSaving: true,
            error: undefined,
        };
        updateState({
            commentDraft: savingDraft,
        });
        function isCurrentDraft() {
            return inputs.folder === folder && state.commentDraft === savingDraft;
        }
        try {
            showWrittenComments({
                folder,
                reviewComments: await saveReviewComment({
                    folder,
                    draft,
                }),
            });
            if (isCurrentDraft()) {
                closeCommentDraft();
            }
        } catch (error) {
            if (isCurrentDraft()) {
                updateState({
                    commentDraft: {
                        ...savingDraft,
                        isSaving: false,
                        error: extractErrorMessage(error),
                    },
                });
            }
        }
    }

    async function onDeleteComment(comment: Readonly<ReviewComment>) {
        if (!window.confirm('Delete this review comment?')) {
            return;
        }
        const folder = inputs.folder;
        try {
            showWrittenComments({
                folder,
                reviewComments: await deleteReviewComment({
                    folder,
                    id: comment.id,
                }),
            });
        } catch (error) {
            window.alert(extractErrorMessage(error));
        }
    }

    function setCommentBody(body: string) {
        if (state.commentDraft && !state.commentDraft.isSaving) {
            updateState({
                commentDraft: {
                    ...state.commentDraft,
                    body,
                },
            });
        }
    }

    return {
        openCommentDraft,
        openEditCommentDraft,
        closeCommentDraft,
        saveCommentDraft,
        onDeleteComment,
        setCommentBody,
    };
}
