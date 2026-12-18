// cspell:words meslo menlo

import {
    type GitHubReviewThread,
    type PushEvent,
    type ReviewPr,
    type ReviewQueuePr,
    type ReviewRequestEvent,
} from '@agent-storm/common';
import {defineAppElement, spinAnimationCss, spinKeyframesCss} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {getOrSet, getOrSetFromMap, type SelectFrom} from '@augment-vir/common';
import {css, html, listen, nothing, repeat} from 'element-vir';
import {createSizedIcon, LucideLoaderIcon, ViraDropdown, ViraIcon} from 'vira';
import {type PrReviewsObservable} from '../../util/pr-reviews.js';
import {relativeTime} from '../../util/relative-time.js';
import {ConversationSortOrder, reviewMemory} from '../../util/review-memory.js';
import {
    createConversationActions,
    createConversationState,
} from './review-pane-conversation-actions.js';
import {loadReviewPanePr} from './review-pane-load.js';
import {commentHeaderStyles, messageStyles} from './review-pane-styles.js';
import {VirReviewPaneComment} from './vir-review-pane-comment.element.js';
import {VirReviewPaneReply} from './vir-review-pane-reply.element.js';
import {VirReviewPaneReview} from './vir-review-pane-review.element.js';
import {VirReviewPaneThread} from './vir-review-pane-thread.element.js';

const loaderIcon = createSizedIcon(LucideLoaderIcon, 14);

/** Multiplies an oldest-first comparison. */
const conversationSortDirections: Record<ConversationSortOrder, number> = {
    [ConversationSortOrder.NewestFirst]: -1,
    [ConversationSortOrder.OldestFirst]: 1,
};

function buildConversationTimeline({threads, reviews, reviewRequests, pushes}: Readonly<ReviewPr>) {
    const oldestFirst: ({id: string; createdAt: string} & (
        | {thread: ReviewPr['threads'][number]}
        | {review: ReviewPr['reviews'][number]}
        | {request: ReviewPr['reviewRequests'][number]}
        | {push: ReviewPr['pushes'][number]}
    ))[] = [];
    threads.forEach((thread) => {
        oldestFirst.push({
            id: thread.id,
            createdAt: thread.comments[0]?.createdAt || '',
            thread,
        });
    });
    reviews.forEach((review) => {
        oldestFirst.push({
            id: review.id,
            createdAt: review.createdAt,
            review,
        });
    });
    reviewRequests.forEach((request) => {
        oldestFirst.push({
            id: request.id,
            createdAt: request.createdAt,
            request,
        });
    });
    pushes.forEach((push) => {
        oldestFirst.push({
            id: push.id,
            createdAt: push.createdAt,
            push,
        });
    });
    /** GitHub's UTC ISO 8601 timestamps sort chronologically as plain strings. */
    oldestFirst.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
    if (pushes.length < 2) {
        return oldestFirst;
    }
    /**
     * A run of pushes from one author reads as a single push, shown as the run's latest push (its
     * time and whether it was forced). `collapsed` stays undefined until a run is found, so the
     * sorted array is returned as is when nothing collapses.
     */
    let collapsed: typeof oldestFirst | undefined;
    oldestFirst.forEach((entry, index) => {
        const next = oldestFirst[index + 1];
        if ('push' in entry && next && 'push' in next && next.push.pusher === entry.push.pusher) {
            collapsed ||= oldestFirst.slice(0, index);
        } else {
            collapsed?.push(entry);
        }
    });
    return collapsed || oldestFirst;
}

const conversationTimelinesByPr = new WeakMap<
    Readonly<ReviewPr>,
    Partial<Record<ConversationSortOrder, ReturnType<typeof buildConversationTimeline>>>
>();

function readConversationTimeline(pr: Readonly<ReviewPr>, sortOrder: ConversationSortOrder) {
    const timelines = getOrSetFromMap(conversationTimelinesByPr, pr, () => {
        return {};
    });
    const oldestFirst = getOrSet(timelines, ConversationSortOrder.OldestFirst, () => {
        return buildConversationTimeline(pr);
    });
    return getOrSet(timelines, sortOrder, () => {
        return oldestFirst.toSorted((first, second) => {
            return (
                conversationSortDirections[sortOrder] *
                first.createdAt.localeCompare(second.createdAt)
            );
        });
    });
}

/**
 * The PR's review threads, reviews, and review requests in one sorted list. Owns every reply, edit,
 * resolve, and reaction sent from it.
 */
export const VirReviewPaneConversations = defineAppElement<{
    pullRequest: Readonly<
        SelectFrom<ReviewQueuePr, {owner: true; repoName: true; number: true; branchName: true}>
    >;
    /** Reloaded after each reply, resolve, or reaction. */
    prReviews: PrReviewsObservable;
    /** Undefined until the PR's first fetch lands. */
    prDetails: Readonly<ReviewPr> | undefined;
    loadError: string;
}>()({
    tagName: 'vir-review-pane-conversations',
    state() {
        return {
            ...createConversationState(),
            sortOrder: reviewMemory.conversationSortOrder.read(),
            removeSortOrderListener: undefined as (() => void) | undefined,
        };
    },
    init({updateState}) {
        updateState({
            removeSortOrderListener: reviewMemory.conversationSortOrder.subscribe((sortOrder) => {
                updateState({
                    sortOrder,
                });
            }),
        });
    },
    cleanup({state}) {
        state.removeSortOrderListener?.();
    },
    styles: css`
        :host {
            width: 1000px;
            max-width: 100%;
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        ${commentHeaderStyles}
        ${messageStyles}
        ${spinKeyframesCss}

        .loading {
            display: flex;
            align-items: center;
            gap: 4px;

            & > ${ViraIcon} {
                ${spinAnimationCss}
            }
        }

        h3 {
            margin: 0;
            font-size: 14px;
        }

        .threads-header {
            display: flex;
            align-items: center;
            gap: 8px;
        }

        .review-request {
            padding: 0 8px;
        }

        .commit-hash {
            font-family: 'MesloLGS NF', Menlo, monospace;
        }
    `,
    render({inputs, state, updateState, host}) {
        const actions = createConversationActions({
            state,
            updateState,
            async refreshPr() {
                await loadReviewPanePr({
                    prReviews: inputs.prReviews,
                    pullRequest: inputs.pullRequest,
                    forceRefresh: true,
                });
            },
        });

        function renderThread(thread: Readonly<GitHubReviewThread>) {
            return html`
                <${VirReviewPaneThread.assign({
                    thread,
                    isResolved: actions.isThreadResolved(thread),
                    replyDraft: state.replyDrafts[thread.id] || '',
                    isSendingReply: state.sendingReplyThreadId === thread.id,
                    isAnyReplySending: !!state.sendingReplyThreadId,
                    replyError:
                        state.replyError?.threadId === thread.id
                            ? state.replyError.message
                            : undefined,
                    pendingReactions: state.pendingReactions,
                    reactionError: state.reactionError,
                    editDrafts: state.editDrafts,
                    savingEditCommentId: state.savingEditCommentId,
                    editError: state.editError,
                })}
                    ${listen(VirReviewPaneThread.events.expandAllRequested, () => {
                        host.shadowRoot
                            .querySelectorAll(VirReviewPaneThread.tagName)
                            .forEach((threadElement) => {
                                threadElement.shadowRoot
                                    ?.querySelector('details')
                                    ?.setAttribute('open', '');
                            });
                    })}
                    ${listen(VirReviewPaneReply.events.draftChanged, (event) => {
                        updateState({
                            replyDrafts: {
                                ...state.replyDrafts,
                                [thread.id]: event.detail,
                            },
                        });
                    })}
                    ${listen(VirReviewPaneReply.events.replySubmitted, async () => {
                        await actions.sendReply(thread.id);
                    })}
                    ${listen(VirReviewPaneReply.events.resolveToggled, () => {
                        actions.toggleThreadResolved(thread);
                    })}
                    ${listen(VirReviewPaneComment.events.reactionToggled, (event) => {
                        actions.toggleReaction(event.detail.comment, event.detail.reaction);
                    })}
                    ${listen(VirReviewPaneComment.events.editDraftChanged, (event) => {
                        actions.setEditDraft(event.detail);
                    })}
                    ${listen(VirReviewPaneComment.events.editSubmitted, async (event) => {
                        await actions.saveEdit(event.detail);
                    })}
                ></${VirReviewPaneThread}>
            `;
        }

        function renderReviewRequest(request: Readonly<ReviewRequestEvent>) {
            return html`
                <div class="comment-header review-request">
                    ${request.requesterAvatarUrl
                        ? html`
                              <img class="avatar" src=${request.requesterAvatarUrl} alt="" />
                          `
                        : nothing}
                    <span class="comment-author">${request.requester || 'Someone'}</span>
                    ${request.isReRequest ? 're-requested your review' : 'requested your review'}
                    <span>${relativeTime(request)}</span>
                </div>
            `;
        }

        function renderPush(push: Readonly<PushEvent>) {
            return html`
                <div class="comment-header review-request">
                    ${push.pusherAvatarUrl
                        ? html`
                              <img class="avatar" src=${push.pusherAvatarUrl} alt="" />
                          `
                        : nothing}
                    <span class="comment-author">${push.pusher || 'Someone'}</span>
                    ${push.isForcePush ? 'force pushed' : 'pushed'}
                    ${push.commitHash
                        ? html`
                              <span class="commit-hash">${push.commitHash}</span>
                          `
                        : nothing}
                    <span>${relativeTime(push)}</span>
                </div>
            `;
        }

        const loadErrorTemplate = inputs.loadError
            ? html`
                  <div class="message" data-error role="alert">${inputs.loadError}</div>
              `
            : nothing;

        if (!inputs.prDetails) {
            return inputs.loadError
                ? loadErrorTemplate
                : html`
                      <div class="message loading">
                          <${ViraIcon.assign({
                              icon: loaderIcon,
                          })}></${ViraIcon}>
                          Loading comments…
                      </div>
                  `;
        }

        const sortOrder = state.sortOrder;
        const timeline = readConversationTimeline(inputs.prDetails, sortOrder);

        return html`
            <div class="threads-header">
                <h3>Previous Conversations (${timeline.length})</h3>
                <${ViraDropdown.assign({
                    options: [
                        {
                            value: ConversationSortOrder.NewestFirst,
                            label: 'Newest first',
                        },
                        {
                            value: ConversationSortOrder.OldestFirst,
                            label: 'Oldest first',
                        },
                    ],
                    selected: [
                        sortOrder,
                    ],
                })}
                    ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                        const picked = event.detail[0];
                        if (check.isEnumValue(picked, ConversationSortOrder)) {
                            reviewMemory.conversationSortOrder.write(picked);
                        }
                    })}
                ></${ViraDropdown}>
            </div>
            ${loadErrorTemplate}
            ${timeline.length
                ? repeat(
                      timeline,
                      (entry) => entry.id,
                      (entry) => {
                          if ('thread' in entry) {
                              return renderThread(entry.thread);
                          } else if ('review' in entry) {
                              return html`
                                  <${VirReviewPaneReview.assign({
                                      review: entry.review,
                                  })}></${VirReviewPaneReview}>
                              `;
                          } else if ('request' in entry) {
                              return renderReviewRequest(entry.request);
                          } else {
                              return renderPush(entry.push);
                          }
                      },
                  )
                : html`
                      <div class="message">You haven't reviewed this PR yet.</div>
                  `}
        `;
    },
});
