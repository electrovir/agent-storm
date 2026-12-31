import {type PluginCallHandlers} from '@agent-storm/core/server';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {type buildApi, ThreadStatus} from '../build-api.js';
import {type VoiceToolContext, voiceTools} from './voice-tools.js';

const sidebarThread = {
    id: 'sidebar-1',
    title: 'Fix login',
};

/** Records the calls a tool makes about `sidebarThread`, whose one chat has its own id. */
async function runTool({name, input}: Readonly<{name: string; input: unknown}>) {
    const requests: unknown[] = [];
    const calls = {
        listThreads() {
            return {
                threads: [
                    sidebarThread,
                ],
                chats: [
                    {
                        id: 'chat-1',
                        sidebarThreadId: sidebarThread.id,
                        title: 'AI Chat',
                        status: ThreadStatus.Idle,
                        isAskingQuestion: false,
                        updatedAt: 0,
                    },
                ],
                paneThreads: [],
            };
        },
        sendMessage(request: unknown) {
            requests.push(request);
        },
        archiveSidebarThread(request: unknown) {
            requests.push(request);
        },
    };
    const result = await assertWrap.isDefined(voiceTools.find((tool) => tool.name === name)).run({
        input,
        context: {
            calls: calls as unknown as PluginCallHandlers<typeof buildApi>,
        } satisfies Partial<VoiceToolContext> as VoiceToolContext,
    });
    return {
        requests,
        summary: result.summary,
    };
}

describe('send_to_thread', () => {
    it("sends to a sidebar thread's chat and names it by the sidebar title", async () => {
        assert.deepEquals(
            await runTool({
                name: 'send_to_thread',
                input: {
                    threadId: sidebarThread.id,
                    text: 'Hello.',
                },
            }),
            {
                requests: [
                    {
                        threadId: 'chat-1',
                        text: 'Hello.',
                    },
                ],
                summary: 'Sent to “Fix login”: Hello.',
            },
        );
    });
});

describe('archive_thread', () => {
    it("archives the sidebar thread of a chat's id", async () => {
        assert.deepEquals(
            await runTool({
                name: 'archive_thread',
                input: {
                    threadId: 'chat-1',
                },
            }),
            {
                requests: [
                    {
                        sidebarThreadId: sidebarThread.id,
                        deleteWorktree: false,
                    },
                ],
                summary: 'Archived “Fix login”',
            },
        );
    });
});
