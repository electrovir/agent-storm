import {
    type AppContext,
    defineAppElement,
    settingsCardCss,
    VirSettingsRow,
} from '@agent-storm/core/frontend';
import {findThreadRepos} from '@agent-storm/plugin-build';
import {extractErrorMessage} from '@augment-vir/common';
import {css, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraCheckbox,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraInput,
    ViraInputType,
    ViraLink,
} from 'vira';
import {
    type LinearAccount,
    type LinearAccountPreferences,
    type LinearConnection,
    type LinearPreferences,
} from '../../linear-api.js';
import {linearClient} from '../../util/linear-client.js';
import {isLinearConnected, type LinearState, refreshLinear} from '../../util/linear-state.js';
import {linearMessageStyles} from '../linear-ui-shared.js';

const noDefaultFolderValue = '';

/** The Settings modal's Linear section: connected workspaces, per-org folders & priority views. */
export const VirLinearSettings = defineAppElement<{
    context: AppContext;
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
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }

        .key-entry {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
        }

        .settings-dropdown {
            width: 240px;
            max-width: 100%;
        }
    `,
    render({inputs, state, updateState}) {
        const connection = inputs.linearState.connection.value;
        const accounts = connection?.accounts || [];
        const workspaces = inputs.linearState.workspaces.value;
        const hiddenRepoPaths = (inputs.context.folderData.value.snapshot?.repos || [])
            .filter((repo) => repo.hiddenAtMs)
            .map((repo) => repo.path);
        const repos = findThreadRepos(inputs.context).filter((repo) => {
            return !hiddenRepoPaths.includes(repo.path);
        });

        async function save(write: () => Promise<LinearConnection>) {
            updateState({
                isSaving: true,
                errorMessage: '',
            });
            try {
                await refreshLinear({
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

        async function saveGlobalPreferences(change: Partial<LinearPreferences>) {
            if (!connection) {
                return;
            }
            await save(async () => {
                return await linearClient.call('writePreferences', {
                    isFavoritesOnly: connection.isFavoritesOnly,
                    ...change,
                });
            });
        }

        async function saveAccountPreferences({
            account,
            change,
        }: Readonly<{
            account: Readonly<LinearAccount>;
            change: Partial<LinearAccountPreferences>;
        }>) {
            const loadedViews = workspaces[account.id]?.views;
            await save(async () => {
                return await linearClient.call('writeAccountPreferences', {
                    accountId: account.id,
                    priorityViewIds: loadedViews
                        ? account.priorityViewIds.filter((viewId) => {
                              return loadedViews.some((view) => view.id === viewId);
                          })
                        : account.priorityViewIds,
                    defaultFolderPath: account.defaultFolderPath,
                    ...change,
                });
            });
        }

        async function connect() {
            if (state.isSaving || !state.apiKey.trim()) {
                return;
            }
            await save(async () => {
                return await linearClient.call('addAccount', {
                    apiKey: state.apiKey,
                });
            });
        }

        function renderAccountCard(account: Readonly<LinearAccount>) {
            const orgName = account.organizationName || 'Linear workspace';
            const loadedViews = workspaces[account.id]?.views || [];
            const hasSavedMissingFolder =
                !!account.defaultFolderPath &&
                !repos.some((repo) => repo.path === account.defaultFolderPath);
            const folderOptions = [
                {
                    value: noDefaultFolderValue,
                    label: 'None (ask every time)',
                },
                ...(hasSavedMissingFolder
                    ? [
                          {
                              value: account.defaultFolderPath,
                              label: account.defaultFolderPath,
                          },
                      ]
                    : []),
                ...repos.map((repo) => {
                    return {
                        value: repo.path,
                        label: repo.name,
                    };
                }),
            ];
            const viewOptions = loadedViews.map((view) => {
                return {
                    value: view.id,
                    label: view.name,
                };
            });
            const selectedViewIds = loadedViews.length
                ? account.priorityViewIds.filter((viewId) => {
                      return loadedViews.some((view) => view.id === viewId);
                  })
                : account.priorityViewIds;

            return html`
                <div class="card">
                    <${VirSettingsRow.assign({
                        rowTitle: orgName,
                        description: account.userName
                            ? `Connected as ${account.userName}.`
                            : account.errorMessage || 'Unable to connect to Linear.',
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
                                    return await linearClient.call('removeAccount', {
                                        accountId: account.id,
                                    });
                                });
                            })}
                        ></${ViraButton}>
                    </${VirSettingsRow}>
                    ${account.userName
                        ? html`
                              <${VirSettingsRow.assign({
                                  rowTitle: 'Default folder',
                                  description: `Folder used to start threads and worktrees from ${orgName} issues.`,
                              })}>
                                  <${ViraDropdown.assign({
                                      options: folderOptions,
                                      selected: [
                                          account.defaultFolderPath || noDefaultFolderValue,
                                      ],
                                      isSearchable: true,
                                      isDisabled: state.isSaving,
                                  })}
                                      class="settings-dropdown"
                                      ${listen(
                                          ViraDropdown.events.selectedValuesChange,
                                          async (event) => {
                                              const nextFolderPath = event.detail[0] || '';
                                              if (nextFolderPath === account.defaultFolderPath) {
                                                  return;
                                              }
                                              await saveAccountPreferences({
                                                  account,
                                                  change: {
                                                      defaultFolderPath: nextFolderPath,
                                                  },
                                              });
                                          },
                                      )}
                                  ></${ViraDropdown}>
                              </${VirSettingsRow}>
                              <${VirSettingsRow.assign({
                                  rowTitle: 'Priority views',
                                  description: `Flags a Build thread as a priority when its title, folder, branch, or PR title names a ticket in these ${orgName} views.`,
                              })}>
                                  <${ViraDropdown.assign({
                                      options: viewOptions,
                                      selected: selectedViewIds,
                                      isMultiSelect: true,
                                      isSearchable: true,
                                      placeholder: 'Select views…',
                                      noOptionsText: 'No views.',
                                      isDisabled: state.isSaving,
                                  })}
                                      class="settings-dropdown"
                                      ${listen(
                                          ViraDropdown.events.selectedValuesChange,
                                          async (event) => {
                                              await saveAccountPreferences({
                                                  account,
                                                  change: {
                                                      priorityViewIds: event.detail.map(String),
                                                  },
                                              });
                                          },
                                      )}
                                  ></${ViraDropdown}>
                              </${VirSettingsRow}>
                          `
                        : nothing}
                </div>
            `;
        }

        const addWorkspaceCard = html`
            <div class="card">
                <${VirSettingsRow.assign({
                    rowTitle: accounts.length ? 'Add workspace' : 'API key',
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
            ${accounts.length
                ? html`
                      <span class="card-title">Workspaces</span>
                      ${accounts.map(renderAccountCard)}
                  `
                : nothing}
            ${addWorkspaceCard}
            ${state.errorMessage
                ? html`
                      <span class="error">${state.errorMessage}</span>
                  `
                : nothing}
            ${isLinearConnected(connection) && connection
                ? html`
                      <span class="card-title">Display</span>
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
                                      await saveGlobalPreferences({
                                          isFavoritesOnly: event.detail,
                                      });
                                  })}
                              ></${ViraCheckbox}>
                          </${VirSettingsRow}>
                      </div>
                  `
                : nothing}
        `;
    },
});
