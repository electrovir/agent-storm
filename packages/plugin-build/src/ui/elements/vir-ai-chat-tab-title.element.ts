import {defineAppElement} from '@agent-storm/core/frontend';
import {type Observable} from 'element-vir';
import {aiChatTabLabel, isTabName, type Thread} from '../../build-api.js';
import {findListedThread} from '../../util/build-state.js';

/** A side chat's tab label: its thread's title, unless that title is too long for a tab. */
export const VirAiChatTabTitle = defineAppElement<{
    /** Element Vir subscribes directly to top-level observable inputs. */
    source: Readonly<{
        sideChats: Readonly<Observable<ReadonlyArray<Readonly<Thread>>>>;
        threadId: string;
    }>;
}>()({
    tagName: 'vir-ai-chat-tab-title',
    state(): {label: string; stopListening: (() => void) | undefined} {
        return {
            label: aiChatTabLabel,
            stopListening: undefined,
        };
    },
    init({
        inputs: {
            source: {sideChats, threadId},
        },
        state,
        updateState,
    }) {
        const stopListening = sideChats.listen(true, (threads) => {
            const title = findListedThread(threads, threadId)?.title || '';
            const label = isTabName(title) ? title : aiChatTabLabel;
            if (state.label !== label) {
                updateState({
                    label,
                });
            }
        });
        updateState({
            stopListening,
        });
    },
    cleanup({state}) {
        state.stopListening?.();
    },
    render({state}) {
        return state.label;
    },
});
