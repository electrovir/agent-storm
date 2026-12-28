import {
    createUserEndpoint,
    deleteUserEndpoint,
    PluginStatus,
    resetUserPasswordEndpoint,
    updateUserEndpoint,
    UserRole,
    usersEndpoint,
    type FolderInfo,
    type ManagedUser,
    type PluginEntry,
    type PublicUser,
    type UserAccess,
} from '@agent-storm/common';
import {
    defineAppElement,
    fetchApi,
    readLoginState,
    settingsCardCss,
    VirSettingsRow,
} from '@agent-storm/core/frontend';
import {extractErrorMessage, getEnumValues} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraCheckbox,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraInput,
    ViraInputType,
    ViraSize,
    ViraTextArea,
    viraThemeByKeys,
} from 'vira';

const roleLabels: Readonly<Record<UserRole, string>> = {
    [UserRole.Admin]: 'Admin',
    [UserRole.Restricted]: 'Member',
};

/** An account being created, when `userId` is undefined, or edited. */
type UserDraft = Readonly<{
    userId: PublicUser['id'] | undefined;
    username: string;
    password: string;
    role: UserRole;
    access: UserAccess;
    aiPrompt: string;
}>;

const newUserDraft: UserDraft = {
    userId: undefined,
    username: '',
    password: '',
    aiPrompt: '',
    role: UserRole.Restricted,
    access: {
        folders: [],
    },
};

/** The Settings modal's Users section, for admins: creating, editing, and deleting accounts. */
export const VirSettingsUsers = defineAppElement<{
    folderInfo: ReadonlyMap<string, FolderInfo>;
    plugins: ReadonlyArray<PluginEntry>;
}>()({
    tagName: 'vir-settings-users',
    state() {
        return {
            users: undefined as ReadonlyArray<ManagedUser> | undefined,
            draft: undefined as UserDraft | undefined,
            /** The account whose password is being set, and the new password. */
            passwordDraft: undefined as
                | Readonly<{userId: PublicUser['id']; password: string}>
                | undefined,
            /** The account whose Delete button was clicked once, asking for a second click. */
            deletingUserId: undefined as PublicUser['id'] | undefined,
            errorMessage: '',
            isSaving: false,
        };
    },
    styles: css`
        ${settingsCardCss}

        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .warning {
            padding: 12px 16px;
            border-radius: 8px;
            font-size: 13px;
            background-color: ${viraThemeByKeys.yellow['behind-bg'].decoration.background.value};
            color: ${viraThemeByKeys.yellow['behind-bg'].decoration.foreground.value};
        }

        .form {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding: 12px 16px;
        }

        fieldset {
            display: flex;
            flex-wrap: wrap;
            gap: 8px 16px;
            min-width: 0;
            max-height: 200px;
            overflow: auto;
            border: 0;
            padding: 4px 0;
            font-size: 13px;

            & legend {
                font-weight: bold;
                padding: 0;
            }

            & ${ViraCheckbox} {
                min-width: 0;
                overflow-wrap: anywhere;
            }
        }

        .error {
            font-size: 12px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .buttons {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        }
    `,
    init({updateState}) {
        async function loadUsers() {
            try {
                updateState({
                    users: (await fetchApi(usersEndpoint, HttpMethod.Get)).users,
                });
            } catch (error: unknown) {
                updateState({
                    errorMessage: extractErrorMessage(error),
                });
            }
        }
        void loadUsers();
    },
    render({inputs, state, updateState}) {
        const currentUserId = readLoginState().user?.id;

        /**
         * Runs a change to the accounts, then lists them again. A message the server answers with
         * instead of the change shows as the error.
         */
        async function save(
            change: () => Promise<Readonly<{errorMessage: string}> | Readonly<object>>,
        ) {
            if (state.isSaving) {
                return;
            }
            updateState({
                isSaving: true,
                errorMessage: '',
            });
            try {
                const result = await change();
                if ('errorMessage' in result) {
                    updateState({
                        errorMessage: result.errorMessage,
                    });
                } else {
                    updateState({
                        draft: undefined,
                        passwordDraft: undefined,
                        deletingUserId: undefined,
                        users: (await fetchApi(usersEndpoint, HttpMethod.Get)).users,
                    });
                }
            } catch (error: unknown) {
                updateState({
                    errorMessage: extractErrorMessage(error),
                });
            }
            updateState({
                isSaving: false,
            });
        }

        function changeDraft(patch: Partial<UserDraft>) {
            if (state.draft) {
                updateState({
                    draft: {
                        ...state.draft,
                        ...patch,
                    },
                });
            }
        }

        function renderInput({
            value,
            placeholder,
            type,
            onChange,
        }: Readonly<{
            value: string;
            placeholder: string;
            type: ViraInputType;
            onChange: (value: string) => void;
        }>) {
            return html`
                <${ViraInput.assign({
                    value,
                    type,
                    placeholder,
                })}
                    ${listen(ViraInput.events.valueChange, (event) => {
                        onChange(event.detail);
                    })}
                ></${ViraInput}>
            `;
        }

        function renderDraftForm(draft: UserDraft) {
            const isNew = !draft.userId;
            const canSave =
                !state.isSaving && (!isNew || (!!draft.username.trim() && !!draft.password));
            const settings = {
                role: draft.role,
                aiPrompt: draft.aiPrompt,
                access: draft.role === UserRole.Restricted ? draft.access : undefined,
            };
            const activePlugins = inputs.plugins.filter(
                (plugin) => plugin.status === PluginStatus.Active,
            );

            function renderChoices({
                key,
                title,
                choices,
            }: Readonly<{
                key: keyof UserAccess;
                title: string;
                choices: ReadonlyArray<Readonly<{id: string; label: string}>>;
            }>) {
                /** An omitted list means everything of this kind is allowed. */
                const selected = draft.access[key] || choices.map(({id}) => id);
                return html`
                    <fieldset ?disabled=${state.isSaving}>
                        <legend>${title}</legend>
                        ${choices.length
                            ? choices.map(({id, label}) => {
                                  return html`
                                      <${ViraCheckbox.assign({
                                          label,
                                          isDisabled: state.isSaving,
                                          useHorizontalLabel: true,
                                          value: selected.includes(id),
                                          fillWhenChecked: true,
                                      })}
                                          ${listen(ViraCheckbox.events.valueChange, (event) => {
                                              changeDraft({
                                                  access: {
                                                      ...draft.access,
                                                      [key]: event.detail
                                                          ? [
                                                                ...selected,
                                                                id,
                                                            ]
                                                          : selected.filter(
                                                                (value) => value !== id,
                                                            ),
                                                  },
                                              });
                                          })}
                                      ></${ViraCheckbox}>
                                  `;
                              })
                            : html`
                                  <span class="card-hint">None available.</span>
                              `}
                    </fieldset>
                `;
            }

            return html`
                <div class="form">
                    ${isNew
                        ? html`
                              ${renderInput({
                                  value: draft.username,
                                  placeholder: 'username',
                                  type: ViraInputType.Default,
                                  onChange(username) {
                                      changeDraft({
                                          username,
                                      });
                                  },
                              })}
                              ${renderInput({
                                  value: draft.password,
                                  placeholder: 'password',
                                  type: ViraInputType.Password,
                                  onChange(password) {
                                      changeDraft({
                                          password,
                                      });
                                  },
                              })}
                          `
                        : nothing}
                    <${ViraDropdown.assign({
                        options: getEnumValues(UserRole).map((role) => {
                            return {
                                value: role,
                                label: roleLabels[role],
                            };
                        }),
                        selected: [
                            draft.role,
                        ],
                    })}
                        ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                            const role = getEnumValues(UserRole).find((value) => {
                                return value === event.detail[0];
                            });
                            if (role) {
                                changeDraft({
                                    role,
                                });
                            }
                        })}
                    ></${ViraDropdown}>
                    <${ViraTextArea.assign({
                        label: 'AI prompt (optional)',
                        value: draft.aiPrompt,
                        disabled: state.isSaving,
                        placeholder: "Instructions for this user's AI chats",
                    })}
                        ${listen(ViraTextArea.events.valueChange, (event) => {
                            changeDraft({
                                aiPrompt: event.detail,
                            });
                        })}
                    ></${ViraTextArea}>
                    <span class="card-hint">
                        Sent to the AI with every message in new and existing chats.
                    </span>
                    ${draft.role === UserRole.Admin
                        ? html`
                              <span class="card-hint">
                                  Admins can use all folders, panes, and views.
                              </span>
                          `
                        : html`
                              ${renderChoices({
                                  title: 'Folders and their worktrees',
                                  key: 'folders',
                                  choices: [...inputs.folderInfo.values()]
                                      .filter((folder) => !folder.parentRepoPath)
                                      .map(({path}) => {
                                          return {
                                              id: path,
                                              label: path,
                                          };
                                      }),
                              })}
                              ${renderChoices({
                                  title: 'Panes',
                                  key: 'panes',
                                  choices: activePlugins.flatMap(
                                      ({manifest}) => manifest?.panes || [],
                                  ),
                              })}
                              ${renderChoices({
                                  title: 'Views (activity tabs)',
                                  key: 'activities',
                                  choices: activePlugins.flatMap(
                                      ({manifest}) => manifest?.activities || [],
                                  ),
                              })}
                          `}
                    <div class="buttons">
                        <${ViraButton.assign({
                            text: isNew ? 'Create account' : 'Save',
                            color: ViraColorVariant.Brand,
                            isDisabled: !canSave,
                        })}
                            ${listen('click', async () => {
                                if (!canSave) {
                                    return;
                                }
                                await save(() => {
                                    return draft.userId
                                        ? fetchApi(updateUserEndpoint, HttpMethod.Post, {
                                              requestData: {
                                                  ...settings,
                                                  userId: draft.userId,
                                              },
                                          })
                                        : fetchApi(createUserEndpoint, HttpMethod.Post, {
                                              requestData: {
                                                  ...settings,
                                                  username: draft.username.trim(),
                                                  password: draft.password,
                                              },
                                          });
                                });
                            })}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: 'Cancel',
                            color: ViraColorVariant.Neutral,
                            buttonEmphasis: ViraEmphasis.Subtle,
                        })}
                            ${listen('click', () => {
                                updateState({
                                    draft: undefined,
                                    errorMessage: '',
                                });
                            })}
                        ></${ViraButton}>
                    </div>
                </div>
            `;
        }

        function renderPasswordForm(userId: PublicUser['id'], password: string) {
            return html`
                <div class="form">
                    ${renderInput({
                        value: password,
                        placeholder: 'new password',
                        type: ViraInputType.Password,
                        onChange(newPassword) {
                            updateState({
                                passwordDraft: {
                                    userId,
                                    password: newPassword,
                                },
                            });
                        },
                    })}
                    <div class="buttons">
                        <${ViraButton.assign({
                            text: 'Change password',
                            color: ViraColorVariant.Brand,
                            isDisabled: state.isSaving || !password,
                        })}
                            ${listen('click', async () => {
                                if (!password) {
                                    return;
                                }
                                await save(() => {
                                    return fetchApi(resetUserPasswordEndpoint, HttpMethod.Post, {
                                        requestData: {
                                            userId,
                                            password,
                                        },
                                    });
                                });
                            })}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            text: 'Cancel',
                            color: ViraColorVariant.Neutral,
                            buttonEmphasis: ViraEmphasis.Subtle,
                        })}
                            ${listen('click', () => {
                                updateState({
                                    passwordDraft: undefined,
                                    errorMessage: '',
                                });
                            })}
                        ></${ViraButton}>
                    </div>
                </div>
            `;
        }

        function renderUser(user: ManagedUser) {
            const isDeleting = state.deletingUserId === user.id;
            const smallButton = {
                buttonSize: ViraSize.Small,
                color: ViraColorVariant.Neutral,
            } as const;
            return html`
                <div>
                    <${VirSettingsRow.assign({
                        rowTitle:
                            user.id === currentUserId ? `${user.username} (you)` : user.username,
                        description: roleLabels[user.role],
                    })}>
                        <${ViraButton.assign({
                            ...smallButton,
                            text: 'Edit',
                        })}
                            ${listen('click', () => {
                                updateState({
                                    draft: {
                                        ...newUserDraft,
                                        userId: user.id,
                                        username: user.username,
                                        role: user.role,
                                        aiPrompt: user.aiPrompt,
                                        access: user.access || newUserDraft.access,
                                    },
                                    passwordDraft: undefined,
                                    errorMessage: '',
                                });
                            })}
                        ></${ViraButton}>
                        <${ViraButton.assign({
                            ...smallButton,
                            text: 'Change password',
                        })}
                            ${listen('click', () => {
                                updateState({
                                    passwordDraft: {
                                        userId: user.id,
                                        password: '',
                                    },
                                    draft: undefined,
                                    errorMessage: '',
                                });
                            })}
                        ></${ViraButton}>
                        ${user.id === currentUserId
                            ? nothing
                            : html`
                                  <${ViraButton.assign({
                                      ...smallButton,
                                      text: isDeleting ? 'Click again to delete' : 'Delete',
                                      color: ViraColorVariant.Danger,
                                      isDisabled: state.isSaving,
                                  })}
                                      ${listen('click', async () => {
                                          if (state.isSaving) {
                                              return;
                                          } else if (!isDeleting) {
                                              updateState({
                                                  deletingUserId: user.id,
                                              });
                                              return;
                                          }
                                          await save(() => {
                                              return fetchApi(deleteUserEndpoint, HttpMethod.Post, {
                                                  requestData: {
                                                      userId: user.id,
                                                  },
                                              });
                                          });
                                      })}
                                  ></${ViraButton}>
                              `}
                    </${VirSettingsRow}>
                    ${state.draft?.userId === user.id ? renderDraftForm(state.draft) : nothing}
                    ${state.passwordDraft?.userId === user.id
                        ? renderPasswordForm(user.id, state.passwordDraft.password)
                        : nothing}
                </div>
            `;
        }

        return html`
            <div class="warning">
                Members start with no folders. Admins always have full access. Terminals and agents
                run as the same operating system user and can reach files outside shared folders.
                Only give accounts to people you trust with your computer.
            </div>
            ${state.errorMessage
                ? html`
                      <span class="error">${state.errorMessage}</span>
                  `
                : nothing}
            <div class="card">
                ${state.users?.map(renderUser) || nothing}
                ${state.draft && !state.draft.userId
                    ? renderDraftForm(state.draft)
                    : html`
                          <div class="form">
                              <div>
                                  <${ViraButton.assign({
                                      text: 'Add account',
                                      color: ViraColorVariant.Neutral,
                                  })}
                                      ${listen('click', () => {
                                          updateState({
                                              draft: newUserDraft,
                                              passwordDraft: undefined,
                                              errorMessage: '',
                                          });
                                      })}
                                  ></${ViraButton}>
                              </div>
                          </div>
                      `}
            </div>
        `;
    },
});
