import {type PullRequestRef} from '@agent-storm/common';
import {defineAppElement} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {asyncProp, css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {viraThemeByKeys} from 'vira';
import {createReviewTrustRequest} from '../../util/pane-review.js';
import {reviewClient} from '../../util/review-client.js';
import {VirReviewPaneTrust} from './vir-review-pane-trust.element.js';

/**
 * Trust reads that found the PR's source and author both trusted already, each of which has sent
 * `trustChange` once.
 */
const settledTrustReads = new WeakSet<object>();

/**
 * The trust prompt for a PR's review, which any pane shows in a dialog. Folder trust never covers a
 * review copy, so this trusts the PR's source and author instead. When they're both trusted
 * already, there's nothing to decide, so this sends `trustChange` without showing anything.
 */
export const VirReviewFolderTrust = defineAppElement<{
    folder: string;
    pullRequest: Readonly<PullRequestRef>;
}>()({
    tagName: 'vir-review-folder-trust',
    events: {
        /** Sent once the PR's source and author are both trusted. */
        trustChange: defineElementEvent<void>(),
        trustDeclined: defineElementEvent<void>(),
    },
    state() {
        return {
            trust: asyncProp({
                async updateCallback(request: Readonly<PullRequestRef & {folder: string}>) {
                    return await reviewClient.call('readReviewTrust', request);
                },
            }),
            errorMessage: '',
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding: 12px 16px;
            font-size: 12px;
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const request = {
            ...inputs.pullRequest,
            folder: inputs.folder,
        };
        state.trust.update(request);
        const errorMessage =
            state.errorMessage ||
            (state.trust.isError() ? extractErrorMessage(state.trust.value) : '');

        function sendTrustChange() {
            dispatch(
                new events.trustChange({
                    detail: undefined,
                }),
            );
        }

        const settledTrust =
            state.trust.isResolved() &&
            state.trust.value.isSourceTrusted &&
            state.trust.value.isAuthorTrusted
                ? state.trust.value
                : undefined;
        if (settledTrust && !settledTrustReads.has(settledTrust)) {
            settledTrustReads.add(settledTrust);
            /** After this render, since the listener closes the dialog this renders in. */
            queueMicrotask(sendTrustChange);
        }

        return html`
            ${settledTrust
                ? nothing
                : state.trust.isResolved()
                  ? html`
                        <${VirReviewPaneTrust.assign({
                            owner: inputs.pullRequest.owner,
                            repoName: inputs.pullRequest.repoName,
                            author: state.trust.value.author,
                            authorProfile: state.trust.value.authorProfile,
                            isSourceTrusted: state.trust.value.isSourceTrusted,
                            isAuthorTrusted: state.trust.value.isAuthorTrusted,
                        })}
                            ${listen(VirReviewPaneTrust.events.trustRequested, async (event) => {
                                if (!state.trust.isResolved()) {
                                    return;
                                }
                                updateState({
                                    errorMessage: '',
                                });
                                try {
                                    await reviewClient.call(
                                        'saveReviewTrust',
                                        createReviewTrustRequest({
                                            kind: event.detail,
                                            owner: inputs.pullRequest.owner,
                                            repoName: inputs.pullRequest.repoName,
                                            author: state.trust.value.author,
                                        }),
                                    );
                                    const trust = await reviewClient.call(
                                        'readReviewTrust',
                                        request,
                                    );
                                    /** Once both are trusted, the render sends `trustChange`. */
                                    state.trust.setValue(trust);
                                } catch (error) {
                                    updateState({
                                        errorMessage: extractErrorMessage(error),
                                    });
                                }
                            })}
                            ${listen(VirReviewPaneTrust.events.trustDeclined, () => {
                                dispatch(
                                    new events.trustDeclined({
                                        detail: undefined,
                                    }),
                                );
                            })}
                        ></${VirReviewPaneTrust}>
                    `
                  : nothing}
            ${errorMessage
                ? html`
                      <span class="error">${errorMessage}</span>
                  `
                : nothing}
        `;
    },
});
