import {defineAppElement} from '@agent-storm/core/frontend';
import {type AuthMethodColor} from '@agent-storm/plugin-usage/src/usage-api.js';
import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    viraFormCssVars,
    ViraIcon,
    ViraInput,
    ViraInputType,
    ViraSize,
    ViraTextArea,
    viraThemeByKeys,
} from 'vira';
import {AiProvider, AuthMethodKind, type CustomProvider} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {renderColorDropdown} from './vir-ai-chat-auth-method-form.element.js';
import {railProviderIcons} from './vir-ai-chat-model-picker-icons.js';

const emptyTyped = {
    name: '',
    baseUrl: '',
    /** One model id per line. */
    modelIds: '',
    extraBodyJson: '',
    apiKey: '',
    logoDataUrl: '',
    color: undefined as AuthMethodColor | undefined,
};

/** The width and height, in pixels, a logo is saved at. */
const logoSize = 64;

/** Scales an image file to fit, centered, in a square small enough to save with the provider. */
async function toLogoDataUrl(file: Readonly<Blob>) {
    const objectUrl = URL.createObjectURL(file);
    try {
        const image = new Image();
        image.src = objectUrl;
        await image.decode();
        /** An SVG without its own size reports zero. */
        const width = image.naturalWidth || logoSize;
        const height = image.naturalHeight || logoSize;
        const scale = Math.min(logoSize / width, logoSize / height);
        const canvas = document.createElement('canvas');
        canvas.width = logoSize;
        canvas.height = logoSize;
        assertWrap
            .isDefined(canvas.getContext('2d'))
            .drawImage(
                image,
                (logoSize - width * scale) / 2,
                (logoSize - height * scale) / 2,
                width * scale,
                height * scale,
            );
        return canvas.toDataURL('image/png');
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

/**
 * What was typed into the form while adding a provider. Kept in memory until the provider is added,
 * so closing the form or the picker doesn't lose it.
 */
const unsavedAddition = {
    typed: emptyTyped,
};

/**
 * Adds a custom provider with its first API key, or edits or deletes one. Its other API keys are
 * auth methods, added and edited in the auth picker.
 */
export const VirAiChatCustomProviderForm = defineAppElement<{
    /** Set to edit this provider instead of adding one. */
    customProvider: Readonly<CustomProvider> | undefined;
}>()({
    tagName: 'vir-ai-chat-custom-provider-form',
    events: {
        saved: defineElementEvent<CustomProvider>(),
        deleted: defineElementEvent<void>(),
        cancel: defineElementEvent<void>(),
    },
    state() {
        return {
            typed: emptyTyped,
            isSaving: false,
            /** Delete was pressed once and waits for a second press. */
            isDeleteConfirming: false,
            error: undefined as string | undefined,
        };
    },
    init({inputs, updateState}) {
        updateState({
            typed: inputs.customProvider
                ? {
                      ...emptyTyped,
                      name: inputs.customProvider.name,
                      baseUrl: inputs.customProvider.baseUrl,
                      modelIds: inputs.customProvider.modelIds.join('\n'),
                      extraBodyJson: inputs.customProvider.extraBodyJson,
                      logoDataUrl: inputs.customProvider.logoDataUrl || '',
                      color: inputs.customProvider.color || undefined,
                  }
                : unsavedAddition.typed,
        });
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 10px;
            font-size: 14px;
        }

        ${ViraInput}, ${ViraTextArea} {
            width: 100%;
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

        .buttons {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }

        .logo-field {
            display: flex;
            flex-direction: column;
            gap: 2px;

            & .label {
                font-weight: ${viraFormCssVars['vira-form-label-font-weight'].value};
            }

            & .logo-row {
                display: flex;
                align-items: center;
                gap: 8px;
            }

            & img {
                width: 20px;
                height: 20px;
            }

            & input {
                display: none;
            }
        }
    `,
    render({inputs, state, updateState, dispatch, events, host}) {
        const fields = {
            name: state.typed.name,
            baseUrl: state.typed.baseUrl,
            modelIds: state.typed.modelIds.split('\n'),
            extraBodyJson: state.typed.extraBodyJson,
            logoDataUrl: state.typed.logoDataUrl,
            color: state.typed.color,
        };
        const isValid =
            !!state.typed.name.trim() &&
            !!state.typed.baseUrl.trim() &&
            !!state.typed.modelIds.trim() &&
            (!!inputs.customProvider || !!state.typed.apiKey.trim());

        function updateTyped(change: Readonly<Partial<typeof emptyTyped>>) {
            const typed = {
                ...state.typed,
                ...change,
            };
            updateState({
                typed,
            });
            if (!inputs.customProvider) {
                unsavedAddition.typed = typed;
            }
        }

        async function runSaving(action: () => Promise<void>) {
            if (state.isSaving) {
                return;
            }
            updateState({
                isSaving: true,
                error: undefined,
            });
            try {
                await action();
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

        async function save() {
            if (!isValid) {
                return;
            }
            await runSaving(async () => {
                if (inputs.customProvider) {
                    const customProvider = {
                        ...fields,
                        id: inputs.customProvider.id,
                    };
                    await buildClient.call('updateCustomProvider', customProvider);
                    dispatch(
                        new events.saved({
                            detail: customProvider,
                        }),
                    );
                    return;
                }
                const {customProvider} = await buildClient.call('addCustomProvider', fields);
                try {
                    await buildClient.call('addAuthMethod', {
                        name: customProvider.name,
                        kind: AuthMethodKind.CustomApiKey,
                        secret: state.typed.apiKey,
                        customProviderId: customProvider.id,
                    });
                } catch (error) {
                    /** A provider without a key can't run, and adding it again would duplicate it. */
                    await buildClient.call('deleteCustomProvider', {
                        id: customProvider.id,
                    });
                    throw error;
                }
                unsavedAddition.typed = emptyTyped;
                dispatch(
                    new events.saved({
                        detail: customProvider,
                    }),
                );
            });
        }

        async function saveOnEnter(event: KeyboardEvent) {
            if (event.key === 'Enter') {
                event.preventDefault();
                await save();
            }
        }

        return html`
            <${ViraInput.assign({
                label: 'Name',
                value: state.typed.name,
                placeholder: 'Together AI',
                disableBrowserHelps: true,
                disabled: state.isSaving,
            })}
                ${listen('keydown', saveOnEnter)}
                ${listen(ViraInput.events.valueChange, (event) => {
                    updateTyped({
                        name: event.detail,
                    });
                })}
            ></${ViraInput}>
            <div class="logo-field">
                <span class="label">Logo</span>
                <div class="logo-row">
                    ${state.typed.logoDataUrl
                        ? html`
                              <img src=${state.typed.logoDataUrl} alt="" />
                          `
                        : html`
                              <${ViraIcon.assign({
                                  icon: railProviderIcons[AiProvider.Custom],
                              })}></${ViraIcon}>
                          `}
                    <${ViraButton.assign({
                        text: 'Choose image',
                        color: ViraColorVariant.Neutral,
                        buttonSize: ViraSize.Small,
                        isDisabled: state.isSaving,
                    })}
                        ${listen('click', () => {
                            if (state.isSaving) {
                                return;
                            }
                            host.shadowRoot.querySelector('input')?.click();
                        })}
                    ></${ViraButton}>
                    ${state.typed.logoDataUrl
                        ? html`
                              <${ViraButton.assign({
                                  text: 'Remove',
                                  color: ViraColorVariant.Neutral,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                                  isDisabled: state.isSaving,
                              })}
                                  ${listen('click', () => {
                                      if (state.isSaving) {
                                          return;
                                      }
                                      updateTyped({
                                          logoDataUrl: '',
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : nothing}
                </div>
                <input
                    type="file"
                    accept="image/*"
                    ${listen('change', async (event) => {
                        const input = extractEventTarget(event, HTMLInputElement);
                        const file = input.files?.[0];
                        /** Lets choosing the same file again fire another change. */
                        input.value = '';
                        if (!file) {
                            return;
                        }
                        try {
                            updateTyped({
                                logoDataUrl: await toLogoDataUrl(file),
                            });
                        } catch (error) {
                            updateState({
                                error: `That image couldn't be read: ${extractErrorMessage(error)}`,
                            });
                        }
                    })}
                />
            </div>
            ${renderColorDropdown({
                color: state.typed.color,
                isDisabled: state.isSaving,
                onChange(color) {
                    if (state.isSaving) {
                        return;
                    }
                    updateTyped({
                        color,
                    });
                },
            })}
            <span class="hint">Its color in the Usage charts.</span>
            <${ViraInput.assign({
                label: 'Base URL',
                value: state.typed.baseUrl,
                placeholder: 'https://api.together.ai/v1',
                disableBrowserHelps: true,
                disabled: state.isSaving,
            })}
                ${listen('keydown', saveOnEnter)}
                ${listen(ViraInput.events.valueChange, (event) => {
                    updateTyped({
                        baseUrl: event.detail,
                    });
                })}
            ></${ViraInput}>
            <span class="hint">
                Where its OpenAI-compatible API starts. Codex calls its Responses API there.
            </span>
            <${ViraTextArea.assign({
                label: 'Models',
                value: state.typed.modelIds,
                placeholder: 'One model id per line, the default first',
                rows: 3,
                disableBrowserHelps: true,
                disabled: state.isSaving,
            })}
                ${listen(ViraTextArea.events.valueChange, (event) => {
                    updateTyped({
                        modelIds: event.detail,
                    });
                })}
            ></${ViraTextArea}>
            <${ViraTextArea.assign({
                label: 'Extra request fields',
                value: state.typed.extraBodyJson,
                rows: 2,
                disableBrowserHelps: true,
                disabled: state.isSaving,
            })}
                ${listen(ViraTextArea.events.valueChange, (event) => {
                    updateTyped({
                        extraBodyJson: event.detail,
                    });
                })}
            ></${ViraTextArea}>
            <span class="hint">
                A JSON object whose fields are added to every request, or blank for none. A request
                they can't be added to fails instead of going out without them.
            </span>
            ${inputs.customProvider
                ? nothing
                : html`
                      <${ViraInput.assign({
                          label: 'API key',
                          value: state.typed.apiKey,
                          type: ViraInputType.Password,
                          disableBrowserHelps: true,
                          disabled: state.isSaving,
                      })}
                          ${listen('keydown', saveOnEnter)}
                          ${listen(ViraInput.events.valueChange, (event) => {
                              updateTyped({
                                  apiKey: event.detail,
                              });
                          })}
                      ></${ViraInput}>
                      <span class="hint">
                          Saved as its first auth method. Add more in the auth picker.
                      </span>
                  `}
            ${state.error
                ? html`
                      <span class="error">${state.error}</span>
                  `
                : nothing}
            <div class="buttons">
                ${inputs.customProvider
                    ? html`
                          <${ViraButton.assign({
                              text: state.isDeleteConfirming ? 'Delete it and its keys' : 'Delete',
                              color: ViraColorVariant.Danger,
                              buttonEmphasis: ViraEmphasis.Subtle,
                              isDisabled: state.isSaving,
                          })}
                              ${listen('click', async () => {
                                  const customProvider = inputs.customProvider;
                                  if (!customProvider || state.isSaving) {
                                      return;
                                  } else if (!state.isDeleteConfirming) {
                                      updateState({
                                          isDeleteConfirming: true,
                                      });
                                      return;
                                  }
                                  await runSaving(async () => {
                                      await buildClient.call('deleteCustomProvider', {
                                          id: customProvider.id,
                                      });
                                      dispatch(
                                          new events.deleted({
                                              detail: undefined,
                                          }),
                                      );
                                  });
                              })}
                          ></${ViraButton}>
                      `
                    : nothing}
                <${ViraButton.assign({
                    text: 'Cancel',
                    color: ViraColorVariant.Neutral,
                    buttonEmphasis: ViraEmphasis.Subtle,
                })}
                    ${listen('click', () => {
                        dispatch(
                            new events.cancel({
                                detail: undefined,
                            }),
                        );
                    })}
                ></${ViraButton}>
                <${ViraButton.assign({
                    text: inputs.customProvider ? 'Save' : 'Add',
                    isDisabled: !isValid || state.isSaving,
                })}
                    ${listen('click', save)}
                ></${ViraButton}>
            </div>
        `;
    },
});
