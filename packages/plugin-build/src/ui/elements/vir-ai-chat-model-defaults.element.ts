import {type Settings} from '@agent-storm/common';
import {
    defineAppElement,
    settingsCardCss,
    VirSettingsRow,
    type ValueUpdate,
} from '@agent-storm/core/frontend';
import {mapEnumToObject, omitObjectKeys} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {AiProvider, authScopesByOrigin, ThreadOrigin} from '../../build-api.js';
import {
    listAuthMethodCandidates,
    readAuthDefaults,
    writeAuthDefaults,
} from '../../util/auth-default-settings.js';
import {
    pluginThreadModelLabels,
    readModelDefaults,
    writeModelDefaults,
    type ModelDefault,
    type ModelDefaults,
} from '../../util/model-default-settings.js';
import {VirAiChatAuthPicker} from './vir-ai-chat-auth-picker.element.js';
import {VirAiChatModelPicker} from './vir-ai-chat-model-picker.element.js';

/**
 * The Settings modal's editor for the model and effort new AI chats start with: the global default,
 * with `folder` set a folder's, or with `origin` set the model and auth method a plugin's threads
 * run on.
 */
export const VirAiChatModelDefaults = defineAppElement<
    {
        settings: Readonly<Settings>;
    } & (
        | {
              /** Set to edit the model of background threads instead of a chat default. */
              origin: keyof typeof pluginThreadModelLabels | undefined;
              folder?: undefined;
          }
        | {
              origin?: undefined;
              /** Set to edit a folder's default instead of the global one. */
              folder: string | undefined;
          }
    )
>()({
    tagName: 'vir-ai-chat-model-defaults',
    events: {
        settingsChange: defineElementEvent<ValueUpdate<Settings>>(),
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
        }
    `,
    render({inputs: {folder, origin, settings}, dispatch, events}) {
        const defaults = readModelDefaults(settings);
        const value = origin
            ? defaults.origins?.[origin]
            : folder
              ? defaults.folders[folder]
              : defaults.global || undefined;
        const unsetDescription = origin
            ? "Unset, these threads start on their folder's AI chat default."
            : folder
              ? 'Uses your Chat & models default until you pick a model in this repo.'
              : 'Unset, your next pick in any AI chat sets this.';

        function changeDefault(newValue: Readonly<ModelDefault> | undefined) {
            dispatch(
                new events.settingsChange({
                    detail(current) {
                        const currentDefaults = readModelDefaults(current);
                        const updated: ModelDefaults = origin
                            ? {
                                  ...currentDefaults,
                                  origins: newValue
                                      ? {
                                            ...currentDefaults.origins,
                                            [origin]: newValue,
                                        }
                                      : omitObjectKeys(currentDefaults.origins || {}, [
                                            origin,
                                        ]),
                              }
                            : folder
                              ? {
                                    ...currentDefaults,
                                    folders: newValue
                                        ? {
                                              ...currentDefaults.folders,
                                              [folder]: newValue,
                                          }
                                        : omitObjectKeys(currentDefaults.folders, [
                                              folder,
                                          ]),
                                }
                              : {
                                    ...currentDefaults,
                                    global: newValue,
                                };
                        return writeModelDefaults({
                            settings: current,
                            defaults: updated,
                        });
                    },
                }),
            );
        }

        /** An unset default shows what it falls back to. */
        const shown = value || defaults.global;
        const shownProvider = shown?.provider || AiProvider.Claude;
        const originAuthMethodId = origin
            ? readAuthDefaults(settings).origins?.[origin]?.[shownProvider]
            : undefined;

        function changeOriginAuth(authMethodId: string | undefined) {
            if (!origin) {
                return;
            }
            dispatch(
                new events.settingsChange({
                    detail(current) {
                        const currentModels = readModelDefaults(current);
                        const currentAuth = readAuthDefaults(current);
                        /** The auth method only counts for the model it was picked beside. */
                        const pinnedModels: ModelDefaults =
                            authMethodId && !currentModels.origins?.[origin]
                                ? {
                                      ...currentModels,
                                      origins: {
                                          ...currentModels.origins,
                                          [origin]: shown || {
                                              provider: shownProvider,
                                              model: '',
                                              effort: undefined,
                                              speedTier: undefined,
                                          },
                                      },
                                  }
                                : currentModels;
                        const originAuth = {
                            ...currentAuth.origins?.[origin],
                            [shownProvider]: authMethodId,
                        };
                        return writeAuthDefaults({
                            settings: writeModelDefaults({
                                settings: current,
                                defaults: pinnedModels,
                            }),
                            defaults: {
                                ...currentAuth,
                                origins: {
                                    ...currentAuth.origins,
                                    [origin]: authMethodId
                                        ? originAuth
                                        : omitObjectKeys(originAuth, [
                                              shownProvider,
                                          ]),
                                },
                            },
                        });
                    },
                }),
            );
        }

        const authRow = origin
            ? html`
                  <${VirSettingsRow.assign({
                      rowTitle: 'Sign-in',
                      description: originAuthMethodId
                          ? 'What these threads log in with, including ones already started.'
                          : 'Required. Pick what these threads log in with.',
                      isModified: !!originAuthMethodId,
                  })}
                      ${listen(VirSettingsRow.events.reset, () => {
                          changeOriginAuth(undefined);
                      })}
                  >
                      <${VirAiChatAuthPicker.assign({
                          provider: shownProvider,
                          customProviderId: shown?.customProviderId || undefined,
                          candidateIds: [
                              originAuthMethodId,
                          ],
                          authScope: authScopesByOrigin[origin],
                          isDisabled: false,
                          unsetLabel: 'Not set',
                      })}
                          ${listen(VirAiChatAuthPicker.events.authMethodChange, (event) => {
                              changeOriginAuth(event.detail);
                          })}
                          ${listen(VirAiChatAuthPicker.events.authMethodUnset, () => {
                              changeOriginAuth(undefined);
                          })}
                      ></${VirAiChatAuthPicker}>
                  </${VirSettingsRow}>
              `
            : nothing;
        return html`
            <div class="card">
                <${VirSettingsRow.assign({
                    rowTitle: origin ? pluginThreadModelLabels[origin] : 'Model & effort',
                    description: value
                        ? origin
                            ? 'The model these threads run on, including ones already started.'
                            : 'The model a new AI chat starts with.'
                        : unsetDescription,
                    isModified: !!value,
                })}
                    ${listen(VirSettingsRow.events.reset, () => {
                        changeDefault(undefined);
                    })}
                >
                    <${VirAiChatModelPicker.assign({
                        provider: shownProvider,
                        customProviderId: shown?.customProviderId || undefined,
                        model: shown?.model || '',
                        effort: shown?.effort || undefined,
                        speedTier: shown?.speedTier || undefined,
                        isUltracodeEnabled: !!shown?.isUltracodeEnabled,
                        authCandidateIds: mapEnumToObject(AiProvider, (provider) => {
                            return listAuthMethodCandidates({
                                defaults: readAuthDefaults(settings),
                                folder: folder || '',
                                provider,
                                threadAuthMethodId: undefined,
                                origin,
                            });
                        }),
                        authScope: authScopesByOrigin[origin || ThreadOrigin.User],
                        checksSpeedTier: false,
                        threadId: undefined,
                        isDisabled: false,
                    })}
                        ${listen(VirAiChatModelPicker.events.modelChange, (event) => {
                            changeDefault(event.detail);
                        })}
                    ></${VirAiChatModelPicker}>
                </${VirSettingsRow}>
                ${authRow}
            </div>
        `;
    },
});
