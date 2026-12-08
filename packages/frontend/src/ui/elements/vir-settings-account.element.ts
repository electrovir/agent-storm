import {changePasswordEndpoint, UserRole} from '@agent-storm/common';
import {
    defineAppElement,
    fetchApi,
    logOut,
    readLoginState,
    settingsCardCss,
    VirSettingsRow,
} from '@agent-storm/core/frontend';
import {extractErrorMessage} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {css, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraColorVariant, ViraInput, ViraInputType, viraThemeByKeys} from 'vira';

/** The Settings modal's Account section: who is logged in, their password, and logging out. */
export const VirSettingsAccount = defineAppElement()({
    tagName: 'vir-settings-account',
    state() {
        return {
            currentPassword: '',
            newPassword: '',
            message: '',
            isError: false,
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

        .password-form {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding: 12px 16px;
        }

        .message {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};

            &.error {
                color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            }
        }
    `,
    render({state, updateState}) {
        const user = readLoginState().user;
        if (!user) {
            return nothing;
        }

        async function changePassword() {
            if (state.isSaving || !state.currentPassword || !state.newPassword) {
                return;
            }
            updateState({
                isSaving: true,
                message: '',
            });
            try {
                const result = await fetchApi(changePasswordEndpoint, HttpMethod.Post, {
                    requestData: {
                        currentPassword: state.currentPassword,
                        newPassword: state.newPassword,
                    },
                });
                updateState(
                    'errorMessage' in result
                        ? {
                              message: result.errorMessage,
                              isError: true,
                          }
                        : {
                              message: 'Password changed.',
                              isError: false,
                              currentPassword: '',
                              newPassword: '',
                          },
                );
            } catch (error: unknown) {
                updateState({
                    message: extractErrorMessage(error),
                    isError: true,
                });
            }
            updateState({
                isSaving: false,
            });
        }

        return html`
            <div class="card">
                <${VirSettingsRow.assign({
                    rowTitle: user.username,
                    description:
                        user.role === UserRole.Admin
                            ? 'Admin: can also manage accounts.'
                            : "Member: can't manage accounts or change settings and actions shared by every account.",
                })}>
                    <${ViraButton.assign({
                        text: 'Log out of all devices',
                        color: ViraColorVariant.Neutral,
                    })}
                        ${listen('click', logOut)}
                    ></${ViraButton}>
                </${VirSettingsRow}>
            </div>
            <span class="card-title">Change password</span>
            <div class="card">
                <div class="password-form">
                    <${ViraInput.assign({
                        value: state.currentPassword,
                        type: ViraInputType.Password,
                        placeholder: 'current password',
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            updateState({
                                currentPassword: event.detail,
                            });
                        })}
                    ></${ViraInput}>
                    <${ViraInput.assign({
                        value: state.newPassword,
                        type: ViraInputType.Password,
                        placeholder: 'new password',
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            updateState({
                                newPassword: event.detail,
                            });
                        })}
                    ></${ViraInput}>
                    ${state.message
                        ? html`
                              <span class="message ${state.isError ? 'error' : ''}">
                                  ${state.message}
                              </span>
                          `
                        : nothing}
                    <div>
                        <${ViraButton.assign({
                            text: 'Change password',
                            color: ViraColorVariant.Brand,
                            isDisabled:
                                state.isSaving || !state.currentPassword || !state.newPassword,
                        })}
                            ${listen('click', changePassword)}
                        ></${ViraButton}>
                    </div>
                </div>
            </div>
        `;
    },
});
