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

const workingTabIcon = html`
    <${ViraIcon.assign({
        icon: createSizedIcon(LucideLoaderIcon, 14),
    })}
        class="working"
    ></${ViraIcon}>
`;
const questionTabIcon = html`
    <${ViraIcon.assign({
        icon: createSizedIcon(LucideMessageCircleQuestionMarkIcon, 14),
    })}
        class="question"
    ></${ViraIcon}>
`;
const unreadTabIcon = html`
    <span class="unread-dot" role="img" aria-label="New reply"></span>
`;

/** An AI Chat tab's icon: its thread's spinner, question, or new-reply dot, else `icon`. */
export const VirAiChatTabIcon = defineAppElement<{
    threadLists: Readonly<ActiveThreadLists>;
    threadId: string;
    icon: ViraIconSvg;
}>()({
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
    state() {
        return {
            statusIcon: undefined as ReturnType<typeof html> | undefined,
            stopListening: undefined as (() => void) | undefined,
        };
    },
    init({inputs: {threadLists, threadId}, state, updateState}) {
        function updateIcon() {
            const thread = findActiveThread(threadLists, threadId);
            const statusIcon =
                thread && isThreadWorking(thread)
                    ? workingTabIcon
                    : thread?.isAskingQuestion
                      ? questionTabIcon
                      : thread?.hasUnreadReply
                        ? unreadTabIcon
                        : undefined;
            if (state.statusIcon !== statusIcon) {
                updateState({
                    statusIcon,
                });
            }
        }
        const removers = [
            threadLists.threads.listen(false, updateIcon),
            threadLists.sideChats.listen(false, updateIcon),
            threadLists.paneThreads.listen(false, updateIcon),
        ];
        updateIcon();
        updateState({
            stopListening() {
                removers.forEach((remove) => remove());
            },
        });
    },
    cleanup({state}) {
        state.stopListening?.();
    },
    render({inputs, state}) {
        return (
            state.statusIcon ||
            html`
                <${ViraIcon.assign({
                    icon: inputs.icon,
                })}></${ViraIcon}>
            `
        );
    },
});
