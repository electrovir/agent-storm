import {defineAppElement} from '@agent-storm/core/frontend';
import {pickObjectKeys} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {ViraModal} from 'vira';
import {type PaneReviewObservable} from '../../util/pane-review.js';
import {type PrReviewsObservable} from '../../util/pr-reviews.js';
import {VirReviewFolderTrust} from './vir-review-folder-trust.element.js';
import {VirReviewPane} from './vir-review-pane.element.js';

/** A pane group's Review pane: the manual review of the folder's PR, or why there's no PR to review. */
export const VirPaneReview = defineAppElement<{
    folder: string;
    isReviewFolder: boolean;
    paneReview: PaneReviewObservable;
    prReviews: PrReviewsObservable;
    isMobile: boolean;
}>()({
    tagName: 'vir-pane-review',
    styles: css`
        :host {
            flex-grow: 1;
            flex-basis: 0;
            min-width: 0;
            min-height: 0;
            overflow: hidden;
            display: flex;
            flex-direction: column;
        }

        .message {
            padding: 16px;
            font-size: 12px;
        }
    `,
    render({inputs}) {
        const {pullRequest, review, buildPrError, isBuildPrMissing} = inputs.paneReview.value;
        if (!pullRequest) {
            return html`
                <div class="message">
                    ${buildPrError ||
                    (isBuildPrMissing ? 'No PR on this branch yet.' : 'Loading the PR…')}
                </div>
            `;
        }
        return html`
            <${VirReviewPane.assign({
                pullRequest,
                review,
                isBusy:
                    inputs.paneReview.value.isActionRunning ||
                    (inputs.paneReview.value.verdictSentAt != undefined &&
                        inputs.paneReview.value.verdictSentAt === review?.lastUpdatedAt),
                prReviews: inputs.prReviews,
            })}
                ${listen(VirReviewPane.events.manualReviewRequested, async (event) => {
                    await inputs.paneReview.runManualReview(event.detail);
                })}
                ${listen(VirReviewPane.events.verdictRequested, async (event) => {
                    await inputs.paneReview.requestVerdict(event.detail);
                })}
                ${listen(VirReviewPane.events.manualReviewStarted, () => {
                    inputs.paneReview.markManualReviewStarted();
                })}
            ></${VirReviewPane}>
            ${inputs.paneReview.value.actionAwaitingTrust
                ? html`
                      <${ViraModal.assign({
                          open: true,
                          modalTitle: 'Trust this repo?',
                          modalSubtitle: `Review of ${pullRequest.owner}/${pullRequest.repoName} #${pullRequest.number}`,
                      })}
                          ${listen(ViraModal.events.modalClose, async () => {
                              await inputs.paneReview.closeTrustPrompt(false);
                          })}
                      >
                          <${VirReviewFolderTrust.assign({
                              folder: inputs.folder,
                              pullRequest: pickObjectKeys(pullRequest, [
                                  'owner',
                                  'repoName',
                                  'number',
                              ]),
                          })}
                              ${listen(VirReviewFolderTrust.events.trustDeclined, async () => {
                                  await inputs.paneReview.closeTrustPrompt(false);
                              })}
                              ${listen(VirReviewFolderTrust.events.trustChange, async () => {
                                  await inputs.paneReview.closeTrustPrompt(true);
                              })}
                          ></${VirReviewFolderTrust}>
                      </${ViraModal}>
                  `
                : nothing}
        `;
    },
});
