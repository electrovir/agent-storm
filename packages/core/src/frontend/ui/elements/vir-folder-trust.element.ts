import {FolderTrustDecision, folderTrustEndpoint} from '@agent-storm/common';
import {createArray, extractErrorMessage} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {fetchApi} from '../../util/api-client.js';
import {isAdminLoggedIn} from '../../util/auth.js';
import {defineAppElement} from '../define-app-element.js';

/** What Agent Storm runs from a folder once it's trusted. */
export const trustedFolderRuns = [
    'AI threads and hooks',
    'Approved settings commands',
    'Approved bots',
    'Watch mode passes',
    'Post-worktree command',
    'Git hooks and filters',
];

/**
 * Whether Agent Storm may run a folder's code, and the admin's controls to trust it or one of its
 * parents, refuse to trust it, or forget either decision.
 */
export const VirFolderTrust = defineAppElement<{
    folder: string;
    /** The trusted folder that covers `folder`. Missing when it isn't trusted. */
    trustedFolder: string | undefined;
    /** The refused folder that covers `folder`. Missing when nobody refused it. */
    refusedFolder?: string | undefined;
    /** Shows a Cancel button that sends `cancel`, for when this fills a modal. */
    showCancel?: boolean | undefined;
}>()({
    tagName: 'vir-folder-trust',
    events: {
        /** Sent once the server saved the trust change. */
        trustChange: defineElementEvent<void>(),
        /** Sent when the user closes this without deciding. */
        cancel: defineElementEvent<void>(),
    },
    state() {
        return {
            /** The folder the admin picked to trust or refuse. Empty for `folder` itself. */
            pickedFolder: '',
            isSaving: false,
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

        ul {
            margin: 0;
            padding-left: 20px;
        }

        .controls {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
        }

        .footer {
            display: flex;
            flex-wrap: wrap;
            justify-content: flex-end;
            gap: 8px;
        }

        .hint {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const isAdmin = isAdminLoggedIn();

        async function saveTrust({
            folder,
            decision,
        }: Readonly<{folder: string; decision: FolderTrustDecision}>) {
            if (state.isSaving) {
                return;
            }
            updateState({
                isSaving: true,
                errorMessage: '',
            });
            try {
                await fetchApi(folderTrustEndpoint, HttpMethod.Put, {
                    requestData: {
                        folder,
                        decision,
                    },
                });
                updateState({
                    isSaving: false,
                });
                dispatch(
                    new events.trustChange({
                        detail: undefined,
                    }),
                );
            } catch (error) {
                updateState({
                    isSaving: false,
                    errorMessage: extractErrorMessage(error),
                });
            }
        }

        function renderForgetButton({
            decidedFolder,
            text,
        }: Readonly<{decidedFolder: string; text: string}>) {
            return isAdmin
                ? html`
                      <${ViraButton.assign({
                          text,
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                          color: ViraColorVariant.Neutral,
                          isDisabled: state.isSaving,
                      })}
                          ${listen('click', async () => {
                              await saveTrust({
                                  folder: decidedFolder,
                                  decision: FolderTrustDecision.Forget,
                              });
                          })}
                      ></${ViraButton}>
                  `
                : nothing;
        }

        if (inputs.trustedFolder) {
            return html`
                <div class="controls">
                    <span>Trusted through ${inputs.trustedFolder}.</span>
                    ${renderForgetButton({
                        decidedFolder: inputs.trustedFolder,
                        text: 'Forget trust',
                    })}
                </div>
                ${state.errorMessage
                    ? html`
                          <span class="error">${state.errorMessage}</span>
                      `
                    : nothing}
            `;
        }

        const pathParts = inputs.folder.split('/').filter(Boolean);
        /** The folder first, then each of its parents, nearest first. */
        const trustOptions = createArray(pathParts.length, (index) => {
            const path = `/${pathParts.slice(0, pathParts.length - index).join('/')}`;
            return {
                value: path,
                label: path,
            };
        });
        const pickedFolder = state.pickedFolder || inputs.folder;
        const canRefuse = isAdmin && !inputs.refusedFolder;

        const picker = isAdmin
            ? html`
                  <div class="controls">
                      <${ViraDropdown.assign({
                          options: trustOptions,
                          selected: [
                              pickedFolder,
                          ],
                      })}
                          ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                              updateState({
                                  pickedFolder: event.detail[0] || '',
                              });
                          })}
                      ></${ViraDropdown}>
                  </div>
                  <span class="hint">
                      A decision about a folder also covers every folder in it.
                  </span>
              `
            : html`
                  <span class="hint">Ask an admin to trust it.</span>
              `;

        const hasFooter = inputs.showCancel || isAdmin;

        return html`
            <span>
                Agent Storm won't run this folder's code until it's trusted. Trusting it runs:
            </span>
            <ul>
                ${trustedFolderRuns.map((item) => {
                    return html`
                        <li>${item}</li>
                    `;
                })}
            </ul>
            ${inputs.refusedFolder
                ? html`
                      <div class="controls">
                          <span>Refused through ${inputs.refusedFolder}.</span>
                          ${renderForgetButton({
                              decidedFolder: inputs.refusedFolder,
                              text: 'Forget refusal',
                          })}
                      </div>
                  `
                : nothing}
            ${picker}
            ${state.errorMessage
                ? html`
                      <span class="error">${state.errorMessage}</span>
                  `
                : nothing}
            ${hasFooter
                ? html`
                      <div class="footer">
                          ${inputs.showCancel
                              ? html`
                                    <${ViraButton.assign({
                                        text: 'Cancel',
                                        buttonEmphasis: ViraEmphasis.Subtle,
                                        color: ViraColorVariant.Neutral,
                                    })}
                                        ${listen('click', () => {
                                            dispatch(
                                                new events.cancel({
                                                    detail: undefined,
                                                }),
                                            );
                                        })}
                                    ></${ViraButton}>
                                `
                              : nothing}
                          ${canRefuse
                              ? html`
                                    <${ViraButton.assign({
                                        text: 'Refuse',
                                        color: ViraColorVariant.Danger,
                                        isDisabled: state.isSaving,
                                    })}
                                        ${listen('click', async () => {
                                            await saveTrust({
                                                folder: pickedFolder,
                                                decision: FolderTrustDecision.Refuse,
                                            });
                                        })}
                                    ></${ViraButton}>
                                `
                              : nothing}
                          ${isAdmin
                              ? html`
                                    <${ViraButton.assign({
                                        text: 'Trust',
                                        color: ViraColorVariant.Positive,
                                        isDisabled: state.isSaving,
                                    })}
                                        ${listen('click', async () => {
                                            await saveTrust({
                                                folder: pickedFolder,
                                                decision: FolderTrustDecision.Trust,
                                            });
                                        })}
                                    ></${ViraButton}>
                                `
                              : nothing}
                      </div>
                  `
                : nothing}
        `;
    },
});
