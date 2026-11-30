import {
    GitHubCommentTarget,
    type GitHubComment,
    type GitHubReaction,
    type GitHubReviewThread,
    type PluginCallRequest,
} from '@agent-storm/common';
import {extractErrorMessage} from '@augment-vir/common';
import {type reviewApi} from '../../review-api.js';
import {reviewClient} from '../../util/review-client.js';
import {
    hasViewerReacted,
    type PendingReactions,
    type ReactionError,
    type ReactionRequest,
} from './review-pane-reactions.js';

type ResolveThreadRequest = Readonly<
    PluginCallRequest<typeof reviewApi, 'setGitHubThreadResolved'>
>;

/** The conversation list's unsent and in-flight replies, resolves, and reactions. */
export function createConversationState() {
    const pendingResolved: Partial<Record<string, ResolveThreadRequest>> = {};
    const pendingReactions: Partial<Record<string, PendingReactions>> = {};
    return {
        /** Unsent reply text, by review thread id. */
        replyDrafts: {} as Partial<Record<string, string>>,
        sendingReplyThreadId: '',
        /** Resolve toggles the UI already shows but GitHub may not have yet, by review thread id. */
        pendingResolved,
        /** Resolve toggles run one at a time so a burst of clicks doesn't hit GitHub at once. */
        resolveQueue: Promise.resolve() as Promise<void>,
        queuedResolveCount: 0,
        /** A failed reply or resolve toggle, shown under the thread's reply box. */
        replyError: undefined as
            | {
                  threadId: string;
                  message: string;
              }
            | undefined,
        /** By comment id. */
        pendingReactions,
        /** Reaction toggles run one at a time so a burst of clicks doesn't hit GitHub at once. */
        reactionQueue: Promise.resolve() as Promise<void>,
        queuedReactionCount: 0,
        reactionError: undefined as ReactionError | undefined,
        /**
         * Unsaved edits of the viewer's own comments, by comment id. A comment with one is open for
         * editing.
         */
        editDrafts: {} as Partial<Record<string, string>>,
        savingEditCommentId: '',
        editError: undefined as
            | {
                  commentId: string;
                  message: string;
              }
            | undefined,
    };
}

export type ConversationState = ReturnType<typeof createConversationState>;

/**
 * The conversation list's replies, edits, resolves, and reactions. Each one that lands calls
 * `refreshPr` so the list shows GitHub's copy.
 */
export function createConversationActions({
    state,
    updateState,
    refreshPr,
}: Readonly<{
    state: Readonly<ConversationState>;
    updateState: (newState: Partial<ConversationState>) => void;
    refreshPr: () => Promise<void>;
}>) {
    async function sendReaction(request: ReactionRequest) {
        try {
            await reviewClient.call('setGitHubReaction', request);
        } catch (error) {
            if (state.pendingReactions[request.subjectId]?.[request.reaction] === request) {
                updateState({
                    pendingReactions: {
                        ...state.pendingReactions,
                        [request.subjectId]: {
                            ...state.pendingReactions[request.subjectId],
                            [request.reaction]: undefined,
                        },
                    },
                    reactionError: {
                        commentId: request.subjectId,
                        message: extractErrorMessage(error),
                    },
                });
            }
        }
        updateState({
            queuedReactionCount: state.queuedReactionCount - 1,
        });
        if (state.queuedReactionCount) {
            return;
        }
        await refreshPr();
        /** A click that landed during the refresh still needs its own override. */
        if (!state.queuedReactionCount) {
            updateState({
                pendingReactions: {},
            });
        }
    }

    function toggleReaction(comment: Readonly<GitHubComment>, reaction: GitHubReaction) {
        const request = {
            subjectId: comment.id,
            reaction,
            add: !hasViewerReacted({
                comment,
                reaction,
                pending: state.pendingReactions[comment.id],
            }),
        };
        updateState({
            pendingReactions: {
                ...state.pendingReactions,
                [comment.id]: {
                    ...state.pendingReactions[comment.id],
                    [reaction]: request,
                },
            },
            reactionError:
                state.reactionError?.commentId === comment.id ? undefined : state.reactionError,
            queuedReactionCount: state.queuedReactionCount + 1,
            reactionQueue: state.reactionQueue.then(async () => {
                await sendReaction(request);
            }),
        });
    }

    async function sendReply(threadId: string) {
        const body = state.replyDrafts[threadId]?.trim();
        if (!body || state.sendingReplyThreadId) {
            return;
        }
        updateState({
            sendingReplyThreadId: threadId,
            replyError: undefined,
        });
        try {
            await reviewClient.call('postGitHubComment', {
                target: GitHubCommentTarget.Thread,
                subjectId: threadId,
                body,
            });
            updateState({
                replyDrafts: {
                    ...state.replyDrafts,
                    [threadId]: '',
                },
            });
            await refreshPr();
        } catch (error) {
            updateState({
                replyError: {
                    threadId,
                    message: extractErrorMessage(error),
                },
            });
        } finally {
            updateState({
                sendingReplyThreadId: '',
            });
        }
    }

    function setEditDraft({
        commentId,
        draft,
    }: Readonly<{
        commentId: string;
        /** Undefined closes the editor. */
        draft: string | undefined;
    }>) {
        updateState({
            editDrafts: {
                ...state.editDrafts,
                [commentId]: draft,
            },
            editError: state.editError?.commentId === commentId ? undefined : state.editError,
        });
    }

    async function saveEdit(commentId: string) {
        const body = state.editDrafts[commentId]?.trim();
        if (!body || state.savingEditCommentId) {
            return;
        }
        updateState({
            savingEditCommentId: commentId,
            editError: undefined,
        });
        try {
            await reviewClient.call('editGitHubThreadComment', {
                commentId,
                body,
            });
            /** The editor stays open until the refresh lands so the old body doesn't flash back. */
            await refreshPr();
            updateState({
                editDrafts: {
                    ...state.editDrafts,
                    [commentId]: undefined,
                },
            });
        } catch (error) {
            updateState({
                editError: {
                    commentId,
                    message: extractErrorMessage(error),
                },
            });
        } finally {
            updateState({
                savingEditCommentId: '',
            });
        }
    }

    function isThreadResolved(thread: Readonly<GitHubReviewThread>) {
        return state.pendingResolved[thread.id]?.resolved ?? thread.isResolved;
    }

    async function sendThreadResolved(request: ResolveThreadRequest) {
        try {
            await reviewClient.call('setGitHubThreadResolved', request);
        } catch (error) {
            if (state.pendingResolved[request.threadId] === request) {
                updateState({
                    pendingResolved: {
                        ...state.pendingResolved,
                        [request.threadId]: undefined,
                    },
                    replyError: {
                        threadId: request.threadId,
                        message: extractErrorMessage(error),
                    },
                });
            }
        }
        updateState({
            queuedResolveCount: state.queuedResolveCount - 1,
        });
        if (state.queuedResolveCount) {
            return;
        }
        await refreshPr();
        /** A click that landed during the refresh still needs its own override. */
        if (!state.queuedResolveCount) {
            updateState({
                pendingResolved: {},
            });
        }
    }

    function toggleThreadResolved(thread: Readonly<GitHubReviewThread>) {
        const request = {
            threadId: thread.id,
            resolved: !isThreadResolved(thread),
        };
        updateState({
            pendingResolved: {
                ...state.pendingResolved,
                [thread.id]: request,
            },
            replyError: state.replyError?.threadId === thread.id ? undefined : state.replyError,
            queuedResolveCount: state.queuedResolveCount + 1,
            resolveQueue: state.resolveQueue.then(async () => {
                await sendThreadResolved(request);
            }),
        });
    }

    return {
        toggleReaction,
        sendReply,
        setEditDraft,
        saveEdit,
        isThreadResolved,
        toggleThreadResolved,
    };
}
