// cspell:words meslo menlo

import {type PullRequestBranch, type ReviewQueuePr} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {wait, type SelectFrom} from '@augment-vir/common';
import {colorCss} from '@electrovir/color';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideCopyCheckIcon,
    LucideCopyIcon,
    LucideMessageSquareIcon,
    LucideRotateCwIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraLink,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {renderGitHubHtml} from '../../util/github-markdown.js';
import {reviewClient} from '../../util/review-client.js';
import {commentHeaderStyles} from './review-pane-styles.js';

const copyIcon = createSizedIcon(LucideCopyIcon, 14);
const copiedIcon = createSizedIcon(LucideCopyCheckIcon, 14);
const threadIcon = createSizedIcon(LucideMessageSquareIcon, 14);

/** The Review pane's PR author, title, branch, link, and refresh button. */
export const VirReviewPaneHeader = defineAppElement<{
    author: ReviewQueuePr['author'];
    authorAvatarUrl: ReviewQueuePr['authorAvatarUrl'];
    pullRequest: Readonly<
        SelectFrom<
            ReviewQueuePr,
            {title: true; titleHtml: true; url: true; branchName: true; baseBranchName: true}
        >
    >;
    repo: Readonly<SelectFrom<ReviewQueuePr, {owner: true; repoName: true}>>;
    isRefreshing: boolean;
}>()({
    tagName: 'vir-review-pane-header',
    events: {
        refreshRequested: defineElementEvent<void>(),
        /** Carries the id of the Build thread in the base branch's checkout. */
        baseBranchThreadOpened: defineElementEvent<string>(),
    },
    state() {
        return {
            isUrlCopied: false,
            baseBranchThreadId: asyncProp({
                async updateCallback(branch: Readonly<PullRequestBranch>) {
                    return branch.branchName
                        ? (await reviewClient.call('readBranchThread', branch)).threadId
                        : undefined;
                },
            }),
        };
    },
    styles: css`
        :host {
            display: flex;
            align-items: flex-start;
            gap: 8px;
        }

        ${commentHeaderStyles}

        .pr-author {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
            max-width: 80px;
            font-size: 11px;
            text-align: center;
            overflow-wrap: anywhere;
        }

        .pr-author-avatar {
            width: 40px;
            height: 40px;
            border-radius: 50%;
        }

        .heading {
            display: flex;
            flex-direction: column;
            gap: 4px;
            flex-grow: 1;
            min-width: 0;
        }

        /*
         * The whole button spins rather than just its icon: the icon lives inside ViraButton's own
         * shadow root.
         */
        .refresh-button[data-spinning] {
            animation: spin 900ms linear infinite;
        }

        @keyframes spin {
            to {
                transform: rotate(360deg);
            }
        }

        h2 {
            margin: 0;
            font-size: 1.1em;

            /* The title is one line of markdown, so only its inline code needs styling. */
            & code {
                padding: 1px 4px;
                border-radius: 4px;
                font-family: 'MesloLGS NF', Menlo, monospace;
                font-size: 0.85em;
                ${colorCss(viraThemeByKeys.grey['behind-fg']['small-body'])};
            }
        }

        .branch-line {
            display: flex;
            align-items: center;
            gap: 4px;
        }

        .branch-name {
            font-family: monospace;
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
            word-break: break-all;
        }

        .pr-url {
            display: flex;
            align-items: center;
            gap: 4px;
            font-size: 13px;
            word-break: break-all;

            & ${ViraLink} {
                color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        state.baseBranchThreadId.update({
            owner: inputs.repo.owner,
            repoName: inputs.repo.repoName,
            branchName: inputs.pullRequest.baseBranchName,
        });
        const baseBranchThreadId = state.baseBranchThreadId.isResolved()
            ? state.baseBranchThreadId.value
            : undefined;
        return html`
            ${inputs.author
                ? html`
                      <div class="pr-author">
                          ${inputs.authorAvatarUrl
                              ? html`
                                    <img
                                        class="pr-author-avatar"
                                        src=${inputs.authorAvatarUrl}
                                        alt=""
                                    />
                                `
                              : nothing}
                          <span class="comment-author">${inputs.author}</span>
                      </div>
                  `
                : nothing}
            <div class="heading">
                <h2>
                    ${inputs.pullRequest.titleHtml
                        ? renderGitHubHtml(inputs.pullRequest.titleHtml)
                        : inputs.pullRequest.title}
                </h2>
                <div class="branch-line">
                    <span class="branch-name">
                        ${inputs.pullRequest.branchName}${inputs.pullRequest.baseBranchName
                            ? ` → ${inputs.pullRequest.baseBranchName}`
                            : ''}
                    </span>
                    ${baseBranchThreadId
                        ? html`
                              <${ViraButton.assign({
                                  buttonSize: ViraSize.Small,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  color: ViraColorVariant.Neutral,
                                  icon: threadIcon,
                              })}
                                  ${tooltip(
                                      `Open the Build thread of ${inputs.pullRequest.baseBranchName}.`,
                                  )}
                                  ${listen('click', () => {
                                      dispatch(
                                          new events.baseBranchThreadOpened({
                                              detail: baseBranchThreadId,
                                          }),
                                      );
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                </div>
                <div class="pr-url">
                    <${ViraLink.assign({
                        link: {
                            url: inputs.pullRequest.url,
                            newTab: true,
                        },
                    })}>
                        ${inputs.pullRequest.url}
                    </${ViraLink}>
                    <${ViraButton.assign({
                        buttonSize: ViraSize.Small,
                        buttonEmphasis: ViraEmphasis.Subtle,
                        color: ViraColorVariant.Neutral,
                        icon: state.isUrlCopied ? copiedIcon : copyIcon,
                    })}
                        ${tooltip('Copy the PR URL.')}
                        ${listen('click', async () => {
                            await navigator.clipboard.writeText(inputs.pullRequest.url);
                            updateState({
                                isUrlCopied: true,
                            });
                            await wait({
                                seconds: 2,
                            });
                            updateState({
                                isUrlCopied: false,
                            });
                        })}
                    ></${ViraButton}>
                </div>
            </div>
            <${ViraButton.assign({
                buttonSize: ViraSize.Small,
                buttonEmphasis: ViraEmphasis.Subtle,
                color: ViraColorVariant.Neutral,
                icon: LucideRotateCwIcon,
                isDisabled: inputs.isRefreshing,
            })}
                class="refresh-button"
                ?data-spinning=${inputs.isRefreshing}
                ${tooltip('Refresh the PR from GitHub.')}
                ${listen('click', () => {
                    if (inputs.isRefreshing) {
                        return;
                    }
                    dispatch(
                        new events.refreshRequested({
                            detail: undefined,
                        }),
                    );
                })}
            ></${ViraButton}>
        `;
    },
});
