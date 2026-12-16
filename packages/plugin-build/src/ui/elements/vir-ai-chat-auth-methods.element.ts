import {
    defineAppElement,
    isAdminLoggedIn,
    settingsCardCss,
    VirSettingsRow,
} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {
    LucidePencilIcon,
    LucidePlusIcon,
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    viraThemeByKeys,
} from 'vira';
import {
    authMethodKinds,
    type AuthMethod,
    type CustomProvider,
    type CustomProviderSummary,
} from '../../build-api.js';
import {
    buildClient,
    listenToAuthMethods,
    listenToCustomProviders,
} from '../../util/build-client.js';
import {
    getAuthMethodColor,
    standaloneAuthMethodKinds,
    VirAiChatAuthMethodForm,
} from './vir-ai-chat-auth-method-form.element.js';
import {providerIcons} from './vir-ai-chat-model-picker-icons.js';

/**
 * The Settings modal's list of saved auth methods, where an admin can rename each, give it a new
 * secret, or delete it, and add new ones. Secrets stay on the server.
 */
export const VirAiChatAuthMethods = defineAppElement()({
    tagName: 'vir-ai-chat-auth-methods',
    state() {
        return {
            /** Undefined until the list loads. */
            authMethods: undefined as ReadonlyArray<AuthMethod> | undefined,
            loadError: undefined as string | undefined,
            customProviders: [] as ReadonlyArray<CustomProvider | CustomProviderSummary>,
            /** The method being edited, `true` while adding one, or undefined for neither. */
            editing: undefined as string | true | undefined,
            error: undefined as string | undefined,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({updateState}) {
        updateState({
            removers: [
                listenToAuthMethods({
                    onList({authMethods}) {
                        updateState({
                            authMethods,
                            loadError: undefined,
                        });
                    },
                    onError(loadError) {
                        updateState({
                            loadError,
                        });
                    },
                }),
                listenToCustomProviders({
                    onList({customProviders}) {
                        updateState({
                            customProviders,
                        });
                    },
                }),
            ],
        });
    },
    cleanup({state}) {
        void Promise.all(state.removers.map(async (remove) => await remove()));
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .form-row {
            padding: 12px 16px;
        }

        .buttons {
            display: flex;
            gap: 4px;
        }

        .error {
            padding: 12px 16px;
            font-size: 12px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            overflow-wrap: anywhere;
        }
    `,
    render({state, updateState}) {
        const isAdmin = isAdminLoggedIn();

        function renderForm(authMethod: Readonly<AuthMethod> | undefined) {
            return html`
                <div class="form-row">
                    <${VirAiChatAuthMethodForm.assign({
                        kinds: standaloneAuthMethodKinds,
                        customProviderId: undefined,
                        authMethod,
                        authMethods: state.authMethods || [],
                        isCancelable: true,
                    })}
                        ${listen(VirAiChatAuthMethodForm.events.saved, () => {
                            updateState({
                                editing: undefined,
                            });
                        })}
                        ${listen(VirAiChatAuthMethodForm.events.cancel, () => {
                            updateState({
                                editing: undefined,
                            });
                        })}
                    ></${VirAiChatAuthMethodForm}>
                </div>
            `;
        }

        async function deleteAuthMethod(authMethod: Readonly<AuthMethod>) {
            if (
                !globalThis.confirm(
                    `Delete '${authMethod.name}'? Threads and defaults that use it fall back to the next default.`,
                )
            ) {
                return;
            }
            updateState({
                error: undefined,
            });
            try {
                await buildClient.call('deleteAuthMethod', {
                    id: authMethod.id,
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            }
        }

        const errorMessage = state.error || state.loadError;
        return html`
            <span class="card-title">Saved sign-in methods</span>
            <div class="card">
                ${(state.authMethods || []).map((authMethod) => {
                    const kind = authMethodKinds[authMethod.kind];
                    const logoDataUrl = state.customProviders.find(
                        ({id}) => id === authMethod.customProviderId,
                    )?.logoDataUrl;
                    return state.editing === authMethod.id
                        ? renderForm(authMethod)
                        : html`
                              <${VirSettingsRow.assign({
                                  rowTitle: html`
                                      <span
                                          style=${css`
                                              display: flex;
                                              align-items: center;
                                              gap: 8px;
                                          `}
                                      >
                                          ${logoDataUrl
                                              ? html`
                                                    <img
                                                        src=${logoDataUrl}
                                                        alt=""
                                                        style=${css`
                                                            width: 16px;
                                                            height: 16px;
                                                        `}
                                                    />
                                                `
                                              : html`
                                                    <${ViraIcon.assign({
                                                        icon: providerIcons[kind.provider],
                                                    })}></${ViraIcon}>
                                                `}
                                          <span
                                              style=${authMethod.color
                                                  ? css`
                                                        color: ${getAuthMethodColor(
                                                            authMethod.color,
                                                        )};
                                                    `
                                                  : nothing}
                                          >
                                              ${authMethod.name}
                                          </span>
                                      </span>
                                  `,
                                  description: kind.label,
                              })}>
                                  ${isAdmin
                                      ? html`
                                            <div class="buttons">
                                                <${ViraButton.assign({
                                                    icon: LucidePencilIcon,
                                                    color: ViraColorVariant.Neutral,
                                                    buttonEmphasis: ViraEmphasis.Subtle,
                                                })}
                                                    ${tooltip(
                                                        kind.secretHint
                                                            ? 'Rename or replace the secret'
                                                            : 'Rename',
                                                    )}
                                                    aria-label=${`Edit ${authMethod.name}`}
                                                    ${listen('click', () => {
                                                        updateState({
                                                            editing: authMethod.id,
                                                        });
                                                    })}
                                                ></${ViraButton}>
                                                <${ViraButton.assign({
                                                    icon: LucideTrashIcon,
                                                    color: ViraColorVariant.Danger,
                                                    buttonEmphasis: ViraEmphasis.Subtle,
                                                })}
                                                    ${tooltip('Delete')}
                                                    aria-label=${`Delete ${authMethod.name}`}
                                                    ${listen('click', async () => {
                                                        await deleteAuthMethod(authMethod);
                                                    })}
                                                ></${ViraButton}>
                                            </div>
                                        `
                                      : nothing}
                              </${VirSettingsRow}>
                          `;
                })}
                ${state.editing === true
                    ? renderForm(undefined)
                    : isAdmin
                      ? html`
                            <${VirSettingsRow.assign({
                                rowTitle: 'Add a sign-in method',
                                description:
                                    'An API key or plan login that threads, folders, or the defaults above can log in with.',
                            })}>
                                <${ViraButton.assign({
                                    icon: LucidePlusIcon,
                                    text: 'Add',
                                    color: ViraColorVariant.Neutral,
                                })}
                                    ${listen('click', () => {
                                        updateState({
                                            editing: true,
                                        });
                                    })}
                                ></${ViraButton}>
                            </${VirSettingsRow}>
                        `
                      : nothing}
                ${errorMessage
                    ? html`
                          <span class="error">${errorMessage}</span>
                      `
                    : nothing}
            </div>
        `;
    },
});
