import {defineAppElement, spinAnimationCss, spinKeyframesCss} from '@agent-storm/core/frontend';
import {css, html} from 'element-vir';
import {
    createSizedIcon,
    LucideLoaderIcon,
    LucideMessageCircleQuestionMarkIcon,
    ViraIcon,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';
import {findActiveThread, type ActiveThreadLists} from '../../util/build-state.js';
import {isThreadWorking} from '../../util/thread-activity.js';

const workingIcon = createSizedIcon(LucideLoaderIcon, 14);
const questionIcon = createSizedIcon(LucideMessageCircleQuestionMarkIcon, 14);

/** An AI Chat tab's icon: its thread's spinner, question, or new-reply dot, else `icon`. */
export const VirAiChatTabIcon = defineAppElement<
    Readonly<ActiveThreadLists> & {
        threadId: string;
        icon: ViraIconSvg;
    }
>()({
    tagName: 'vir-ai-chat-tab-icon',
    styles: css`
        :host {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 14px;
            height: 14px;
        }

        .working {
            color: ${viraThemeByKeys.pink.foreground.header.foreground.value};
            ${spinAnimationCss}
        }

        .question {
            color: ${viraThemeByKeys.yellow.foreground.header.foreground.value};
        }

        .unread-dot {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background-color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
        }

        ${spinKeyframesCss}
    `,
    render({inputs}) {
        const thread = findActiveThread(inputs, inputs.threadId);

        if (thread && isThreadWorking(thread)) {
            return html`
                <${ViraIcon.assign({
                    icon: workingIcon,
                })}
                    class="working"
                ></${ViraIcon}>
            `;
        } else if (thread?.isAskingQuestion) {
            return html`
                <${ViraIcon.assign({
                    icon: questionIcon,
                })}
                    class="question"
                ></${ViraIcon}>
            `;
        } else if (thread?.hasUnreadReply) {
            return html`
                <span class="unread-dot" role="img" aria-label="New reply"></span>
            `;
        } else {
            return html`
                <${ViraIcon.assign({
                    icon: inputs.icon,
                })}></${ViraIcon}>
            `;
        }
    },
});
