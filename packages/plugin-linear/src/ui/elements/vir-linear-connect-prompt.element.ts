import {type AppContext, createSettingsTarget, defineAppElement} from '@agent-storm/core/frontend';
import {css, html, listen} from 'element-vir';
import {ViraButton, viraThemeByKeys} from 'vira';
import {linearSettingsSection} from './linear-settings-section.js';

/** Shown in place of Linear's content until Linear accepts a saved API key. */
export const VirLinearConnectPrompt = defineAppElement<{
    context: AppContext;
    /** Why Linear rejected the saved key or couldn't be reached. Empty when there is no key. */
    errorMessage: string;
}>()({
    tagName: 'vir-linear-connect-prompt',
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 12px;
            padding: 32px 16px;
            text-align: center;
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }

        .error {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            white-space: pre-wrap;
        }
    `,
    render({inputs}) {
        return html`
            <span>Connect Linear with an API key to see its views and tickets.</span>
            ${inputs.errorMessage
                ? html`
                      <span class="error">${inputs.errorMessage}</span>
                  `
                : ''}
            <${ViraButton.assign({
                text: 'Connect Linear',
            })}
                ${listen('click', () => {
                    inputs.context.openSettings(
                        createSettingsTarget({
                            section: linearSettingsSection,
                            details: undefined,
                        }),
                    );
                })}
            ></${ViraButton}>
        `;
    },
});
