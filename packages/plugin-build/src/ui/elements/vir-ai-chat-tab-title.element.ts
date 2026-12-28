import {defineAppElement} from '@agent-storm/core/frontend';
import {type Observable} from 'element-vir';
import {aiChatTabLabel, isTabName, type Thread} from '../../build-api.js';
import {findListedThread} from '../../util/build-state.js';

/** A side chat's tab label: its thread's title, unless that title is too long for a tab. */
export const VirAiChatTabTitle = defineAppElement<{
    sideChats: Readonly<Observable<ReadonlyArray<Readonly<Thread>>>>;
    threadId: string;
}>()({
    tagName: 'vir-ai-chat-tab-title',
    render({inputs}) {
        const title = findListedThread(inputs.sideChats.value, inputs.threadId)?.title || '';
        return isTabName(title) ? title : aiChatTabLabel;
    },
});
