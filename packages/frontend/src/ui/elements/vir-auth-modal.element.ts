import {
    defineAppElement,
    logIn,
    readLoginState,
    setUpFirstAdmin,
    subscribeLoginState,
    type LoginState,
} from '@agent-storm/core/frontend';
import {css, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraInput,
    ViraInputType,
    ViraModal,
    viraThemeByKeys,
} from 'vira';

/**
 * Asks for a login while nobody is logged in. Before any account exists, it creates the first admin
 * instead, using the setup code the server printed.
 */
export const VirAuthModal = defineAppElement()({
    tagName: 'vir-auth-modal',
    state() {
        return {
            loginState: readLoginState(),
            setupCode: '',
            username: '',
            password: '',
            errorMessage: '',
            isSubmitting: false,
            unsubscribe: undefined as (() => void) | undefined,
        };
    },
    styles: css`
        .body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            width: min(420px, calc(100vw - 48px));
            max-width: 100%;
            box-sizing: border-box;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
        }

        .description {
            font-size: 13px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .error {
            font-size: 13px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .footer {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }

        ${ViraInput} {
            min-width: 0;
            width: 100%;
        }

        @media (max-width: 420px) {
            .body {
                width: calc(100vw - 32px);
            }

            ${ViraButton} {
                width: 100%;
            }
        }
    `,
    init({updateState}) {
        updateState({
            unsubscribe: subscribeLoginState((loginState: LoginState) => {
                updateState({
                    loginState,
                });
            }),
        });
    },
    cleanup({state}) {
        state.unsubscribe?.();
    },
    render({state, updateState}) {
        const isSetup = state.loginState.hasUsers === false;
        const canSubmit =
            !state.isSubmitting &&
            !!state.username.trim() &&
            !!state.password &&
            (!isSetup || !!state.setupCode.trim());

        async function submit() {
            if (!canSubmit) {
                return;
            }
            updateState({
                isSubmitting: true,
                errorMessage: '',
            });
            const errorMessage = isSetup
                ? await setUpFirstAdmin({
                      setupCode: state.setupCode.trim(),
                      username: state.username.trim(),
                      password: state.password,
                  })
                : await logIn({
                      username: state.username.trim(),
                      password: state.password,
                  });
            updateState({
                isSubmitting: false,
                errorMessage: errorMessage || '',
            });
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
                    ${listen('keydown', async (event) => {
                        if (event instanceof KeyboardEvent && event.key === 'Enter') {
                            await submit();
                        }
                    })}
                ></${ViraInput}>
            `;
        }

        return html`
            <${ViraModal.assign({
                open: state.loginState.hasUsers != undefined && !state.loginState.user,
                modalTitle: isSetup ? 'Create the first account' : 'Log in to Agent Storm',
                blockLightDismissal: true,
            })}>
                <div class="body">
                    ${isSetup
                        ? html`
                              <div class="description">
                                  This account will be an admin. Enter the setup code Agent Storm
                                  printed in its terminal output, or the auth secret you used before
                                  accounts existed. To get a new code, delete the
                                  <code>auth-secret</code>
                                  file that output names.
                              </div>
                              ${renderInput({
                                  value: state.setupCode,
                                  placeholder: 'setup code',
                                  type: ViraInputType.Password,
                                  onChange(setupCode) {
                                      updateState({
                                          setupCode,
                                      });
                                  },
                              })}
                          `
                        : nothing}
                    ${renderInput({
                        value: state.username,
                        placeholder: 'username',
                        type: ViraInputType.Default,
                        onChange(username) {
                            updateState({
                                username,
                            });
                        },
                    })}
                    ${renderInput({
                        value: state.password,
                        placeholder: 'password',
                        type: ViraInputType.Password,
                        onChange(password) {
                            updateState({
                                password,
                            });
                        },
                    })}
                    ${state.errorMessage
                        ? html`
                              <div class="error">${state.errorMessage}</div>
                          `
                        : nothing}
                    <div class="footer">
                        <${ViraButton.assign({
                            text: isSetup ? 'Create account' : 'Log in',
                            color: ViraColorVariant.Brand,
                            isDisabled: !canSubmit,
                        })}
                            ${listen('click', submit)}
                        ></${ViraButton}>
                    </div>
                </div>
            </${ViraModal}>
        `;
    },
});
