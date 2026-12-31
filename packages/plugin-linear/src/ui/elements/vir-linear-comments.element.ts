import {type AppContext, defineAppElement, formatLocalTime} from '@agent-storm/core/frontend';
import {
    chatMarkdownStyles,
    renderChatMarkdown,
} from '@agent-storm/plugin-build/src/ui/elements/markdown-styles.js';
import {extractErrorMessage} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {
    LucideCheckIcon,
    LucideChevronDownIcon,
    LucideChevronUpIcon,
    LucidePencilIcon,
    LucideReplyIcon,
    LucideTrashIcon,
    LucideUndo2Icon,
    viraThemeByKeys,
} from 'vira';
import {type LinearComment, type LinearIssue} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {type LinearState} from '../../util/linear-state.js';
import {linearMessageStyles, renderIconButton} from '../linear-ui-shared.js';
import {VirLinearMarkdownEditor} from './vir-linear-markdown-editor.element.js';

/**
 * An issue's comment threads, with a box for a new comment. The user can reply to, resolve, or
 * reopen any thread, and edit or delete their own comments. Resolved threads start folded.
 */
export const VirLinearComments = defineAppElement<{
    context: AppContext;
    linearState: LinearState;
    accountId: string;
    issueId: string;
    comments: LinearIssue['comments'];
    /** Reads the issue again, so a change shows. */
    reloadIssue: () => Promise<void>;
}>()({
    tagName: 'vir-linear-comments',
    state() {
        return {
            /** The thread whose reply box is open. */
            replyingToId: '',
            editingId: '',
            /** Resolved threads the user unfolded. */
            unfoldedIds: [] as string[],
            errorMessage: '',
        };
    },
    styles: css`
        ${chatMarkdownStyles}
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            gap: 12px;
        }

        .thread {
            display: flex;
            flex-direction: column;
            border: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            border-radius: 8px;

            & > * {
                padding: 8px 12px;
            }

            & > * + * {
                border-top: 1px solid
                    ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            }
        }

        .comment {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }

        .comment-meta {
            display: flex;
            align-items: center;
            gap: 8px;
            min-height: 24px;
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .comment-actions {
            display: flex;
            flex-grow: 1;
            justify-content: flex-end;
            gap: 2px;
        }
    `,
    render({inputs, state, updateState}) {
        const viewerId = inputs.linearState.workspaces.value[inputs.accountId]?.viewerId;

        async function deleteComment(comment: Readonly<LinearComment>) {
            if (!globalThis.confirm('Delete this comment?')) {
                return;
            }
            try {
                await linearClient.call('deleteComment', {
                    accountId: inputs.accountId,
                    commentId: comment.id,
                });
                await inputs.reloadIssue();
                updateState({
                    errorMessage: '',
                });
            } catch (error) {
                updateState({
                    errorMessage: `Couldn't delete the comment: ${extractErrorMessage(error)}`,
                });
            }
        }

        async function writeResolved({
            commentId,
            isResolved,
        }: Readonly<{
            commentId: string;
            isResolved: boolean;
        }>) {
            try {
                await linearClient.call('writeCommentResolved', {
                    accountId: inputs.accountId,
                    commentId,
                    isResolved,
                });
                await inputs.reloadIssue();
                updateState({
                    unfoldedIds: state.unfoldedIds.filter((id) => id !== commentId),
                    errorMessage: '',
                });
            } catch (error) {
                updateState({
                    errorMessage: `Couldn't ${isResolved ? 'resolve' : 'reopen'} the thread: ${extractErrorMessage(error)}`,
                });
            }
        }

        function renderThreadActions({
            thread,
            isFolded,
        }: Readonly<{
            thread: Readonly<LinearComment>;
            isFolded: boolean;
        }>) {
            if (thread.isResolved) {
                return html`
                    ${renderIconButton({
                        icon: isFolded ? LucideChevronDownIcon : LucideChevronUpIcon,
                        label: isFolded ? 'Show thread' : 'Hide thread',
                        onClick() {
                            updateState({
                                unfoldedIds: isFolded
                                    ? [
                                          ...state.unfoldedIds,
                                          thread.id,
                                      ]
                                    : state.unfoldedIds.filter((id) => id !== thread.id),
                            });
                        },
                    })}
                    ${renderIconButton({
                        icon: LucideUndo2Icon,
                        label: 'Reopen thread',
                        async onClick() {
                            await writeResolved({
                                commentId: thread.id,
                                isResolved: false,
                            });
                        },
                    })}
                `;
            }
            return html`
                ${renderIconButton({
                    icon: LucideReplyIcon,
                    label: 'Reply',
                    onClick() {
                        updateState({
                            replyingToId: thread.id,
                        });
                    },
                })}
                ${renderIconButton({
                    icon: LucideCheckIcon,
                    label: 'Resolve thread',
                    async onClick() {
                        await writeResolved({
                            commentId: thread.id,
                            isResolved: true,
                        });
                    },
                })}
            `;
        }

        function renderComment({
            comment,
            thread,
            isFolded,
        }: Readonly<{
            comment: Readonly<LinearComment>;
            thread: Readonly<LinearComment>;
            isFolded: boolean;
        }>) {
            const isOwn = !!viewerId && comment.authorId === viewerId;
            return html`
                <div class="comment">
                    <span class="comment-meta">
                        <span>
                            ${comment.authorName} ·
                            ${formatLocalTime(comment.createdAtMs, {
                                hourCycle: inputs.context.hourCycle,
                                dateStyle: 'medium',
                                timeStyle: 'short',
                            })}
                            ${comment.isResolved ? ' · Resolved' : ''}
                        </span>
                        <span class="comment-actions">
                            ${comment.id === thread.id
                                ? renderThreadActions({
                                      thread,
                                      isFolded,
                                  })
                                : nothing}
                            ${isOwn
                                ? html`
                                      ${renderIconButton({
                                          icon: LucidePencilIcon,
                                          label: 'Edit comment',
                                          onClick() {
                                              updateState({
                                                  editingId: comment.id,
                                              });
                                          },
                                      })}
                                      ${renderIconButton({
                                          icon: LucideTrashIcon,
                                          label: 'Delete comment',
                                          async onClick() {
                                              await deleteComment(comment);
                                          },
                                      })}
                                  `
                                : nothing}
                        </span>
                    </span>
                    ${state.editingId === comment.id
                        ? html`
                              <${VirLinearMarkdownEditor.assign({
                                  initialText: comment.body,
                                  placeholder: 'Edit comment…',
                                  saveLabel: 'Save',
                                  isCancelable: true,
                                  async save(body) {
                                      await linearClient.call('updateComment', {
                                          accountId: inputs.accountId,
                                          commentId: comment.id,
                                          body,
                                      });
                                      await inputs.reloadIssue();
                                      updateState({
                                          editingId: '',
                                      });
                                  },
                              })}
                                  ${listen(VirLinearMarkdownEditor.events.cancel, () => {
                                      updateState({
                                          editingId: '',
                                      });
                                  })}
                              ></${VirLinearMarkdownEditor}>
                          `
                        : isFolded
                          ? nothing
                          : renderChatMarkdown({
                                text: comment.body,
                            })}
                </div>
            `;
        }

        return html`
            ${inputs.comments.map((thread) => {
                const isFolded = thread.isResolved && !state.unfoldedIds.includes(thread.id);
                return html`
                    <div class="thread">
                        ${renderComment({
                            comment: thread,
                            thread,
                            isFolded,
                        })}
                        ${isFolded
                            ? nothing
                            : thread.replies.map((reply) => {
                                  return renderComment({
                                      comment: reply,
                                      thread,
                                      isFolded,
                                  });
                              })}
                        ${state.replyingToId === thread.id && !thread.isResolved
                            ? html`
                                  <${VirLinearMarkdownEditor.assign({
                                      placeholder: 'Leave a reply…',
                                      saveLabel: 'Reply',
                                      isCancelable: true,
                                      async save(body) {
                                          await linearClient.call('createComment', {
                                              accountId: inputs.accountId,
                                              issueId: inputs.issueId,
                                              body,
                                              parentId: thread.id,
                                          });
                                          await inputs.reloadIssue();
                                          updateState({
                                              replyingToId: '',
                                          });
                                      },
                                  })}
                                      ${listen(VirLinearMarkdownEditor.events.cancel, () => {
                                          updateState({
                                              replyingToId: '',
                                          });
                                      })}
                                  ></${VirLinearMarkdownEditor}>
                              `
                            : nothing}
                    </div>
                `;
            })}
            ${state.errorMessage
                ? html`
                      <span class="error">${state.errorMessage}</span>
                  `
                : nothing}
            <${VirLinearMarkdownEditor.assign({
                placeholder: 'Leave a comment…',
                saveLabel: 'Comment',
                async save(body) {
                    await linearClient.call('createComment', {
                        accountId: inputs.accountId,
                        issueId: inputs.issueId,
                        body,
                        parentId: '',
                    });
                    await inputs.reloadIssue();
                },
            })}></${VirLinearMarkdownEditor}>
        `;
    },
});
