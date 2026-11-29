import {defineAppElement, type HourCycle} from '@agent-storm/core/frontend';
import {
    extractErrorMessage,
    getObjectTypedKeys,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideKeyRoundIcon,
    LucidePencilIcon,
    PopoverAnchor,
    PopoverTrigger,
    tooltip,
    ViraButton,
    viraColorPalette,
    ViraColorVariant,
    ViraEmphasis,
    viraFormCssVars,
    ViraIcon,
    ViraMenuItem,
    ViraPopoverTrigger,
    viraShadows,
    ViraSize,
    viraThemeByKeys,
    type PopoverManager,
} from 'vira';
import {
    AuthMethodKind,
    authMethodKinds,
    providerLabels,
    providerLoginAuthMethodId,
    type AiProvider,
    type AuthMethod,
} from '../../build-api.js';
import {isPlanSpent, pickAuthMethodId, skipSpentPlans} from '../../util/auth-default-settings.js';
import {buildClient} from '../../util/build-client.js';
import {authMethodColors, VirAiChatAuthMethodForm} from './vir-ai-chat-auth-method-form.element.js';
import {VirAiChatPlanUsage} from './vir-ai-chat-plan-usage.element.js';

const keyIcon = createSizedIcon(LucideKeyRoundIcon, 14);

/**
 * Picks the saved auth method a thread's provider logs in with, or the provider's own login, and
 * can add a new method. Keeps its own copy of the saved methods current from the server.
 */
export const VirAiChatAuthPicker = defineAppElement<
    {
        provider: AiProvider;
        /**
         * Tried in order: the first that names a saved method of `provider`, or
         * `providerLoginAuthMethodId`, shows as picked. None picks the provider's own login.
         */
        candidateIds: ReadonlyArray<string | undefined>;
        isDisabled: boolean;
    } & PartialWithUndefined<{
        /**
         * Shows how much of the plan's limits are used beside the picker, when it logs in to a
         * plan.
         */
        showsPlanUsage: boolean;
        /** For the plan usage's reset times. */
        hourCycle: HourCycle;
        /**
         * Adds an option for following a default instead of picking a method, shown as picked when
         * no candidate matches. Picking it fires `authMethodUnset`.
         */
        unsetLabel: string;
    }>
>()({
    tagName: 'vir-ai-chat-auth-picker',
    events: {
        /** An auth method's id, or `providerLoginAuthMethodId`. */
        authMethodChange: defineElementEvent<string>(),
        authMethodUnset: defineElementEvent<void>(),
    },
    state() {
        return {
            /** Undefined until the list loads. */
            authMethods: undefined as ReadonlyArray<AuthMethod> | undefined,
            loadError: undefined as string | undefined,
            isOpen: false,
            /** A saved method's id to edit it, or true to add one. */
            editing: undefined as string | true | undefined,
            popoverManager: undefined as PopoverManager | undefined,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({updateState}) {
        async function load() {
            try {
                updateState({
                    authMethods: (await buildClient.call('listAuthMethods', {})).authMethods,
                    loadError: undefined,
                });
            } catch (error) {
                updateState({
                    loadError: extractErrorMessage(error),
                });
            }
        }
        void load();
        updateState({
            removers: [
                buildClient.listen('authMethodsChanged', ({authMethods}) => {
                    updateState({
                        authMethods,
                    });
                }),
                buildClient.listenToReconnect(() => {
                    void load();
                }),
            ],
        });
    },
    cleanup({state}) {
        void Promise.all(state.removers.map(async (remove) => await remove()));
    },
    styles() {
        const textColor = viraThemeByKeys.grey.foreground.body.foreground.value;
        const mutedColor = viraThemeByKeys.grey.foreground['non-body'].foreground.value;
        const faintColor = viraThemeByKeys.grey.foreground.placeholder.foreground.value;
        const borderColor = viraThemeByKeys.grey.foreground.decoration.foreground.value;
        const selectedBackground = viraThemeByKeys.grey['behind-fg']['small-body'].background.value;

        return css`
            :host {
                display: flex;
                align-items: center;
                min-width: 0;
                font-size: 14px;
                color: ${textColor};
            }

            .chip {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                height: 28px;
                padding: 0 8px;
                min-width: 0;
                border-radius: 8px;
                font-weight: 500;
                white-space: nowrap;
                color: ${mutedColor};
                cursor: pointer;

                &:hover,
                &.open {
                    background-color: ${selectedBackground};
                    color: ${textColor};
                }

                & .label {
                    min-width: 0;
                    max-width: 160px;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }

                & ${ViraIcon} {
                    flex-shrink: 0;
                }

                & .names {
                    display: flex;
                    flex-direction: column;
                    min-width: 0;
                }

                & .spent {
                    font-size: 12px;
                    text-decoration: line-through;
                }

                & .fallback {
                    font-size: 10px;
                }
            }

            .popover {
                display: flex;
                flex-direction: column;
                width: 288px;
                max-width: calc(100vw - 32px);
                max-height: 400px;
                overflow-y: auto;
                box-sizing: border-box;
                border-radius: 8px;
                border: 1px solid ${borderColor};
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                ${viraShadows.menuShadow}
            }

            .heading {
                padding: 8px 12px 4px;
                font-size: 12px;
                font-weight: 500;
                color: ${mutedColor};
            }

            ${ViraMenuItem} {
                font-size: 14px;

                & .dot {
                    display: inline-block;
                    width: 8px;
                    height: 8px;
                    margin-right: 6px;
                    border-radius: 50%;
                }

                & .kind {
                    margin-left: 6px;
                    color: ${faintColor};
                }

                &.add {
                    color: ${mutedColor};
                }
            }

            .divider {
                margin: 4px 0;
                border-top: 1px solid ${borderColor};
            }

            .muted {
                padding: 4px 12px;
                font-size: 13px;
                color: ${mutedColor};
            }

            .option {
                display: flex;
                align-items: center;
                gap: 2px;
                padding-right: 4px;

                &:hover,
                &:has(${ViraMenuItem}:focus) {
                    background-color: ${viraFormCssVars['vira-form-selection-hover-color'].value};
                }

                &:has(${ViraMenuItem}:active) {
                    background-color: ${viraFormCssVars['vira-form-selection-active-color'].value};
                }

                /** The row behind it carries the highlight, so it spans the edit button too. */
                & ${ViraMenuItem} {
                    flex-grow: 1;
                    min-width: 0;
                    background-color: transparent;
                }

                & ${ViraButton} {
                    opacity: 0.3;

                    &:hover,
                    &:focus-visible {
                        opacity: 1;
                    }
                }
            }

            ${VirAiChatAuthMethodForm} {
                padding: 10px 12px 12px;
            }
        `;
    },
    render({inputs, state, updateState, dispatch, events}) {
        const providerMethods = (state.authMethods || []).filter(
            ({kind}) => authMethodKinds[kind].provider === inputs.provider,
        );
        const pickedId =
            pickAuthMethodId({
                candidateIds: inputs.candidateIds,
                availableIds: [
                    providerLoginAuthMethodId,
                    ...providerMethods.map(({id}) => id),
                ],
            }) || (inputs.unsetLabel ? undefined : providerLoginAuthMethodId);
        const providerLoginName = `${providerLabels[inputs.provider]} login`;
        const pickedMethod = providerMethods.find(({id}) => id === pickedId);
        const pickedName = pickedMethod?.name || (pickedId ? providerLoginName : inputs.unsetLabel);
        /** What the picked plan token falls back to while its plan limit is reached. */
        const fallbackMethod =
            pickedMethod && isPlanSpent(pickedMethod)
                ? skipSpentPlans({
                      authMethod: pickedMethod,
                      authMethods: providerMethods,
                  })
                : undefined;
        const authText = fallbackMethod
            ? `Auth: ${fallbackMethod.name}, since ${pickedName} hit its plan limit`
            : `Auth: ${pickedName}`;
        /** Before the list loads, every thread would look like it uses the provider's login. */
        const isPlanUsageShown =
            !!inputs.showsPlanUsage &&
            !!state.authMethods &&
            (!pickedMethod || pickedMethod.kind === AuthMethodKind.ClaudeOauthToken);
        const providerKinds = getObjectTypedKeys(authMethodKinds).filter(
            (kind) => authMethodKinds[kind].provider === inputs.provider,
        );

        /** Undefined picks `unsetLabel`'s option. */
        function pick(authMethodId: string | undefined) {
            /** `hide` does nothing while the add form forces the popover open. */
            state.popoverManager?.close();
            if (authMethodId === pickedId) {
                return;
            }
            dispatch(
                authMethodId
                    ? new events.authMethodChange({
                          detail: authMethodId,
                      })
                    : new events.authMethodUnset({
                          detail: undefined,
                      }),
            );
        }

        const options = [
            ...(inputs.unsetLabel
                ? [
                      {
                          id: undefined,
                          name: inputs.unsetLabel,
                          kindLabel: '',
                          authMethod: undefined,
                      },
                  ]
                : []),
            {
                id: providerLoginAuthMethodId,
                name: providerLoginName,
                kindLabel: '',
                authMethod: undefined,
            },
            ...providerMethods.map((authMethod) => {
                return {
                    id: authMethod.id,
                    name: authMethod.name,
                    kindLabel: authMethodKinds[authMethod.kind].label,
                    authMethod,
                };
            }),
        ];
        const editedMethod = providerMethods.find(({id}) => id === state.editing);
        const isFormShown = state.editing === true || !!editedMethod;

        return html`
            <${ViraPopoverTrigger.assign({
                /**
                 * The popover closes when this page loses focus, such as when sign-in opens the
                 * browser or the user goes to copy a key, which would throw away the half-done
                 * form.
                 */
                trigger: isFormShown ? true : PopoverTrigger.Click,
                popoverAnchor: PopoverAnchor.Left,
                keepOpenAfterInteraction: true,
                useInsideFocus: true,
                isDisabled: inputs.isDisabled,
                popoverOffset: {
                    vertical: 4,
                },
            })}
                ${listen(ViraPopoverTrigger.events.init, (event) => {
                    updateState({
                        popoverManager: event.detail.popoverManager,
                    });
                })}
                ${listen(ViraPopoverTrigger.events.openChange, (event) => {
                    updateState({
                        isOpen: event.detail,
                        editing: undefined,
                    });
                })}
            >
                <span
                    class="chip ${state.isOpen ? 'open' : ''}"
                    style=${pickedMethod?.color
                        ? css`
                              color: ${viraColorPalette[
                                  `vira-${authMethodColors[pickedMethod.color].themeColor}-500`
                              ].value};
                          `
                        : nothing}
                    slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-trigger']}
                    aria-label=${authText}
                    ${tooltip(
                        inputs.isDisabled
                            ? 'Wait for the reply to finish before switching auth'
                            : authText,
                    )}
                >
                    <${ViraIcon.assign({
                        icon: keyIcon,
                    })}></${ViraIcon}>
                    ${fallbackMethod
                        ? html`
                              <span class="names">
                                  <span class="label spent" part="label">${pickedName}</span>
                                  <span
                                      class="label fallback"
                                      style=${fallbackMethod.color
                                          ? css`
                                                color: ${viraColorPalette[
                                                    `vira-${authMethodColors[fallbackMethod.color].themeColor}-500`
                                                ].value};
                                            `
                                          : nothing}
                                  >
                                      ${fallbackMethod.name}
                                  </span>
                              </span>
                          `
                        : html`
                              <span class="label" part="label">${pickedName}</span>
                          `}
                </span>
                ${state.isOpen
                    ? html`
                          <div
                              class="popover"
                              slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-popover']}
                              role=${isFormShown ? 'dialog' : 'menu'}
                              aria-label="Auth"
                          >
                              ${isFormShown
                                  ? html`
                                        <div class="heading">
                                            ${editedMethod
                                                ? `Edit ${editedMethod.name}`
                                                : `Add a ${providerLabels[inputs.provider]} auth method`}
                                        </div>
                                        <${VirAiChatAuthMethodForm.assign({
                                            kinds: providerKinds,
                                            authMethod: editedMethod,
                                            authMethods: state.authMethods || [],
                                        })}
                                            ${listen(
                                                VirAiChatAuthMethodForm.events.saved,
                                                (event) => {
                                                    updateState({
                                                        authMethods: [
                                                            ...(state.authMethods || []).filter(
                                                                ({id}) => id !== event.detail.id,
                                                            ),
                                                            event.detail,
                                                        ],
                                                        editing: undefined,
                                                    });
                                                    if (!editedMethod) {
                                                        pick(event.detail.id);
                                                    }
                                                },
                                            )}
                                            ${listen(VirAiChatAuthMethodForm.events.cancel, () => {
                                                updateState({
                                                    editing: undefined,
                                                });
                                            })}
                                        ></${VirAiChatAuthMethodForm}>
                                    `
                                  : html`
                                        <div class="heading">Auth</div>
                                        ${options.map((option) => {
                                            return html`
                                                <div class="option">
                                                    <${ViraMenuItem.assign({
                                                        selected: option.id === pickedId,
                                                        keepOpenAfterInteraction: true,
                                                    })}
                                                        ${listen('click', () => {
                                                            pick(option.id);
                                                        })}
                                                    >
                                                        ${option.authMethod?.color
                                                            ? html`
                                                                  <span
                                                                      class="dot"
                                                                      style=${css`
                                                                          background-color: ${viraColorPalette[
                                                                              `vira-${authMethodColors[option.authMethod.color].themeColor}-500`
                                                                          ].value};
                                                                      `}
                                                                  ></span>
                                                              `
                                                            : nothing}${option.name}${option.kindLabel
                                                            ? html`
                                                                  <span class="kind">
                                                                      ${option.kindLabel}
                                                                  </span>
                                                              `
                                                            : nothing}
                                                    </${ViraMenuItem}>
                                                    ${option.authMethod
                                                        ? html`
                                                              <${ViraButton.assign({
                                                                  icon: LucidePencilIcon,
                                                                  color: ViraColorVariant.Neutral,
                                                                  buttonEmphasis:
                                                                      ViraEmphasis.Subtle,
                                                                  buttonSize: ViraSize.Small,
                                                              })}
                                                                  aria-label=${`Edit ${option.name}`}
                                                                  ${tooltip(`Edit ${option.name}`)}
                                                                  ${listen('click', () => {
                                                                      updateState({
                                                                          editing: option.id,
                                                                      });
                                                                  })}
                                                              ></${ViraButton}>
                                                          `
                                                        : nothing}
                                                </div>
                                            `;
                                        })}
                                        ${state.loadError
                                            ? html`
                                                  <span class="muted">${state.loadError}</span>
                                              `
                                            : nothing}
                                        <div class="divider"></div>
                                        <${ViraMenuItem.assign({
                                            selected: false,
                                            keepOpenAfterInteraction: true,
                                        })}
                                            class="add"
                                            ${listen('click', () => {
                                                updateState({
                                                    editing: true,
                                                });
                                            })}
                                        >
                                            Add an auth method…
                                        </${ViraMenuItem}>
                                    `}
                          </div>
                      `
                    : nothing}
            </${ViraPopoverTrigger}>
            ${isPlanUsageShown && pickedId
                ? html`
                      <${VirAiChatPlanUsage.assign({
                          provider: inputs.provider,
                          authMethodId: fallbackMethod?.id || pickedId,
                          hourCycle: inputs.hourCycle,
                      })}></${VirAiChatPlanUsage}>
                  `
                : nothing}
        `;
    },
});
