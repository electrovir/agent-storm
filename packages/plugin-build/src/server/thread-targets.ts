import {type PluginCallHandlers} from '@agent-storm/core/server';
import {assertWrap} from '@augment-vir/assert';
import {type buildApi} from '../build-api.js';
import {readShownThreadStatus, statusPriority} from '../util/thread-activity.js';

/**
 * The chat a tool acts on when given `threadId`, which is a chat's id or a sidebar thread's. A chat
 * id wins. A sidebar thread id stands for its chat whose status ranks highest in `statusPriority`,
 * the latest updated of equals. `title` is the name the sidebar shows for that chat. Undefined when
 * no active chat matches.
 */
export async function findThreadTargetIfExists({
    calls,
    threadId,
}: Readonly<{
    calls: PluginCallHandlers<typeof buildApi>;
    threadId: string;
}>) {
    const {threads, chats, paneThreads} = await calls.listThreads({});
    const chat =
        [
            ...chats,
            ...paneThreads,
        ].find((each) => each.id === threadId) ||
        chats
            .filter((each) => each.sidebarThreadId === threadId)
            .toSorted((first, second) => {
                return (
                    statusPriority[readShownThreadStatus(second)] -
                        statusPriority[readShownThreadStatus(first)] ||
                    second.updatedAt - first.updatedAt
                );
            })[0];
    return (
        chat && {
            chat,
            /** A sidebar thread's first chat is only titled with its tab's label. */
            title: threads.find((each) => each.id === chat.sidebarThreadId)?.title || chat.title,
        }
    );
}

/** Same as `findThreadTargetIfExists` but throws when no active chat matches. */
export async function findThreadTarget(
    params: Readonly<Parameters<typeof findThreadTargetIfExists>[0]>,
) {
    return assertWrap.isDefined(
        await findThreadTargetIfExists(params),
        `Thread ${params.threadId} doesn't exist or is archived.`,
    );
}
