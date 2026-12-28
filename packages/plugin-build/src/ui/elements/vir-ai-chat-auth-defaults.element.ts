import {type Settings} from '@agent-storm/common';
import {
    defineAppElement,
    settingsCardCss,
    VirSettingsRow,
    type ValueUpdate,
} from '@agent-storm/core/frontend';
import {getEnumValues, omitObjectKeys} from '@augment-vir/common';
import {css, defineElementEvent, html, listen} from 'element-vir';
import {AiProvider, AuthScope, providerLabels, usesCustomProvider} from '../../build-api.js';
import {readAuthDefaults, writeAuthDefaults} from '../../util/auth-default-settings.js';
import {VirAiChatAuthPicker} from './vir-ai-chat-auth-picker.element.js';

/** The Settings modal's editor for what each provider logs in with, globally or in one folder. */
export const VirAiChatAuthDefaults = defineAppElement<{
    settings: Readonly<Settings>;
    /** Set to edit a folder's defaults instead of the global ones. */
    folder: string | undefined;
}>()({
    tagName: 'vir-ai-chat-auth-defaults',
    events: {
        settingsChange: defineElementEvent<ValueUpdate<Settings>>(),
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }
    `,
    render({inputs, dispatch, events}) {
        const defaults = readAuthDefaults(inputs.settings);
        const folder = inputs.folder;

        function changeDefault({
            provider,
            authMethodId,
        }: Readonly<{
            provider: AiProvider;
            /** Undefined clears the default. */
            authMethodId: string | undefined;
        }>) {
            dispatch(
                new events.settingsChange({
                    detail(current) {
                        const currentDefaults = readAuthDefaults(current);
                        const providerDefaults = folder
                            ? currentDefaults.folders[folder] || {}
                            : currentDefaults.global;
                        const updatedProviderDefaults = authMethodId
                            ? {
                                  ...providerDefaults,
                                  [provider]: authMethodId,
                              }
                            : omitObjectKeys(providerDefaults, [
                                  provider,
                              ]);
                        return writeAuthDefaults({
                            settings: current,
                            defaults: folder
                                ? {
                                      ...currentDefaults,
                                      folders: {
                                          ...currentDefaults.folders,
                                          [folder]: updatedProviderDefaults,
                                      },
                                  }
                                : {
                                      ...currentDefaults,
                                      global: updatedProviderDefaults,
                                  },
                        });
                    },
                }),
            );
        }

        return html`
            <span class="card-title">
                ${folder ? 'Sign-in overrides' : 'Default sign-in'}
                <small>Just you</small>
            </span>
            <div class="card">
                ${getEnumValues(AiProvider)
                    /** Each custom provider has only its own auth methods, so none needs a default. */
                    .filter((provider) => !usesCustomProvider[provider])
                    .map((provider) => {
                        const value = folder
                            ? defaults.folders[folder]?.[provider]
                            : defaults.global[provider];
                        return html`
                            <${VirSettingsRow.assign({
                                rowTitle: providerLabels[provider],
                                description: value
                                    ? `What ${providerLabels[provider]} threads${folder ? ' here' : ''} log in with when they don't pick their own.`
                                    : folder
                                      ? 'Inherits your default sign-in.'
                                      : `Unset, ${providerLabels[provider]} threads use the first saved ${providerLabels[provider]} auth method.`,
                                isModified: !!value,
                            })}
                                ${listen(VirSettingsRow.events.reset, () => {
                                    changeDefault({
                                        provider,
                                        authMethodId: undefined,
                                    });
                                })}
                            >
                                <${VirAiChatAuthPicker.assign({
                                    provider,
                                    customProviderId: undefined,
                                    candidateIds: folder
                                        ? [
                                              value,
                                              defaults.global[provider],
                                          ]
                                        : [value],
                                    authScope: AuthScope.Build,
                                    isDisabled: false,
                                    unsetLabel: folder ? 'Use default' : undefined,
                                })}
                                    ${listen(
                                        VirAiChatAuthPicker.events.authMethodChange,
                                        (event) => {
                                            changeDefault({
                                                provider,
                                                authMethodId: event.detail,
                                            });
                                        },
                                    )}
                                    ${listen(VirAiChatAuthPicker.events.authMethodUnset, () => {
                                        changeDefault({
                                            provider,
                                            authMethodId: undefined,
                                        });
                                    })}
                                ></${VirAiChatAuthPicker}>
                            </${VirSettingsRow}>
                        `;
                    })}
            </div>
        `;
    },
});
