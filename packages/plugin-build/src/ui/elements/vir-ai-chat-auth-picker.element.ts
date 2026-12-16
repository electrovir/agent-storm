import {defineAppElement, isAdminLoggedIn, type HourCycle} from '@agent-storm/core/frontend';
import {getObjectTypedKeys, getOrSetFromMap, type PartialWithUndefined} from '@augment-vir/common';
import {css, defineElementEvent, guard, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LucideKeyRoundIcon,
    LucidePencilIcon,
    LucideTriangleExclamationPointIcon,
    PopoverAnchor,
    PopoverTrigger,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    viraFormCssVars,
    ViraIcon,
    ViraMenuItem,
    ViraModal,
    ViraPopoverTrigger,
    viraShadows,
    ViraSize,
    viraThemeByKeys,
    type PopoverManager,
} from 'vira';
import {
    authMethodKinds,
    providerLabels,
    type AiProvider,
    type AuthMethod,
    type AuthScope,
} from '../../build-api.js';
import {
    filterUsableAuthMethods,
    findAuthCandidate,
    skipSpentPlans,
} from '../../util/auth-default-settings.js';
import {listenToAuthMethods} from '../../util/build-client.js';
import {indexFirstById} from '../../util/index-first-by-id.js';
import {
    getAuthMethodColor,
    VirAiChatAuthMethodForm,
} from './vir-ai-chat-auth-method-form.element.js';
import {VirAiChatPlanUsage} from './vir-ai-chat-plan-usage.element.js';

const keyIcon = createSizedIcon(LucideKeyRoundIcon, 14);

/** `savedMethod` replaces the method with its id, or is added when none has it. */
function mergeAuthMethod(
    authMethods: ReadonlyArray<AuthMethod> | undefined,
    savedMethod: AuthMethod,
) {
    return [
        ...(authMethods || []).filter(({id}) => id !== savedMethod.id),
        savedMethod,
    ];
}

type AuthMethodLists = Readonly<{
    shownMethods: ReadonlyArray<AuthMethod>;
    providerMethods: ReadonlyArray<AuthMethod>;
    enabledMethodsById: ReadonlyMap<string, AuthMethod>;
}>;

const emptyAuthMethodLists: AuthMethodLists = {
    shownMethods: [],
    providerMethods: [],
    enabledMethodsById: new Map(),
};
/**
 * The picker renders on every state change, so its lists and id lookups are built once per saved
 * methods snapshot instead of on each render.
 */
const authMethodListsBySnapshot = new WeakMap<
    ReadonlyArray<AuthMethod>,
    Map<string, AuthMethodLists>
>();

function readAuthMethodLists({
    authMethods,
    provider,
    customProviderId,
    scope,
}: Readonly<{
    authMethods: ReadonlyArray<AuthMethod> | undefined;
    provider: AiProvider;
    customProviderId: string | undefined;
    scope: AuthScope | undefined;
}>) {
    if (!authMethods?.length) {
        return emptyAuthMethodLists;
    }

    const listsByFilter = getOrSetFromMap(authMethodListsBySnapshot, authMethods, () => new Map());
    const providerAndScope = `${provider}/${scope || ''}`;
    const key =
        customProviderId == undefined
            ? providerAndScope
            : `${providerAndScope}/${customProviderId}`;
    const cached = listsByFilter.get(key);
    if (cached) {
        return cached;
    }

    /** Disabled ones show too, greyed out, so their edit form can enable them again. */
    const shownMethods = filterUsableAuthMethods({
        authMethods,
        provider,
        customProviderId,
        scope,
        includesDisabled: true,
    });
    const providerMethods = shownMethods.filter((authMethod) => !authMethod.isDisabled);
    const methodLists = {
        shownMethods,
        providerMethods,
        enabledMethodsById: indexFirstById(providerMethods),
    };
    listsByFilter.set(key, methodLists);
    return methodLists;
}

/** Same as `authMethodListsBySnapshot`: one id lookup per list of shown methods. */
const shownMethodsByList = new WeakMap<
    ReadonlyArray<AuthMethod>,
    ReadonlyMap<string, AuthMethod>
>();

function findShownAuthMethod(shownMethods: ReadonlyArray<AuthMethod>, methodId: string) {
    return getOrSetFromMap(shownMethodsByList, shownMethods, () => {
        return indexFirstById(shownMethods);
    }).get(methodId);
}

/**
 * Picks the saved auth method a thread's provider logs in with, and can add a new method. Keeps its
 * own copy of the saved methods current from the server.
 */
export const VirAiChatAuthPicker = defineAppElement<
    {
        provider: AiProvider;
        /** The thread's, which only a `usesCustomProvider` provider has. */
        customProviderId: string | undefined;
        /**
         * Tried in order: the first that names a saved method of `provider` shows as picked. None
         * picks the provider's first saved method. With `unsetLabel`, only the first is the menu's
         * pick and the rest are the defaults its option follows.
         */
        candidateIds: ReadonlyArray<string | undefined>;
        /** Offers only the methods this tab's threads may use. Unset offers every method. */
        authScope: AuthScope | undefined;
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
            /** The saved method whose refused login the modal is signing in again. */
            reauthId: undefined as string | undefined,
            popoverManager: undefined as PopoverManager | undefined,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({updateState}) {
        updateState({
            removers: [
                listenToAuthMethods({
                    onList({authMethods}) {
                        updateState({
                            authMethods,
                            loadError: undefined,
                        });
                    },
                    onError(loadError) {
                        updateState({
                            loadError,
                        });
                    },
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
                overflow-x: hidden;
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
                /* TODO: remove this font pin once agent-storm uses a vira version whose ViraMenu sets its own font. */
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

                & .default-note {
                    display: flex;
                    align-items: center;
                    font-size: 12px;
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
                    /** Vira's menu items don't shrink, which pushes the edit button out of view. */
                    flex-shrink: 1;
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

                & ${ViraButton}.login-refused {
                    opacity: 1;
                }
            }

            .reauth {
                display: flex;
                flex-direction: column;
                gap: 12px;
                width: min(400px, calc(100dvw - 48px));
                font-size: 14px;
            }

            ${VirAiChatAuthMethodForm} {
                padding: 10px 12px 12px;
            }
        `;
    },
    render({inputs, state, updateState, dispatch, events}) {
        const isAdmin = isAdminLoggedIn();
        const {shownMethods, providerMethods, enabledMethodsById} = readAuthMethodLists({
            authMethods: state.authMethods,
            provider: inputs.provider,
            customProviderId: inputs.customProviderId,
            scope: inputs.authScope,
        });
        /** A lone candidate with `unsetLabel` follows defaults this can't see. */
        const firstMethod =
            !inputs.unsetLabel || inputs.candidateIds.length > 1 ? providerMethods[0] : undefined;
        const pickedMethod =
            findAuthCandidate({
                candidateIds: inputs.candidateIds,
                findById(id) {
                    return enabledMethodsById.get(id);
                },
            }) || firstMethod;
        const loggedInId = pickedMethod?.id;
        /** The menu's checked option. Undefined checks `unsetLabel`'s option. */
        const explicitId = inputs.candidateIds[0];
        const pickedId = inputs.unsetLabel
            ? explicitId && enabledMethodsById.has(explicitId)
                ? explicitId
                : undefined
            : loggedInId;
        const pickedName = pickedMethod?.name || inputs.unsetLabel || 'none';
        const loginMethod =
            pickedMethod &&
            skipSpentPlans({
                authMethod: pickedMethod,
                authMethods: enabledMethodsById,
            });
        /** What the picked plan login falls back to while its plan limit is reached. */
        const fallbackMethod = loginMethod === pickedMethod ? undefined : loginMethod;
        const authText = fallbackMethod
            ? `Auth: ${fallbackMethod.name}, since ${pickedName} hit its plan limit`
            : `Auth: ${pickedName}`;
        const authTooltipText = inputs.isDisabled
            ? 'Wait for the reply to finish before switching auth'
            : authText;
        const isPlanUsageShown =
            !!inputs.showsPlanUsage &&
            !!pickedMethod &&
            authMethodKinds[pickedMethod.kind].hasPlanUsage;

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

        const editing = state.editing;
        const editedMethod =
            editing == undefined || editing === true
                ? undefined
                : findShownAuthMethod(shownMethods, editing);
        const isFormShown = editing === true || !!editedMethod;
        /** What `unsetLabel`'s option follows. */
        const defaultMethod =
            state.isOpen && !isFormShown && inputs.unsetLabel
                ? findAuthCandidate({
                      candidateIds: inputs.candidateIds,
                      findById(id) {
                          return enabledMethodsById.get(id);
                      },
                      startIndex: 1,
                  }) || firstMethod
                : undefined;
        const reauthId = state.reauthId;
        const reauthMethod =
            reauthId == undefined ? undefined : findShownAuthMethod(shownMethods, reauthId);
        const providerKinds =
            (state.isOpen && isFormShown) || reauthMethod
                ? getObjectTypedKeys(authMethodKinds).filter(
                      (kind) => authMethodKinds[kind].provider === inputs.provider,
                  )
                : [];

        function renderLoginRefusedButton(authMethod: Readonly<AuthMethod>) {
            const text = isAdmin
                ? `${authMethod.name}'s login was refused. Click to sign in again.`
                : `${authMethod.name}'s login was refused. An admin can sign it in again.`;
            return html`
                <${ViraButton.assign({
                    icon: LucideTriangleExclamationPointIcon,
                    color: ViraColorVariant.Warning,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    buttonSize: ViraSize.Small,
                })}
                    class="login-refused"
                    aria-label=${text}
                    ${guard([text], () => tooltip(text))}
                    ${listen('click', () => {
                        if (!isAdmin) {
                            return;
                        }
                        state.popoverManager?.close();
                        updateState({
                            reauthId: authMethod.id,
                        });
                    })}
                ></${ViraButton}>
            `;
        }

        function renderAuthOption(authMethod: Readonly<AuthMethod> | undefined) {
            const name = authMethod ? authMethod.name : inputs.unsetLabel;
            const kindLabel = authMethod ? authMethodKinds[authMethod.kind].label : '';
            return html`
                <div class="option">
                    <${ViraMenuItem.assign({
                        selected: authMethod?.id === pickedId,
                        disabled: !!authMethod?.isDisabled,
                        keepOpenAfterInteraction: true,
                    })}
                        ${authMethod?.isDisabled
                            ? tooltip('Disabled. Edit it to enable it again.')
                            : nothing}
                        ${listen('click', () => {
                            if (authMethod?.isDisabled) {
                                return;
                            }
                            pick(authMethod?.id);
                        })}
                    >
                        ${authMethod?.color
                            ? html`
                                  <span
                                      class="dot"
                                      style=${css`
                                          background-color: ${getAuthMethodColor(authMethod.color)};
                                      `}
                                  ></span>
                              `
                            : nothing}${name}${kindLabel
                            ? html`
                                  <span class="kind">${kindLabel}</span>
                              `
                            : nothing}${!authMethod?.id && defaultMethod
                            ? html`
                                  <span class="default-note">
                                      ${defaultMethod.color
                                          ? html`
                                                <span
                                                    class="dot"
                                                    style=${css`
                                                        background-color: ${getAuthMethodColor(
                                                            defaultMethod.color,
                                                        )};
                                                    `}
                                                ></span>
                                            `
                                          : nothing}${defaultMethod.name}
                                  </span>
                              `
                            : nothing}
                    </${ViraMenuItem}>
                    ${authMethod?.isLoginRefused ? renderLoginRefusedButton(authMethod) : nothing}
                    ${authMethod && isAdmin
                        ? html`
                              <${ViraButton.assign({
                                  icon: LucidePencilIcon,
                                  color: ViraColorVariant.Neutral,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                              })}
                                  aria-label=${`Edit ${name}`}
                                  ${guard([name], () => tooltip(`Edit ${name}`))}
                                  ${listen('click', () => {
                                      updateState({
                                          editing: authMethod.id,
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                </div>
            `;
        }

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
                    /** The form's dropdowns open their own popovers, which fire this too. */
                    if (event.target !== event.currentTarget) {
                        return;
                    }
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
                              color: ${getAuthMethodColor(pickedMethod.color)};
                          `
                        : nothing}
                    slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-trigger']}
                    aria-label=${authText}
                    ${guard([authTooltipText], () => tooltip(authTooltipText))}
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
                                                color: ${getAuthMethodColor(fallbackMethod.color)};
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
                                            customProviderId: inputs.customProviderId,
                                            authMethod: editedMethod,
                                            authMethods: state.authMethods || [],
                                            isCancelable: true,
                                        })}
                                            ${listen(
                                                VirAiChatAuthMethodForm.events.saved,
                                                (event) => {
                                                    updateState({
                                                        authMethods: mergeAuthMethod(
                                                            state.authMethods,
                                                            event.detail,
                                                        ),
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
                                        ${inputs.unsetLabel ? renderAuthOption(undefined) : nothing}
                                        ${shownMethods.map(renderAuthOption)}
                                        ${state.loadError
                                            ? html`
                                                  <span class="muted">${state.loadError}</span>
                                              `
                                            : nothing}
                                        ${isAdmin
                                            ? html`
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
                                              `
                                            : nothing}
                                    `}
                          </div>
                      `
                    : nothing}
            </${ViraPopoverTrigger}>
            ${loginMethod?.isLoginRefused ? renderLoginRefusedButton(loginMethod) : nothing}
            ${isPlanUsageShown && loggedInId
                ? html`
                      <${VirAiChatPlanUsage.assign({
                          provider: inputs.provider,
                          authMethodId: fallbackMethod?.id || loggedInId,
                          hourCycle: inputs.hourCycle,
                      })}></${VirAiChatPlanUsage}>
                  `
                : nothing}
            <${ViraModal.assign({
                open: !!reauthMethod,
                modalTitle: reauthMethod ? `Sign in to ${reauthMethod.name} again` : '',
            })}
                ${listen(ViraModal.events.modalClose, () => {
                    updateState({
                        reauthId: undefined,
                    });
                })}
            >
                ${reauthMethod
                    ? html`
                          <div class="reauth">
                              <span>
                                  ${authMethodKinds[reauthMethod.kind].signIn
                                      ? 'Its last login was refused. Sign in again, then press Save.'
                                      : 'Its last login was refused. Paste a new secret, then press Save.'}
                              </span>
                              <${VirAiChatAuthMethodForm.assign({
                                  kinds: providerKinds,
                                  customProviderId: inputs.customProviderId,
                                  authMethod: reauthMethod,
                                  authMethods: state.authMethods || [],
                                  isCancelable: true,
                              })}
                                  ${listen(VirAiChatAuthMethodForm.events.saved, (event) => {
                                      updateState({
                                          authMethods: mergeAuthMethod(
                                              state.authMethods,
                                              event.detail,
                                          ),
                                          reauthId: undefined,
                                      });
                                  })}
                                  ${listen(VirAiChatAuthMethodForm.events.cancel, () => {
                                      updateState({
                                          reauthId: undefined,
                                      });
                                  })}
                              ></${VirAiChatAuthMethodForm}>
                          </div>
                      `
                    : nothing}
            </${ViraModal}>
        `;
    },
});
