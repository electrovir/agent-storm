import {ReviewTrustKind, type PluginCallResponse} from '@agent-storm/common';
import {defineAppElement, trustedFolderRuns} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {css, defineElementEvent, html, listen, nothing, type HtmlInterpolation} from 'element-vir';
import {
    createSizedIcon,
    LucideCircleCheckIcon,
    LucideCircleExclamationPointIcon,
    ViraButton,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraIcon,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
} from 'vira';
import {type reviewApi} from '../../review-api.js';

const trustedIcon = createSizedIcon(LucideCircleCheckIcon, 18);
const untrustedIcon = createSizedIcon(LucideCircleExclamationPointIcon, 18);

/**
 * Asks the reviewer to trust the PR's source and its author, in two steps, since a manual review
 * runs the PR's code.
 */
export const VirReviewPaneTrust = defineAppElement<{
    owner: string;
    repoName: string;
    /** Empty when GitHub doesn't say who opened the PR. */
    author: string;
    authorProfile: PluginCallResponse<typeof reviewApi, 'readReviewTrust'>['authorProfile'];
    isSourceTrusted: boolean;
    isAuthorTrusted: boolean;
}>()({
    tagName: 'vir-review-pane-trust',
    events: {
        trustRequested: defineElementEvent<ReviewTrustKind>(),
        trustDeclined: defineElementEvent<void>(),
    },
    state() {
        return {
            /** Trusts every repo of the PR's owner instead of only the PR's repo. */
            isOwnerPicked: false,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 10px;
        }

        ul {
            margin: 0;
            padding-left: 20px;
            columns: 2;
        }

        h3 {
            margin: 0;
            font-size: inherit;
        }

        .note {
            color: ${viraThemeByKeys.grey.foreground.placeholder.foreground.value};
        }

        .step {
            display: flex;
            flex-direction: column;
            gap: 10px;
            padding: 10px 12px;
            border: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            border-radius: 8px;

            &.trusted {
                border-color: ${viraThemeByKeys.green.foreground.decoration.foreground.value};
            }
        }

        .heading {
            display: flex;
            align-items: center;
            gap: 6px;

            & h3 {
                flex-grow: 1;
            }

            & ${ViraIcon} {
                color: ${viraThemeByKeys.yellow.foreground.header.foreground.value};
            }
        }

        .trusted ${ViraIcon} {
            color: ${viraThemeByKeys.green.foreground.header.foreground.value};
        }

        .actions {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }

        .author {
            display: grid;
            grid-template-columns: auto 1fr;
            align-items: center;
            gap: 6px 8px;

            & img {
                width: 28px;
                height: 28px;
                border-radius: 50%;
            }

            & ${ViraTag} {
                grid-column: 2;
                justify-self: start;
            }
        }

        ${ViraDropdown} {
            align-self: flex-start;
            max-width: 100%;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const repo = `${inputs.owner}/${inputs.repoName}`;

        function renderStep({
            title,
            isTrusted,
            subject,
            trustKind,
        }: Readonly<{
            title: string;
            isTrusted: boolean;
            /** What the step trusts, or the controls to pick it. */
            subject: HtmlInterpolation;
            /** Missing when there is nothing the step can trust. */
            trustKind: ReviewTrustKind | undefined;
        }>) {
            return html`
                <div class="step ${isTrusted ? 'trusted' : ''}">
                    <div class="heading">
                        <${ViraIcon.assign({
                            icon: isTrusted ? trustedIcon : untrustedIcon,
                        })}></${ViraIcon}>
                        <h3>${title}</h3>
                        <${ViraTag.assign({
                            text: isTrusted ? 'Trusted' : 'Not trusted yet',
                            size: ViraSize.Small,
                            emphasis: ViraEmphasis.Subtle,
                            color: isTrusted ? ViraColorVariant.Positive : ViraColorVariant.Warning,
                        })}></${ViraTag}>
                    </div>
                    ${subject}
                    ${isTrusted
                        ? nothing
                        : html`
                              <div class="actions">
                                  <${ViraButton.assign({
                                      text: 'Decline',
                                      color: ViraColorVariant.Neutral,
                                      buttonEmphasis: ViraEmphasis.Subtle,
                                      buttonSize: ViraSize.Small,
                                  })}
                                      ${listen('click', () => {
                                          dispatch(
                                              new events.trustDeclined({
                                                  detail: undefined,
                                              }),
                                          );
                                      })}
                                  ></${ViraButton}>
                                  ${trustKind
                                      ? html`
                                            <${ViraButton.assign({
                                                text: 'Trust',
                                                color: ViraColorVariant.Positive,
                                                buttonSize: ViraSize.Small,
                                            })}
                                                ${listen('click', () => {
                                                    dispatch(
                                                        new events.trustRequested({
                                                            detail: trustKind,
                                                        }),
                                                    );
                                                })}
                                            ></${ViraButton}>
                                        `
                                      : nothing}
                              </div>
                          `}
                </div>
            `;
        }

        return html`
            <span>
                This is for reviewing PRs. It's separate from trusting a folder to build in.
            </span>
            <span>
                Agent Storm won't run this PR's code until you trust both its repo and its author.
                Trusting them runs:
            </span>
            <ul>
                ${trustedFolderRuns.map((item) => {
                    return html`
                        <li>${item}</li>
                    `;
                })}
            </ul>
            ${renderStep({
                title: '1. Repo',
                isTrusted: inputs.isSourceTrusted,
                subject: inputs.isSourceTrusted
                    ? html`
                          <span>${repo}</span>
                      `
                    : html`
                          <${ViraDropdown.assign({
                              options: [
                                  {
                                      value: ReviewTrustKind.Repo,
                                      label: `Only ${repo}`,
                                  },
                                  {
                                      value: ReviewTrustKind.Owner,
                                      label: `All of ${inputs.owner}`,
                                  },
                              ],
                              selected: [
                                  state.isOwnerPicked
                                      ? ReviewTrustKind.Owner
                                      : ReviewTrustKind.Repo,
                              ],
                          })}
                              ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                                  updateState({
                                      isOwnerPicked: event.detail[0] === ReviewTrustKind.Owner,
                                  });
                              })}
                          ></${ViraDropdown}>
                      `,
                trustKind: state.isOwnerPicked ? ReviewTrustKind.Owner : ReviewTrustKind.Repo,
            })}
            ${renderStep({
                title: '2. PR author',
                isTrusted: inputs.isAuthorTrusted,
                subject: inputs.author
                    ? html`
                          <div class="author">
                              ${inputs.authorProfile
                                  ? html`
                                        <img src=${inputs.authorProfile.avatarUrl} alt="" />
                                    `
                                  : nothing}
                              <span>${inputs.author}</span>
                              ${[
                                  inputs.authorProfile?.isBot && 'Bot',
                                  inputs.authorProfile &&
                                      !inputs.authorProfile.isCollaborator &&
                                      `Not a collaborator on ${repo}`,
                              ]
                                  .filter(check.isTruthy)
                                  .map((flag) => {
                                      return html`
                                          <${ViraTag.assign({
                                              text: flag,
                                              size: ViraSize.Small,
                                              emphasis: ViraEmphasis.Subtle,
                                              color: ViraColorVariant.Danger,
                                          })}></${ViraTag}>
                                      `;
                                  })}
                          </div>
                      `
                    : html`
                          <span class="note">GitHub doesn't say who opened this PR.</span>
                      `,
                trustKind: inputs.author ? ReviewTrustKind.Author : undefined,
            })}
        `;
    },
});
