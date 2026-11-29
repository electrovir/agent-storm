import {defineAppElement, settingsCardCss, VirSettingsRow} from '@agent-storm/core/frontend';
import {extractErrorMessage, getObjectTypedKeys} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {
    LucidePencilIcon,
    LucidePlusIcon,
    LucideTrashIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    viraThemeByKeys,
} from 'vira';
import {authMethodKinds, providerLabels, type AuthMethod} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {VirAiChatAuthMethodForm} from './vir-ai-chat-auth-method-form.element.js';

/**
 * The Settings modal's list of saved auth methods, where each can be renamed, given a new secret,
 * or deleted, and new ones added. Secrets stay on the server.
 */
export const VirAiChatAuthMethods = defineAppElement()({
    tagName: 'vir-ai-chat-auth-methods',
    state() {
        return {
            /** Undefined until the list loads. */
            authMethods: undefined as ReadonlyArray<AuthMethod> | undefined,
            /** The method being edited, `true` while adding one, or undefined for neither. */
            editing: undefined as string | true | undefined,
            error: undefined as string | undefined,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({updateState}) {
        async function load() {
            try {
                updateState({
                    authMethods: (await buildClient.call('listAuthMethods', {})).authMethods,
                    error: undefined,
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            }
        }
        void load();
        updateState({
            removers: [
                buildClient.listen('authMethodsChanged', ({authMethods}) => {
                    updateState({
                        authMethods,
                    });
                }),
                buildClient.listenToReconnect(() => {
                    void load();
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
        function renderForm(authMethod: Readonly<AuthMethod> | undefined) {
            return html`
                <div class="form-row">
                    <${VirAiChatAuthMethodForm.assign({
                        kinds: getObjectTypedKeys(authMethodKinds),
                        authMethod,
                        authMethods: state.authMethods || [],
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

        return html`
            <span class="card-title">Auth methods</span>
            <div class="card">
                ${(state.authMethods || []).map((authMethod) => {
                    const kind = authMethodKinds[authMethod.kind];
                    return state.editing === authMethod.id
                        ? renderForm(authMethod)
                        : html`
                              <${VirSettingsRow.assign({
                                  rowTitle: authMethod.name,
                                  description: `${providerLabels[kind.provider]}: ${kind.label}`,
                              })}>
                                  <div class="buttons">
                                      <${ViraButton.assign({
                                          icon: LucidePencilIcon,
                                          color: ViraColorVariant.Neutral,
                                          buttonEmphasis: ViraEmphasis.Subtle,
                                      })}
                                          ${tooltip('Rename or replace the secret')}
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
                              </${VirSettingsRow}>
                          `;
                })}
                ${state.editing === true
                    ? renderForm(undefined)
                    : html`
                          <${VirSettingsRow.assign({
                              rowTitle: 'Add an auth method',
                              description:
                                  'An API key or Claude plan token that threads, folders, or the defaults above can log in with.',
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
                      `}
                ${state.error
                    ? html`
                          <span class="error">${state.error}</span>
                      `
                    : nothing}
            </div>
        `;
    },
});
