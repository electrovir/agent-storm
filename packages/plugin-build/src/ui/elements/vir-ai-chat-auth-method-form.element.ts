import {defineAppElement} from '@agent-storm/core/frontend';
import {extractErrorMessage, getEnumValues} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraInput,
    ViraLink,
    ViraSize,
    ViraTag,
    viraThemeByKeys,
    type ViraThemeColorName,
} from 'vira';
import {
    AuthMethodColor,
    AuthMethodKind,
    authMethodKinds,
    providerLabels,
    type AuthMethod,
} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';

/** How each auth method color shows. */
export const authMethodColors: Readonly<
    Record<
        AuthMethodColor,
        Readonly<{
            label: string;
            themeColor: ViraThemeColorName;
        }>
    >
> = {
    [AuthMethodColor.Red]: {
        label: 'Red',
        themeColor: 'red',
    },
    [AuthMethodColor.Yellow]: {
        label: 'Yellow',
        themeColor: 'yellow',
    },
    [AuthMethodColor.Green]: {
        label: 'Green',
        themeColor: 'green',
    },
    [AuthMethodColor.Teal]: {
        label: 'Teal',
        themeColor: 'teal',
    },
    [AuthMethodColor.Blue]: {
        label: 'Blue',
        themeColor: 'blue',
    },
    [AuthMethodColor.Purple]: {
        label: 'Purple',
        themeColor: 'purple',
    },
    [AuthMethodColor.Pink]: {
        label: 'Pink',
        themeColor: 'pink',
    },
    [AuthMethodColor.Tan]: {
        label: 'Tan',
        themeColor: 'tan',
    },
};

/**
 * Adds an auth method, or renames one, recolors it, and replaces its secret. Saves through the
 * server.
 */
export const VirAiChatAuthMethodForm = defineAppElement<{
    /** The kinds a new method can be, the first one picked to start. */
    kinds: ReadonlyArray<AuthMethodKind>;
    /** Set to edit this method instead of adding one. */
    authMethod: Readonly<AuthMethod> | undefined;
    /** Every saved method, for picking a plan token's fallback. */
    authMethods: ReadonlyArray<AuthMethod>;
}>()({
    tagName: 'vir-ai-chat-auth-method-form',
    events: {
        saved: defineElementEvent<AuthMethod>(),
        cancel: defineElementEvent<void>(),
    },
    state() {
        return {
            name: '',
            /** Undefined for the first of `kinds`. */
            kind: undefined as AuthMethodKind | undefined,
            secret: '',
            color: undefined as AuthMethodColor | undefined,
            fallbackAuthMethodId: undefined as string | undefined,
            isSaving: false,
            error: undefined as string | undefined,
            /** A `claude setup-token` sign-in, running or holding a token to add. */
            signIn: undefined as
                | Readonly<{
                      sessionId: string;
                      signInUrl: string;
                      isSignedIn: boolean;
                  }>
                | undefined,
            /** The code the sign-in page showed, as the user pasted it. */
            code: '',
            isCheckingCode: false,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({inputs, updateState, host}) {
        updateState({
            name: inputs.authMethod?.name || '',
            color: inputs.authMethod?.color || undefined,
            fallbackAuthMethodId: inputs.authMethod?.fallbackAuthMethodId || undefined,
            removers: [
                buildClient.listen('claudeSetupTokenDone', ({sessionId, errorMessage}) => {
                    const signIn = host.instanceState.signIn;
                    if (sessionId !== signIn?.sessionId) {
                        return;
                    }
                    updateState({
                        signIn: errorMessage
                            ? undefined
                            : {
                                  ...signIn,
                                  isSignedIn: true,
                              },
                        code: '',
                        isCheckingCode: false,
                        error: errorMessage || undefined,
                    });
                }),
            ],
        });
    },
    cleanup({state}) {
        if (state.signIn) {
            void buildClient.call('cancelClaudeSetupToken', {
                sessionId: state.signIn.sessionId,
            });
        }
        void Promise.all(state.removers.map(async (remove) => await remove()));
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 10px;
            font-size: 14px;
        }

        .kinds {
            display: flex;
            flex-wrap: wrap;
            gap: 4px;
        }

        .choice {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }

        .start-sign-in {
            align-self: flex-start;
        }

        .hint {
            font-size: 12px;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            overflow-wrap: anywhere;
        }

        .error {
            font-size: 12px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            overflow-wrap: anywhere;
        }

        .sign-in {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .code-row {
            display: flex;
            align-items: flex-end;
            gap: 8px;

            & ${ViraInput} {
                flex-grow: 1;
            }
        }

        .buttons {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const kind = inputs.authMethod?.kind || state.kind || inputs.kinds[0];
        const isValid =
            !!state.name.trim() &&
            (!!inputs.authMethod ||
                (state.signIn ? state.signIn.isSignedIn : !!state.secret.trim())) &&
            !!kind;
        const canSignIn = !inputs.authMethod && kind === AuthMethodKind.ClaudeOauthToken;
        const isBusy = state.isSaving || !!state.signIn;
        const isOneProvider =
            new Set(inputs.kinds.map((option) => authMethodKinds[option].provider)).size < 2;
        const fallbackOptions =
            kind === AuthMethodKind.ClaudeOauthToken
                ? inputs.authMethods.filter((authMethod) => {
                      return (
                          authMethod.kind === AuthMethodKind.ClaudeOauthToken &&
                          authMethod.id !== inputs.authMethod?.id
                      );
                  })
                : [];
        /** A fallback deleted since, or of a kind switched away from, is no fallback. */
        const fallbackAuthMethodId = fallbackOptions.find(
            ({id}) => id === state.fallbackAuthMethodId,
        )?.id;

        async function save() {
            if (!isValid || state.isSaving) {
                return;
            }
            updateState({
                isSaving: true,
                error: undefined,
            });
            try {
                if (inputs.authMethod) {
                    await buildClient.call('updateAuthMethod', {
                        id: inputs.authMethod.id,
                        name: state.name,
                        secret: state.secret || undefined,
                        color: state.color,
                        fallbackAuthMethodId,
                    });
                    dispatch(
                        new events.saved({
                            detail: {
                                ...inputs.authMethod,
                                name: state.name.trim(),
                                color: state.color,
                                fallbackAuthMethodId,
                            },
                        }),
                    );
                } else {
                    const {authMethod} = state.signIn
                        ? await buildClient.call('addClaudeSetupToken', {
                              sessionId: state.signIn.sessionId,
                              name: state.name,
                              color: state.color,
                              fallbackAuthMethodId,
                          })
                        : await buildClient.call('addAuthMethod', {
                              name: state.name,
                              kind,
                              secret: state.secret,
                              color: state.color,
                              fallbackAuthMethodId,
                          });
                    /** The server dropped the sign-in once it saved the token. */
                    updateState({
                        signIn: undefined,
                    });
                    dispatch(
                        new events.saved({
                            detail: authMethod,
                        }),
                    );
                }
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            } finally {
                updateState({
                    isSaving: false,
                });
            }
        }

        async function saveOnEnter(event: KeyboardEvent) {
            if (event.key === 'Enter') {
                event.preventDefault();
                await save();
            }
        }

        async function startSignIn() {
            if (isBusy) {
                return;
            }
            updateState({
                isSaving: true,
                error: undefined,
            });
            try {
                updateState({
                    signIn: {
                        ...(await buildClient.call('startClaudeSetupToken', {})),
                        isSignedIn: false,
                    },
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            } finally {
                updateState({
                    isSaving: false,
                });
            }
        }

        async function sendCode() {
            if (!state.signIn || !state.code.trim() || state.isCheckingCode) {
                return;
            }
            updateState({
                isCheckingCode: true,
                error: undefined,
            });
            try {
                await buildClient.call('sendClaudeSetupTokenCode', {
                    sessionId: state.signIn.sessionId,
                    code: state.code,
                });
            } catch (error) {
                updateState({
                    isCheckingCode: false,
                    error: extractErrorMessage(error),
                });
            }
        }

        async function cancelSignIn() {
            if (!state.signIn) {
                return;
            }
            const sessionId = state.signIn.sessionId;
            updateState({
                signIn: undefined,
                code: '',
                isCheckingCode: false,
            });
            try {
                await buildClient.call('cancelClaudeSetupToken', {
                    sessionId,
                });
            } catch (error) {
                updateState({
                    error: extractErrorMessage(error),
                });
            }
        }

        const signInSection = state.signIn?.isSignedIn
            ? html`
                  <span class="hint">Signed in. Name it and press Add to save it.</span>
              `
            : state.signIn
              ? html`
                    <div class="sign-in">
                        <span class="hint">
                            Approve the sign-in on the page that just opened in your browser, and
                            this finishes on its own. No page opened, or you're on another device?
                            Open the link below, approve, and paste the code Claude shows.
                        </span>
                        <${ViraLink.assign({
                            link: {
                                url: state.signIn.signInUrl,
                                newTab: true,
                            },
                        })}>
                            Open sign-in page
                        </${ViraLink}>
                        <div class="code-row">
                            <${ViraInput.assign({
                                label: 'Code from Claude',
                                value: state.code,
                                disableBrowserHelps: true,
                                disabled: state.isCheckingCode,
                            })}
                                ${listen('keydown', async (event) => {
                                    if (event.key === 'Enter') {
                                        event.preventDefault();
                                        await sendCode();
                                    }
                                })}
                                ${listen(ViraInput.events.valueChange, (event) => {
                                    updateState({
                                        code: event.detail,
                                    });
                                })}
                            ></${ViraInput}>
                            <${ViraButton.assign({
                                text: state.isCheckingCode ? 'Checking…' : 'Submit code',
                                isDisabled: !state.code.trim() || state.isCheckingCode,
                            })}
                                ${listen('click', async () => {
                                    if (!state.code.trim() || state.isCheckingCode) {
                                        return;
                                    }
                                    await sendCode();
                                })}
                            ></${ViraButton}>
                        </div>
                    </div>
                `
              : html`
                    ${canSignIn
                        ? html`
                              <${ViraButton.assign({
                                  text: state.isSaving ? 'Starting sign-in…' : 'Sign in to Claude',
                                  color: ViraColorVariant.Info,
                                  isDisabled: isBusy,
                              })}
                                  class="start-sign-in"
                                  ${listen('click', async () => {
                                      if (isBusy) {
                                          return;
                                      }
                                      await startSignIn();
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                    <${ViraInput.assign({
                        label: inputs.authMethod
                            ? 'New secret'
                            : kind
                              ? authMethodKinds[kind].label
                              : 'Secret',
                        value: state.secret,
                        placeholder: inputs.authMethod ? 'Blank keeps the current one' : '',
                        disableBrowserHelps: true,
                        disabled: isBusy,
                    })}
                        ${listen('keydown', saveOnEnter)}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            updateState({
                                secret: event.detail,
                            });
                        })}
                    ></${ViraInput}>
                    ${kind && !inputs.authMethod
                        ? html`
                              <span class="hint">${authMethodKinds[kind].secretHint}</span>
                          `
                        : nothing}
                `;

        return html`
            <${ViraInput.assign({
                label: 'Name',
                value: state.name,
                placeholder: 'Work API key',
                disableBrowserHelps: true,
                disabled: state.isSaving,
            })}
                ${listen('keydown', saveOnEnter)}
                ${listen(ViraInput.events.valueChange, (event) => {
                    updateState({
                        name: event.detail,
                    });
                })}
            ></${ViraInput}>
            ${inputs.authMethod || inputs.kinds.length < 2
                ? nothing
                : html`
                      <div class="kinds" role="radiogroup" aria-label="Kind">
                          ${inputs.kinds.map((option) => {
                              return html`
                                  <${ViraTag.assign({
                                      text: isOneProvider
                                          ? authMethodKinds[option].label
                                          : `${providerLabels[authMethodKinds[option].provider]}: ${authMethodKinds[option].label}`,
                                      isClickable: {
                                          selected: option === kind,
                                      },
                                      color: ViraColorVariant.Info,
                                      size: ViraSize.Small,
                                      disabled: isBusy,
                                  })}
                                      role="radio"
                                      aria-checked=${option === kind}
                                      ${listen(ViraTag.events.toggle, () => {
                                          if (isBusy) {
                                              return;
                                          }
                                          updateState({
                                              kind: option,
                                          });
                                      })}
                                  ></${ViraTag}>
                              `;
                          })}
                      </div>
                  `}
            ${signInSection}
            <div class="choice">
                <span class="hint" id="color-label">Color</span>
                <div class="kinds" role="radiogroup" aria-labelledby="color-label">
                    ${[
                        undefined,
                        ...getEnumValues(AuthMethodColor),
                    ].map((color) => {
                        return html`
                            <${ViraTag.assign({
                                text: color ? authMethodColors[color].label : 'None',
                                isClickable: {
                                    selected: color === state.color,
                                },
                                color: color
                                    ? authMethodColors[color].themeColor
                                    : ViraColorVariant.Neutral,
                                size: ViraSize.Small,
                                disabled: state.isSaving,
                            })}
                                role="radio"
                                aria-checked=${color === state.color}
                                ${listen(ViraTag.events.toggle, () => {
                                    if (state.isSaving) {
                                        return;
                                    }
                                    updateState({
                                        color,
                                    });
                                })}
                            ></${ViraTag}>
                        `;
                    })}
                </div>
            </div>
            ${fallbackOptions.length
                ? html`
                      <div class="choice">
                          <span class="hint" id="fallback-label">
                              When this plan hits its limit, switch to
                          </span>
                          <div class="kinds" role="radiogroup" aria-labelledby="fallback-label">
                              ${[
                                  {
                                      id: undefined,
                                      name: 'No other plan',
                                  },
                                  ...fallbackOptions,
                              ].map((option) => {
                                  return html`
                                      <${ViraTag.assign({
                                          text: option.name,
                                          isClickable: {
                                              selected: option.id === fallbackAuthMethodId,
                                          },
                                          color: ViraColorVariant.Info,
                                          size: ViraSize.Small,
                                          disabled: state.isSaving,
                                      })}
                                          role="radio"
                                          aria-checked=${option.id === fallbackAuthMethodId}
                                          ${listen(ViraTag.events.toggle, () => {
                                              if (state.isSaving) {
                                                  return;
                                              }
                                              updateState({
                                                  fallbackAuthMethodId: option.id,
                                              });
                                          })}
                                      ></${ViraTag}>
                                  `;
                              })}
                          </div>
                      </div>
                  `
                : nothing}
            ${state.error
                ? html`
                      <span class="error">${state.error}</span>
                  `
                : nothing}
            <div class="buttons">
                <${ViraButton.assign({
                    text: 'Cancel',
                    color: ViraColorVariant.Neutral,
                    buttonEmphasis: ViraEmphasis.Subtle,
                })}
                    ${listen('click', async () => {
                        if (state.signIn) {
                            await cancelSignIn();
                            return;
                        }
                        dispatch(
                            new events.cancel({
                                detail: undefined,
                            }),
                        );
                    })}
                ></${ViraButton}>
                <${ViraButton.assign({
                    text: inputs.authMethod ? 'Save' : 'Add',
                    isDisabled: !isValid || state.isSaving,
                })}
                    ${listen('click', async () => {
                        if (!isValid || state.isSaving) {
                            return;
                        }
                        await save();
                    })}
                ></${ViraButton}>
            </div>
        `;
    },
});
