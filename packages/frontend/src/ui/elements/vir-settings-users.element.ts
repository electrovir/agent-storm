import {
    createUserEndpoint,
    deleteUserEndpoint,
    resetUserPasswordEndpoint,
    updateUserEndpoint,
    UserRole,
    usersEndpoint,
    type PublicUser,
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
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraInput,
    ViraInputType,
    ViraSize,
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
}>;

const newUserDraft: UserDraft = {
    userId: undefined,
    username: '',
    password: '',
    role: UserRole.Restricted,
};

/** The Settings modal's Users section, for admins: creating, editing, and deleting accounts. */
export const VirSettingsUsers = defineAppElement()({
    tagName: 'vir-settings-users',
    state() {
        return {
            users: undefined as ReadonlyArray<PublicUser> | undefined,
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
    render({state, updateState}) {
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
            };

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

        function renderUser(user: PublicUser) {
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
                Every account can use every folder and terminal in Agent Storm. Each one only sees
                its own tabs, Build threads, and folder activity, which keeps people out of each
                other's way but is not security. Only give accounts to people you would trust with
                your whole computer.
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
