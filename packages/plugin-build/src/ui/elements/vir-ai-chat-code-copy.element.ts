import {defineAppElement, isDebugLogEnabled, logDebug} from '@agent-storm/core/frontend';
import {wait} from '@augment-vir/common';
import {css, html, listen} from 'element-vir';
import {
    createSizedIcon,
    LucideCopyCheckIcon,
    LucideCopyIcon,
    tooltip,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraSize,
} from 'vira';

const copyIcon = createSizedIcon(LucideCopyIcon, 14);
const copiedIcon = createSizedIcon(LucideCopyCheckIcon, 14);

/**
 * Copies the full text of the `chat-markdown-codeblock` it sits in. Placed by tag name inside the
 * HTML string that `renderChatMarkdown` produces, so it takes no inputs.
 */
export const VirAiChatCodeCopy = defineAppElement()({
    tagName: 'vir-ai-chat-code-copy',
    styles: css`
        :host {
            display: flex;
            user-select: none;
        }
    `,
    state() {
        return {
            isCopied: false,
        };
    },
    render({host, state, updateState}) {
        return html`
            <${ViraButton.assign({
                buttonSize: ViraSize.Small,
                buttonEmphasis: ViraEmphasis.Subtle,
                color: ViraColorVariant.Neutral,
                icon: state.isCopied ? copiedIcon : copyIcon,
            })}
                ${tooltip('Copy the full code block.')}
                ${listen('mouseenter', async () => {
                    const codeBlock = host.closest('.chat-markdown-codeblock');
                    const pre = codeBlock?.querySelector('pre');
                    if (!isDebugLogEnabled() || !codeBlock || !pre) {
                        return;
                    }
                    function measure(reason: string) {
                        logDebug('code-copy-scrollbar', {
                            reason,
                            preOffsetHeight: pre?.offsetHeight,
                            preClientHeight: pre?.clientHeight,
                            preScrollWidth: pre?.scrollWidth,
                            preClientWidth: pre?.clientWidth,
                            blockWidth: codeBlock?.getBoundingClientRect().width,
                            hostTop: host.getBoundingClientRect().top,
                            preOverflowX: pre ? getComputedStyle(pre).overflowX : undefined,
                        });
                    }
                    measure('enter');
                    const observer = new ResizeObserver(() => measure('resize'));
                    observer.observe(pre);
                    observer.observe(codeBlock);
                    await wait({
                        seconds: 3,
                    });
                    measure('end');
                    observer.disconnect();
                })}
                ${listen('pointerdown', () => {
                    logDebug('code-copy-scrollbar', {
                        reason: 'pointerdown',
                        hostTop: host.getBoundingClientRect().top,
                    });
                })}
                ${listen('click', async () => {
                    await navigator.clipboard.writeText(
                        host.closest('.chat-markdown-codeblock')?.querySelector('pre')
                            ?.textContent || '',
                    );
                    updateState({
                        isCopied: true,
                    });
                    await wait({
                        seconds: 2,
                    });
                    updateState({
                        isCopied: false,
                    });
                })}
            ></${ViraButton}>
        `;
    },
});
