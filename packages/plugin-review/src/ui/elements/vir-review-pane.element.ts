import {ManualReviewVerdict, type ManualReviewState} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {convertDuration} from 'date-vir';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ManualReviewAction} from '../../review-api.js';
import {renderGitHubHtml} from '../../util/github-markdown.js';
import {type ReviewPanePr} from '../../util/pane-review.js';
import {reviewPrKey, type PrReviewsObservable, type ReviewVerdict} from '../../util/pr-reviews.js';
import {loadReviewPanePr} from './review-pane-load.js';
import {markdownStyles} from './review-pane-styles.js';
import {withSentVerdict} from './review-sent-verdict.js';
import {ReviewPaneAction, VirReviewPaneActions} from './vir-review-pane-actions.element.js';
import {VirReviewPaneConversations} from './vir-review-pane-conversations.element.js';
import {VirReviewPaneHeader} from './vir-review-pane-header.element.js';
import {VirReviewPaneReviewers} from './vir-review-pane-reviewers.element.js';

export const VirReviewPane = defineAppElement<{
    pullRequest: Readonly<ReviewPanePr>;
    /** Undefined when no review of the PR's branch has been recorded. */
    review: Readonly<ManualReviewState> | undefined;
    /** Disables every review button, such as while one's action runs. */
    isBusy: boolean;
    /** Holds the PR's details. */
    prReviews: PrReviewsObservable;
}>()({
    tagName: 'vir-review-pane',
    events: {
        manualReviewRequested: defineElementEvent<ManualReviewAction>(),
        /** Start Manual Review or Reset was clicked. Follows that click's `manualReviewRequested`. */
        manualReviewStarted: defineElementEvent<void>(),
        /** Approve or Request Changes was clicked. The parent posts it. */
        verdictRequested: defineElementEvent<ReviewVerdict>(),
    },
    state() {
        return {
            refreshPollHandle: undefined as ReturnType<typeof setInterval> | undefined,
        };
    },
    init({updateState, host}) {
        updateState({
            refreshPollHandle: setInterval(
                async () => {
                    /**
                     * The server caches the PR, so without this a comment posted outside this pane
                     * (on github.com or by a manual review) never shows up. A hidden pane skips the
                     * poll to spare GitHub's rate limit.
                     */
                    const {pullRequest, prReviews} = host.instanceInputs;
                    if (
                        document.hidden ||
                        !host.checkVisibility() ||
                        prReviews.value.reviewPrs[reviewPrKey(pullRequest)]?.isRefreshing
                    ) {
                        return;
                    }
                    await loadReviewPanePr({
                        prReviews,
                        pullRequest,
                        forceRefresh: true,
                    });
                },
                convertDuration(
                    {
                        seconds: 30,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
    },
    cleanup({state}) {
        clearInterval(state.refreshPollHandle);
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 16px;
            padding: 16px;
            height: 100%;
            box-sizing: border-box;
            overflow: auto;
        }

        ${markdownStyles}

        ${VirReviewPaneHeader}, .description {
            align-self: stretch;
        }
    `,
    render({inputs, dispatch, events}) {
        const sharedPr = inputs.prReviews.value.reviewPrs[reviewPrKey(inputs.pullRequest)];
        const loadedPr = sharedPr?.number === inputs.pullRequest.number ? sharedPr : undefined;

        if (!loadedPr) {
            void loadReviewPanePr({
                prReviews: inputs.prReviews,
                pullRequest: inputs.pullRequest,
                forceRefresh: false,
            });
        }

        const prDetails =
            loadedPr?.details &&
            withSentVerdict(
                loadedPr.details,
                inputs.prReviews.value.verdicts[inputs.pullRequest.url],
            );
        const isRefreshing = !!loadedPr?.isRefreshing;
        const shownPr = prDetails || inputs.pullRequest;

        const actionHandlers: Record<ReviewPaneAction, () => void> = {
            [ReviewPaneAction.Start]() {
                dispatch(
                    new events.manualReviewStarted({
                        detail: undefined,
                    }),
                );
                dispatch(
                    new events.manualReviewRequested({
                        detail: ManualReviewAction.Start,
                    }),
                );
            },
            [ReviewPaneAction.Reset]() {
                dispatch(
                    new events.manualReviewStarted({
                        detail: undefined,
                    }),
                );
                dispatch(
                    new events.manualReviewRequested({
                        detail: ManualReviewAction.Reset,
                    }),
                );
            },
            [ReviewPaneAction.Abort]() {
                dispatch(
                    new events.manualReviewRequested({
                        detail: ManualReviewAction.Abort,
                    }),
                );
            },
            [ReviewPaneAction.Approve]() {
                dispatch(
                    new events.verdictRequested({
                        detail: ManualReviewVerdict.Approve,
                    }),
                );
            },
            [ReviewPaneAction.RequestChanges]() {
                dispatch(
                    new events.verdictRequested({
                        detail: ManualReviewVerdict.RequestChanges,
                    }),
                );
            },
        };

        return html`
            <${VirReviewPaneHeader.assign({
                author: inputs.pullRequest.author,
                authorAvatarUrl: inputs.pullRequest.authorAvatarUrl,
                pullRequest: shownPr,
                repo: inputs.pullRequest,
                isRefreshing,
            })}
                ${listen(VirReviewPaneHeader.events.refreshRequested, async () => {
                    await loadReviewPanePr({
                        prReviews: inputs.prReviews,
                        pullRequest: inputs.pullRequest,
                        forceRefresh: true,
                    });
                })}
            ></${VirReviewPaneHeader}>
            <${VirReviewPaneReviewers.assign({
                reviewers: prDetails?.reviewers || [],
            })}></${VirReviewPaneReviewers}>
            <${VirReviewPaneActions.assign({
                review: inputs.review,
                isLocked: inputs.isBusy || !!inputs.review?.isPending,
            })}
                ${listen(VirReviewPaneActions.events.actionClicked, (event) => {
                    actionHandlers[event.detail]();
                })}
            ></${VirReviewPaneActions}>
            ${shownPr.bodyHtml
                ? html`
                      <div class="description markdown">${renderGitHubHtml(shownPr.bodyHtml)}</div>
                  `
                : nothing}
            <${VirReviewPaneConversations.assign({
                pullRequest: inputs.pullRequest,
                prReviews: inputs.prReviews,
                prDetails,
                loadError: loadedPr?.loadError || '',
            })}></${VirReviewPaneConversations}>
        `;
    },
});
