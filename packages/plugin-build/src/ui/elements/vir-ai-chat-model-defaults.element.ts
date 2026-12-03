import {type Settings} from '@agent-storm/common';
import {
    defineAppElement,
    settingsCardCss,
    VirSettingsRow,
    type AppContext,
    type ValueUpdate,
} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {getEnumValues, mapEnumToObject, omitObjectKeys} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraDropdown} from 'vira';
import {AiProvider, authScopesByOrigin, RuntimeMode, ThreadOrigin} from '../../build-api.js';
import {
    listAuthMethodCandidates,
    readAuthDefaults,
    writeAuthDefaults,
} from '../../util/auth-default-settings.js';
import {findThreadRepos} from '../../util/build-state.js';
import {
    pluginThreadModelLabels,
    readModelDefaults,
    readRuntimeModeDefaults,
    writeModelDefaults,
    writeRuntimeModeDefaults,
    type ModelDefault,
    type ModelDefaults,
} from '../../util/model-default-settings.js';
import {findPathName} from '../../util/thread-timeline.js';
import {VirAiChatAuthPicker} from './vir-ai-chat-auth-picker.element.js';
import {VirAiChatModelPicker} from './vir-ai-chat-model-picker.element.js';
import {runtimeModeDisplays} from './vir-ai-chat-permissions.element.js';

/**
 * The Settings modal's editor for the model, effort, and runtime mode new AI chats start with: the
 * global default, with `folderPicker` set a folder's, or with `origin` set the model and auth
 * method a plugin's threads run on.
 */
export const VirAiChatModelDefaults = defineAppElement<{
    context: AppContext;
    settings: Readonly<Settings>;
    /** Set to edit the model of background threads instead of a chat default. */
    origin: keyof typeof pluginThreadModelLabels | undefined;
    /** Set to edit a folder's default instead of the global one. */
    folderPicker:
        | Readonly<{
              /** Undefined until one is picked. */
              folder: string | undefined;
          }>
        | undefined;
}>()({
    tagName: 'vir-ai-chat-model-defaults',
    events: {
        settingsChange: defineElementEvent<ValueUpdate<Settings>>(),
        folderSelect: defineElementEvent<string>(),
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
        }
    `,
    render({inputs, dispatch, events}) {
        const defaults = readModelDefaults(inputs.settings);
        const folder = inputs.folderPicker?.folder;
        const folderRepos = findThreadRepos(inputs.context);
        const origin = inputs.origin;
        const value = origin
            ? defaults.origins?.[origin]
            : inputs.folderPicker
              ? folder
                  ? defaults.folders[folder]
                  : undefined
              : defaults.global || undefined;
        const unsetDescription = origin
            ? "Unset, these threads start on their folder's AI chat default."
            : inputs.folderPicker
              ? 'Unset, new chats here use the global default until your next pick in one sets this.'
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

        const folderRow = inputs.folderPicker
            ? html`
                  <${VirSettingsRow.assign({
                      rowTitle: 'Folder',
                      description: 'Modify per-folder settings.',
                  })}>
                      <${ViraDropdown.assign({
                          options: [
                              ...folderRepos,
                              /**
                               * The folder list only has saved repos and their worktrees, so a
                               * sidebar folder that only threads point at, such as one deleted from
                               * disk, needs its own option to show as selected.
                               */
                              ...(folder && !folderRepos.some((repo) => repo.path === folder)
                                  ? [
                                        {
                                            path: folder,
                                            name: findPathName(folder),
                                        },
                                    ]
                                  : []),
                          ]
                              .map((repo) => {
                                  return {
                                      value: repo.path,
                                      label: repo.name,
                                  };
                              })
                              .toSorted((first, second) => first.label.localeCompare(second.label)),
                          selected: folder
                              ? [
                                    folder,
                                ]
                              : [],
                          placeholder: 'Pick a folder...',
                          isSearchable: true,
                      })}
                          ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                              const path = event.detail[0];
                              if (path) {
                                  dispatch(
                                      new events.folderSelect({
                                          detail: path,
                                      }),
                                  );
                              }
                          })}
                      ></${ViraDropdown}>
                  </${VirSettingsRow}>
              `
            : nothing;

        /** An unset default shows what it falls back to. */
        const shown = value || defaults.global;
        const shownProvider = shown?.provider || AiProvider.Claude;
        const originAuthMethodId = origin
            ? readAuthDefaults(inputs.settings).origins?.[origin]?.[shownProvider]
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
                      rowTitle: 'Auth',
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
        const modelRows =
            inputs.folderPicker && !folder
                ? nothing
                : html`
                      <${VirSettingsRow.assign({
                          rowTitle: origin ? pluginThreadModelLabels[origin] : 'Model',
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
                                      defaults: readAuthDefaults(inputs.settings),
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
                  `;

        const runtimeModeDefaults = readRuntimeModeDefaults(inputs.settings);
        const runtimeModeValue = folder
            ? runtimeModeDefaults.folders[folder]
            : runtimeModeDefaults.global || undefined;

        function changeRuntimeModeDefault(newValue: RuntimeMode | undefined) {
            dispatch(
                new events.settingsChange({
                    detail(current) {
                        const currentDefaults = readRuntimeModeDefaults(current);
                        return writeRuntimeModeDefaults({
                            settings: current,
                            defaults: folder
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
                                  },
                        });
                    },
                }),
            );
        }

        /** Background threads keep their own modes, so only chat defaults get this row. */
        const runtimeModeRow =
            origin || (inputs.folderPicker && !folder)
                ? nothing
                : html`
                      <${VirSettingsRow.assign({
                          rowTitle: 'Runtime mode',
                          description: runtimeModeValue
                              ? 'What a new AI chat may do without asking.'
                              : inputs.folderPicker
                                ? 'Unset, new chats here use the global default.'
                                : 'Unset, new chats start with full access.',
                          isModified: !!runtimeModeValue,
                      })}
                          ${listen(VirSettingsRow.events.reset, () => {
                              changeRuntimeModeDefault(undefined);
                          })}
                      >
                          <${ViraDropdown.assign({
                              options: getEnumValues(RuntimeMode).map((mode) => {
                                  return {
                                      value: mode,
                                      label: runtimeModeDisplays[mode].label,
                                  };
                              }),
                              selected: [
                                  runtimeModeValue ||
                                      (folder ? runtimeModeDefaults.global : undefined) ||
                                      RuntimeMode.FullAccess,
                              ],
                          })}
                              ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                                  const mode = event.detail[0];
                                  if (mode && check.isEnumValue(mode, RuntimeMode)) {
                                      changeRuntimeModeDefault(mode);
                                  }
                              })}
                          ></${ViraDropdown}>
                      </${VirSettingsRow}>
                  `;

        return html`
            <div class="card">${folderRow} ${modelRows} ${runtimeModeRow}</div>
        `;
    },
});
