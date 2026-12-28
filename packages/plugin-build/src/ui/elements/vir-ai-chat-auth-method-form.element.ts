import {defineAppElement} from '@agent-storm/core/frontend';
import {AuthMethodColor} from '@agent-storm/plugin-usage/src/usage-api.js';
import {
    extractErrorMessage,
    getEnumValues,
    getObjectTypedKeys,
    type SelectFrom,
} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraCheckbox,
    viraColorPalette,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraInput,
    ViraLink,
    viraThemeByKeys,
    type ViraThemeColorName,
} from 'vira';
import {
    authMethodKinds,
    AuthScope,
    authScopeLabels,
    providerLabels,
    usesCustomProvider,
    type AuthMethod,
    type AuthMethodKind,
} from '../../build-api.js';
import {canFallBackTo} from '../../util/auth-default-settings.js';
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

/** Every kind but a custom provider's, which only its own provider's auth picker adds. */
export const standaloneAuthMethodKinds = getObjectTypedKeys(authMethodKinds).filter((kind) => {
    return !usesCustomProvider[authMethodKinds[kind].provider];
});

/** The CSS color an auth method's color shows as. */
export function getAuthMethodColor(color: AuthMethodColor) {
    return viraColorPalette[`vira-${authMethodColors[color].themeColor}-500`].value;
}

function renderColorDotLabel({
    text,
    color,
}: Readonly<{
    text: string;
    color: AuthMethod['color'];
}>) {
    return color
        ? html`
              <span
                  style=${css`
                      display: inline-flex;
                      align-items: center;
                      gap: 6px;
                  `}
              >
                  <span
                      style=${css`
                          flex-shrink: 0;
                          width: 8px;
                          height: 8px;
                          border-radius: 50%;
                          background-color: ${getAuthMethodColor(color)};
                      `}
                  ></span>
                  ${text}
              </span>
          `
        : undefined;
}

/** The Color dropdown, whose None option is `undefined`. */
export function renderColorDropdown({
    color,
    isDisabled,
    onChange,
}: Readonly<{
    color: AuthMethodColor | undefined;
    isDisabled: boolean;
    onChange: (color: AuthMethodColor | undefined) => void;
}>) {
    return html`
        <${ViraDropdown.assign({
            label: 'Color',
            options: [
                {
                    value: '',
                    label: 'None',
                },
                ...getEnumValues(AuthMethodColor).map((option) => {
                    return {
                        value: option,
                        label: authMethodColors[option].label,
                        labelTemplate: renderColorDotLabel({
                            text: authMethodColors[option].label,
                            color: option,
                        }),
                    };
                }),
            ],
            selected: [color || ''],
            isDisabled,
        })}
            ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                onChange(
                    getEnumValues(AuthMethodColor).find((option) => option === event.detail[0]),
                );
            })}
        ></${ViraDropdown}>
    `;
}

/** Asks the user to confirm first, and does nothing when they decline. */
export async function confirmAuthMethodDelete({
    id,
    name,
}: Readonly<SelectFrom<AuthMethod, {id: true; name: true}>>) {
    if (
        globalThis.confirm(
            `Delete '${name}'? Threads and defaults that use it fall back to the next default.`,
        )
    ) {
        await buildClient.call('deleteAuthMethod', {
            id,
        });
    }
}

/**
 * Adds an auth method, or renames one, recolors it, replaces its secret or signs it in again, or
 * deletes it. Saves through the server. A deleted method leaves the saved list without an event
 * from here.
 */
export const VirAiChatAuthMethodForm = defineAppElement<{
    /** The kinds a new method can be, the first one picked to start. */
    kinds: ReadonlyArray<AuthMethodKind>;
    /** The custom provider a new method is for, when `kinds` are a custom provider's. */
    customProviderId: string | undefined;
    /** Set to edit this method instead of adding one. */
    authMethod: Readonly<AuthMethod> | undefined;
    /** Every saved method, for picking a fallback. */
    authMethods: ReadonlyArray<AuthMethod>;
    /** Shows Cancel, which fires `cancel`. A running sign-in has its own Cancel either way. */
    isCancelable: boolean;
}>()({
    tagName: 'vir-ai-chat-auth-method-form',
    events: {
        saved: defineElementEvent<string>(),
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
            scopes: [] as ReadonlyArray<AuthScope>,
            isDisabled: false,
            allowsRestrictedData: false,
            isSaving: false,
            error: undefined as string | undefined,
            /** A sign-in, running or holding a secret to add. */
            signIn: undefined as
                | Readonly<{
                      sessionId: string;
                      signInUrl: string;
                      isSignedIn: boolean;
                  }>
                | undefined,
            /** What the user pasted for a sign-in that can't finish on its own. */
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
            scopes: inputs.authMethod?.scopes || getEnumValues(AuthScope),
            isDisabled: !!inputs.authMethod?.isDisabled,
            allowsRestrictedData: !!inputs.authMethod?.allowsRestrictedData,
            removers: [
                buildClient.listen('planSignInDone', ({sessionId, errorMessage}) => {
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
            void buildClient.call('cancelPlanSignIn', {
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

            & .delete {
                display: flex;
                flex-grow: 1;
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const kind = inputs.authMethod?.kind || state.kind || inputs.kinds[0];
        const kindDetails = kind ? authMethodKinds[kind] : undefined;
        const isValid =
            !!state.name.trim() &&
            !!state.scopes.length &&
            (state.signIn
                ? state.signIn.isSignedIn
                : !!inputs.authMethod || (!!kindDetails?.secretHint && !!state.secret.trim())) &&
            !!kind;
        const canSignIn = !!kindDetails?.signIn;
        const isBusy = state.isSaving || !!state.signIn;
        const isOneProvider =
            new Set(inputs.kinds.map((option) => authMethodKinds[option].provider)).size < 2;
        const fallbackOptions = kind
            ? inputs.authMethods.filter((fallback) => {
                  return canFallBackTo({
                      authMethod: {
                          id: inputs.authMethod?.id,
                          kind,
                          customProviderId:
                              inputs.authMethod?.customProviderId || inputs.customProviderId,
                          allowsRestrictedData: state.allowsRestrictedData,
                      },
                      fallback,
                  });
              })
            : [];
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
                    const secret = (kindDetails?.secretHint && state.secret.trim()) || undefined;
                    await buildClient.call('updateAuthMethod', {
                        id: inputs.authMethod.id,
                        name: state.name,
                        secret,
                        planSignInSessionId: state.signIn?.sessionId,
                        color: state.color,
                        fallbackAuthMethodId,
                        scopes: [
                            ...state.scopes,
                        ],
                        isDisabled: state.isDisabled,
                        allowsRestrictedData: state.allowsRestrictedData,
                    });
                    updateState({
                        signIn: undefined,
                    });
                    dispatch(
                        new events.saved({
                            detail: inputs.authMethod.id,
                        }),
                    );
                } else {
                    const {authMethod} = state.signIn
                        ? await buildClient.call('addPlanSignIn', {
                              sessionId: state.signIn.sessionId,
                              name: state.name,
                              color: state.color,
                              fallbackAuthMethodId,
                              scopes: [
                                  ...state.scopes,
                              ],
                              allowsRestrictedData: state.allowsRestrictedData,
                          })
                        : await buildClient.call('addAuthMethod', {
                              name: state.name,
                              kind,
                              customProviderId: inputs.customProviderId,
                              secret: state.secret,
                              color: state.color,
                              fallbackAuthMethodId,
                              scopes: [
                                  ...state.scopes,
                              ],
                              allowsRestrictedData: state.allowsRestrictedData,
                          });
                    /** The server dropped the sign-in once it saved the token. */
                    updateState({
                        signIn: undefined,
                    });
                    dispatch(
                        new events.saved({
                            detail: authMethod.id,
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

        async function deleteAuthMethod(authMethod: Readonly<AuthMethod>) {
            if (state.isSaving) {
                return;
            }
            updateState({
                isSaving: true,
                error: undefined,
            });
            try {
                await confirmAuthMethodDelete(authMethod);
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
            if (isBusy || !kind) {
                return;
            }
            updateState({
                isSaving: true,
                error: undefined,
            });
            try {
                updateState({
                    signIn: {
                        ...(await buildClient.call('startPlanSignIn', {
                            kind,
                        })),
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
                await buildClient.call('sendPlanSignInCode', {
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
                await buildClient.call('cancelPlanSignIn', {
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
                  <span class="hint">
                      ${inputs.authMethod
                          ? 'Signed in. Press Save to log in with it from now on.'
                          : 'Signed in. Name it and press Add to save it.'}
                  </span>
              `
            : state.signIn
              ? html`
                    <div class="sign-in">
                        <span class="hint">${kindDetails?.signIn?.hint}</span>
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
                                label: kindDetails?.signIn?.codeLabel || 'Code',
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
                                  text: state.isSaving
                                      ? 'Starting sign-in…'
                                      : kindDetails.signIn?.buttonText || 'Sign in',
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
                    ${kindDetails?.secretHint
                        ? html`
                              <${ViraInput.assign({
                                  label: inputs.authMethod ? 'New secret' : kindDetails.label,
                                  value: state.secret,
                                  placeholder: inputs.authMethod
                                      ? 'Blank keeps the current one'
                                      : '',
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
                              ${inputs.authMethod
                                  ? nothing
                                  : html`
                                        <span class="hint">${kindDetails.secretHint}</span>
                                    `}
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
                      <${ViraDropdown.assign({
                          label: 'Type',
                          options: inputs.kinds.map((option) => {
                              return {
                                  value: option,
                                  label: isOneProvider
                                      ? authMethodKinds[option].label
                                      : `${providerLabels[authMethodKinds[option].provider]}: ${authMethodKinds[option].label}`,
                              };
                          }),
                          selected: kind ? [kind] : [],
                          isDisabled: isBusy,
                      })}
                          ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                              const pickedKind = inputs.kinds.find(
                                  (option) => option === event.detail[0],
                              );
                              if (isBusy || !pickedKind) {
                                  return;
                              }
                              updateState({
                                  kind: pickedKind,
                              });
                          })}
                      ></${ViraDropdown}>
                  `}
            ${signInSection}
            ${renderColorDropdown({
                color: state.color,
                isDisabled: state.isSaving,
                onChange(color) {
                    if (state.isSaving) {
                        return;
                    }
                    updateState({
                        color,
                    });
                },
            })}
            <${ViraDropdown.assign({
                label: 'Used in',
                options: getEnumValues(AuthScope).map((scope) => {
                    return {
                        value: scope,
                        label: authScopeLabels[scope],
                    };
                }),
                selected: state.scopes,
                isMultiSelect: true,
                placeholder: 'Pick at least one tab',
                isDisabled: state.isSaving,
            })}
                ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                    if (state.isSaving) {
                        return;
                    }
                    updateState({
                        scopes: getEnumValues(AuthScope).filter((scope) => {
                            return event.detail.includes(scope);
                        }),
                    });
                })}
            ></${ViraDropdown}>
            ${fallbackOptions.length
                ? html`
                      <${ViraDropdown.assign({
                          label: 'When this method hits its limit, switch to',
                          options: [
                              {
                                  value: '',
                                  label: "Don't switch",
                              },
                              ...fallbackOptions.map((option) => {
                                  return {
                                      value: option.id,
                                      label: option.name,
                                      /** Kept when already picked, but nothing falls back to it. */
                                      disabled: !!option.isDisabled,
                                      labelTemplate: renderColorDotLabel({
                                          text: option.name,
                                          color: option.color,
                                      }),
                                  };
                              }),
                          ],
                          selected: [fallbackAuthMethodId || ''],
                          isDisabled: state.isSaving,
                      })}
                          ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                              if (state.isSaving) {
                                  return;
                              }
                              updateState({
                                  fallbackAuthMethodId: event.detail[0] || undefined,
                              });
                          })}
                      ></${ViraDropdown}>
                  `
                : nothing}
            <${ViraCheckbox.assign({
                label: 'Allow restricted data (such as PHI)',
                value: state.allowsRestrictedData,
                useHorizontalLabel: true,
                isDisabled: state.isSaving,
            })}
                ${listen(ViraCheckbox.events.valueChange, (event) => {
                    if (state.isSaving) {
                        return;
                    }
                    updateState({
                        allowsRestrictedData: event.detail,
                    });
                })}
            ></${ViraCheckbox}>
            ${inputs.authMethod
                ? html`
                      <${ViraCheckbox.assign({
                          label: 'Enabled',
                          value: !state.isDisabled,
                          useHorizontalLabel: true,
                          isDisabled: state.isSaving,
                      })}
                          ${listen(ViraCheckbox.events.valueChange, (event) => {
                              if (state.isSaving) {
                                  return;
                              }
                              updateState({
                                  isDisabled: !event.detail,
                              });
                          })}
                      ></${ViraCheckbox}>
                  `
                : nothing}
            ${state.error
                ? html`
                      <span class="error">${state.error}</span>
                  `
                : nothing}
            <div class="buttons">
                ${inputs.authMethod
                    ? html`
                          <div class="delete">
                              <${ViraButton.assign({
                                  text: 'Delete',
                                  color: ViraColorVariant.Danger,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  isDisabled: state.isSaving,
                              })}
                                  ${listen('click', async () => {
                                      if (inputs.authMethod) {
                                          await deleteAuthMethod(inputs.authMethod);
                                      }
                                  })}
                              ></${ViraButton}>
                          </div>
                      `
                    : nothing}
                ${inputs.isCancelable || state.signIn
                    ? html`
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
                      `
                    : nothing}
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
