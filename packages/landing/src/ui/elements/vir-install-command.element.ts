import {assertWrap} from '@augment-vir/assert';
import {convertDuration} from 'date-vir';
import {css, html, listen, onDomCreated} from 'element-vir';
import {defineLandingElement} from '../define-landing-element.js';
import {siteColors, siteFonts} from '../styles/site-theme.js';

enum CopyState {
    Idle = 'idle',
    Copied = 'copied',
    Selected = 'selected',
}

const copyStateText: Record<CopyState, {buttonLabel: string; statusMessage: string}> = {
    [CopyState.Idle]: {
        buttonLabel: 'Copy',
        statusMessage: '',
    },
    [CopyState.Copied]: {
        buttonLabel: 'Copied',
        statusMessage: 'Install command copied.',
    },
    [CopyState.Selected]: {
        buttonLabel: 'Copy',
        statusMessage: 'Command selected. Use your keyboard to copy.',
    },
};

const installCommand = 'npx agent-storm@latest';

export const VirInstallCommand = defineLandingElement()({
    tagName: 'vir-install-command',
    state() {
        return {
            copyState: CopyState.Idle,
            codeElement: undefined as HTMLElement | undefined,
            resetTimeoutId: undefined as ReturnType<typeof setTimeout> | undefined,
        };
    },
    styles: css`
        :host {
            display: block;
        }

        .command {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 14px;
            background: ${siteColors.terminal};
            color: #f3fbfd;
            border-radius: 6px;
            padding: 16px 17px 16px 24px;
        }

        code {
            font-family: ${siteFonts.mono};
            font-size: clamp(0.95rem, 1.4vw, 1.22rem);
        }

        button {
            font: inherit;
            cursor: pointer;
            padding: 6px 12px;
            border: 1px solid #71909d;
            background: none;
            color: ${siteColors.sky};
            border-radius: 4px;

            &:focus-visible {
                outline: 3px solid ${siteColors.focus};
                outline-offset: 4px;
            }
        }

        .status {
            position: absolute;
            clip-path: inset(50%);
            width: 1px;
            height: 1px;
            overflow: hidden;
        }

        @media (max-width: 650px) {
            .command {
                padding: 13px;
            }
        }
    `,
    cleanup({state}) {
        clearTimeout(state.resetTimeoutId);
    },
    render({state, updateState}) {
        async function copyCommand() {
            clearTimeout(state.resetTimeoutId);
            try {
                await navigator.clipboard.writeText(installCommand);
                updateState({
                    copyState: CopyState.Copied,
                    resetTimeoutId: setTimeout(
                        () => {
                            updateState({
                                copyState: CopyState.Idle,
                            });
                        },
                        convertDuration(
                            {
                                seconds: 1.8,
                            },
                            {
                                milliseconds: true,
                            },
                        ).milliseconds,
                    ),
                });
            } catch {
                /** Clipboard writes fail outside secure contexts and when the user denies access. */
                globalThis
                    .getSelection()
                    ?.selectAllChildren(assertWrap.isDefined(state.codeElement));
                updateState({
                    copyState: CopyState.Selected,
                    resetTimeoutId: undefined,
                });
            }
        }

        return html`
            <div class="command">
                <code
                    ${onDomCreated((element) => {
                        updateState({
                            codeElement: assertWrap.instanceOf(element, HTMLElement),
                        });
                    })}
                >
                    ${installCommand}
                </code>
                <button
                    type="button"
                    ${listen('click', async () => {
                        await copyCommand();
                    })}
                >
                    ${copyStateText[state.copyState].buttonLabel}
                </button>
            </div>
            <span class="status" role="status">
                ${copyStateText[state.copyState].statusMessage}
            </span>
        `;
    },
});
