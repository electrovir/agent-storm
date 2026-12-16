import {defineAppElement} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, type PartialWithUndefined} from '@augment-vir/common';
import {css, defineElementEvent, html, listen, nothing} from 'element-vir';
import {ViraButton, ViraColorVariant, ViraEmphasis, ViraSize, ViraTextArea} from 'vira';
import {linearMessageStyles} from '../linear-ui-shared.js';

/**
 * A Markdown text box with a save button, for an issue's description or a comment. `Cmd`/`Ctrl` +
 * `Enter` saves. The box empties once `save` resolves, and keeps the text when it throws.
 */
export const VirLinearMarkdownEditor = defineAppElement<
    {
        placeholder: string;
        saveLabel: string;
        save: (text: string) => Promise<void>;
    } & PartialWithUndefined<{
        initialText: string;
        /** Shows a cancel button, and lets `Escape` cancel. */
        isCancelable: boolean;
        /** Lets the user save an empty box, as when clearing a description. */
        allowsEmpty: boolean;
    }>
>()({
    tagName: 'vir-linear-markdown-editor',
    events: {
        cancel: defineElementEvent<void>(),
    },
    state() {
        return {
            /** Undefined until the user types. */
            text: undefined as string | undefined,
            isSaving: false,
            errorMessage: '',
        };
    },
    styles: css`
        ${linearMessageStyles}

        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .actions {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
        }
    `,
    render({inputs, state, updateState, dispatch, events}) {
        const text = check.isDefined(state.text) ? state.text : inputs.initialText || '';
        const canSave = !state.isSaving && (!!inputs.allowsEmpty || !!text.trim());

        async function save() {
            if (!canSave) {
                return;
            }
            updateState({
                isSaving: true,
                errorMessage: '',
            });
            try {
                await inputs.save(text);
                updateState({
                    text: undefined,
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

        function cancel() {
            dispatch(
                new events.cancel({
                    detail: undefined,
                }),
            );
        }

        return html`
            <${ViraTextArea.assign({
                value: text,
                placeholder: inputs.placeholder,
                rows: 3,
                fitText: true,
                disabled: state.isSaving,
            })}
                ${listen(ViraTextArea.events.valueChange, (event) => {
                    updateState({
                        text: event.detail,
                    });
                })}
                ${listen('keydown', async (event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        await save();
                    } else if (event.key === 'Escape' && inputs.isCancelable) {
                        cancel();
                    }
                })}
            ></${ViraTextArea}>
            ${state.errorMessage
                ? html`
                      <span class="error">${state.errorMessage}</span>
                  `
                : nothing}
            <div class="actions">
                ${inputs.isCancelable
                    ? html`
                          <${ViraButton.assign({
                              text: 'Cancel',
                              buttonSize: ViraSize.Small,
                              buttonEmphasis: ViraEmphasis.Subtle,
                              color: ViraColorVariant.Neutral,
                          })}
                              ${listen('click', cancel)}
                          ></${ViraButton}>
                      `
                    : nothing}
                <${ViraButton.assign({
                    text: state.isSaving ? 'Saving…' : inputs.saveLabel,
                    buttonSize: ViraSize.Small,
                    isDisabled: !canSave,
                })}
                    ${listen('click', save)}
                ></${ViraButton}>
            </div>
        `;
    },
});
