import {folderTrustEndpoint} from '@agent-storm/common';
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

/**
 * Whether Agent Storm may run a folder's code, and the admin's controls to trust it, or one of its
 * parents, or to forget that trust.
 */
export const VirFolderTrust = defineAppElement<{
    folder: string;
    /** The trusted folder that covers `folder`. Missing when it isn't trusted. */
    trustedFolder: string | undefined;
}>()({
    tagName: 'vir-folder-trust',
    events: {
        /** Sent once the server saved the trust change. */
        trustChange: defineElementEvent<void>(),
    },
    state() {
        return {
            /** The folder the admin picked to trust. Empty for `folder` itself. */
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

        .controls {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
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
            isTrusted,
        }: Readonly<{folder: string; isTrusted: boolean}>) {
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
                        isTrusted,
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

        /** Narrowing `inputs.trustedFolder` doesn't survive into the click listener below. */
        const trustedFolder = inputs.trustedFolder;
        const controls = trustedFolder
            ? html`
                  <div class="controls">
                      <span>Trusted through ${trustedFolder}.</span>
                      ${isAdmin
                          ? html`
                                <${ViraButton.assign({
                                    text: 'Forget trust',
                                    buttonSize: ViraSize.Small,
                                    buttonEmphasis: ViraEmphasis.Subtle,
                                    color: ViraColorVariant.Neutral,
                                    isDisabled: state.isSaving,
                                })}
                                    ${listen('click', async () => {
                                        await saveTrust({
                                            folder: trustedFolder,
                                            isTrusted: false,
                                        });
                                    })}
                                ></${ViraButton}>
                            `
                          : nothing}
                  </div>
              `
            : isAdmin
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
                        <${ViraButton.assign({
                            text: 'Trust',
                            buttonSize: ViraSize.Small,
                            isDisabled: state.isSaving,
                        })}
                            ${listen('click', async () => {
                                await saveTrust({
                                    folder: pickedFolder,
                                    isTrusted: true,
                                });
                            })}
                        ></${ViraButton}>
                    </div>
                    <span class="hint">Trusting a folder also trusts every folder in it.</span>
                `
              : html`
                    <span class="hint">Ask an admin to trust it.</span>
                `;

        return html`
            ${inputs.trustedFolder
                ? nothing
                : html`
                      <span>
                          Agent Storm won't run this folder's code until it's trusted: its AI
                          threads (with their hooks and MCP servers), its settings files, its bots,
                          and the programs its Git config names.
                      </span>
                  `}
            ${controls}
            ${state.errorMessage
                ? html`
                      <span class="error">${state.errorMessage}</span>
                  `
                : nothing}
        `;
    },
});
