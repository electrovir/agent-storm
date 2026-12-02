import {defineAppElement, settingsCardCss, VirSettingsRow} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraCheckbox,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraInputType,
    ViraLink,
    viraThemeByKeys,
} from 'vira';
import {type LinearConnection, type LinearPreferences} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {
    applyLinearConnection,
    isLinearConnected,
    type LinearState,
} from '../../util/linear-state.js';

/** The Settings modal's Linear section: the API key, and which views do what. */
export const VirLinearSettings = defineAppElement<{
    linearState: LinearState;
}>()({
    tagName: 'vir-linear-settings',
    state() {
        return {
            apiKey: '',
            isSaving: false,
            errorMessage: '',
        };
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }

        .key-entry {
            display: flex;
            align-items: center;
            gap: 8px;
        }

        .views {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            white-space: pre-wrap;
        }
    `,
    render({inputs, state, updateState}) {
        const connection = inputs.linearState.connection.value;
        const loadedViews = inputs.linearState.views.value;
        const views = loadedViews || [];

        async function save(write: () => Promise<LinearConnection>) {
            updateState({
                isSaving: true,
                errorMessage: '',
            });
            try {
                await applyLinearConnection({
                    state: inputs.linearState,
                    connection: await write(),
                });
                updateState({
                    apiKey: '',
                });
            } catch (error) {
                updateState({
                    errorMessage: extractErrorMessage(error),
                });
            } finally {
                updateState({
                    isSaving: false,
                });
            }
        }

        async function savePreferences(change: Partial<LinearPreferences>) {
            if (!connection) {
                return;
            }
            await save(async () => {
                return await linearClient.call('writePreferences', {
                    priorityViewIds: loadedViews
                        ? connection.priorityViewIds.filter((viewId) => {
                              return loadedViews.some((view) => view.id === viewId);
                          })
                        : connection.priorityViewIds,
                    isFavoritesOnly: connection.isFavoritesOnly,
                    ...change,
                });
            });
        }

        async function connect() {
            if (state.isSaving || !state.apiKey.trim()) {
                return;
            }
            await save(async () => {
                return await linearClient.call('writeApiKey', {
                    apiKey: state.apiKey,
                });
            });
        }

        const errorMessage = state.errorMessage || connection?.errorMessage;

        const keyCard = isLinearConnected(connection)
            ? html`
                  <div class="card">
                      <${VirSettingsRow.assign({
                          rowTitle: 'Connected',
                          description: `As ${connection?.userName} in ${connection?.organizationName}.`,
                      })}>
                          <${ViraButton.assign({
                              text: 'Disconnect',
                              buttonEmphasis: ViraEmphasis.Subtle,
                              color: ViraColorVariant.Danger,
                              isDisabled: state.isSaving,
                          })}
                              ${listen('click', async () => {
                                  if (state.isSaving) {
                                      return;
                                  }
                                  await save(async () => {
                                      return await linearClient.call('writeApiKey', {
                                          apiKey: '',
                                      });
                                  });
                              })}
                          ></${ViraButton}>
                      </${VirSettingsRow}>
                  </div>
              `
            : html`
                  <div class="card">
                      <${VirSettingsRow.assign({
                          rowTitle: 'API key',
                          description:
                              "A personal API key from Linear's security settings. It stays on this computer.",
                      })}>
                          <span class="key-entry">
                              <${ViraInput.assign({
                                  value: state.apiKey,
                                  type: ViraInputType.Password,
                                  placeholder: 'lin_api_…',
                                  disableBrowserHelps: true,
                              })}
                                  ${listen(ViraInput.events.valueChange, (event) => {
                                      updateState({
                                          apiKey: event.detail,
                                      });
                                  })}
                                  ${listen('keydown', async (event) => {
                                      if (event.key === 'Enter') {
                                          await connect();
                                      }
                                  })}
                              ></${ViraInput}>
                              <${ViraButton.assign({
                                  text: 'Connect',
                                  isDisabled: state.isSaving || !state.apiKey.trim(),
                              })}
                                  ${listen('click', async () => {
                                      await connect();
                                  })}
                              ></${ViraButton}>
                              <${ViraLink.assign({
                                  link: {
                                      url: 'https://linear.app/settings/account/security',
                                      newTab: true,
                                  },
                              })}>
                                  Create a key
                              </${ViraLink}>
                          </span>
                      </${VirSettingsRow}>
                  </div>
              `;

        return html`
            ${keyCard}
            ${errorMessage
                ? html`
                      <span class="error">${errorMessage}</span>
                  `
                : nothing}
            ${isLinearConnected(connection) && connection
                ? html`
                      <span class="card-title">Views</span>
                      <div class="card">
                          <${VirSettingsRow.assign({
                              rowTitle: 'Starred views only',
                              description: "Lists only the views you starred in Linear's sidebar.",
                          })}>
                              <${ViraCheckbox.assign({
                                  value: connection.isFavoritesOnly,
                                  isDisabled: state.isSaving,
                              })}
                                  ${listen(ViraCheckbox.events.valueChange, async (event) => {
                                      await savePreferences({
                                          isFavoritesOnly: event.detail,
                                      });
                                  })}
                              ></${ViraCheckbox}>
                          </${VirSettingsRow}>
                          <${VirSettingsRow.assign({
                              rowTitle: 'Priority views',
                              description:
                                  'Flags a Build thread as a priority when its title, folder, or branch names a ticket in one of these views.',
                          })}>
                              <span class="views">
                                  ${views.length
                                      ? views.map((view) => {
                                            return html`
                                                <${ViraCheckbox.assign({
                                                    value: connection.priorityViewIds.includes(
                                                        view.id,
                                                    ),
                                                    label: view.name,
                                                    useHorizontalLabel: true,
                                                    isDisabled: state.isSaving,
                                                })}
                                                    ${listen(
                                                        ViraCheckbox.events.valueChange,
                                                        async (event) => {
                                                            await savePreferences({
                                                                priorityViewIds: event.detail
                                                                    ? [
                                                                          ...connection.priorityViewIds,
                                                                          view.id,
                                                                      ]
                                                                    : connection.priorityViewIds.filter(
                                                                          (viewId) => {
                                                                              return (
                                                                                  viewId !== view.id
                                                                              );
                                                                          },
                                                                      ),
                                                            });
                                                        },
                                                    )}
                                                ></${ViraCheckbox}>
                                            `;
                                        })
                                      : 'No views.'}
                              </span>
                          </${VirSettingsRow}>
                      </div>
                  `
                : nothing}
        `;
    },
});
