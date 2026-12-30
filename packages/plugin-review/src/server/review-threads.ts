import {
    type BuildServerExports,
    createKeyedSingleFlight,
    PaneStatus,
    type PluginCallRequest,
    ThreadOrigin,
    ThreadStatus,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap, getOrSetFromMap} from '@augment-vir/common';
import {normalizePath} from 'agent-storm-util';
import {type reviewApi} from '../review-api.js';
import {readReviewBuild} from './review-host.js';

async function queryReviewThreads(build: BuildServerExports, cwd: string) {
    const threads = await build.findPluginThreadReferences({
        cwd,
        origins: [
            ThreadOrigin.Review,
            ThreadOrigin.Watch,
        ],
    });
    return {
        threads: filterMap(
            threads,
            (thread) => {
                return (
                    thread && {
                        threadId: thread.id,
                        origin: thread.origin,
                    }
                );
            },
            check.isDefined,
        ),
    };
}

const reviewThreadReads = new WeakMap<
    BuildServerExports,
    ReturnType<
        typeof createKeyedSingleFlight<string, Awaited<ReturnType<typeof queryReviewThreads>>>
    >
>();

export async function readReviewThreads({
    folder,
}: Readonly<PluginCallRequest<typeof reviewApi, 'readReviewThreads'>>) {
    const build = await readReviewBuild();
    const cwd = normalizePath(folder);
    return await getOrSetFromMap(reviewThreadReads, build, () => {
        return createKeyedSingleFlight();
    }).run(cwd, () => queryReviewThreads(build, cwd));
}

/** A review thread's status as the pane status the review queue and the busy checks read. */
const threadPaneStatuses: Readonly<Record<ThreadStatus, PaneStatus>> = {
    [ThreadStatus.Idle]: PaneStatus.Idle,
    [ThreadStatus.Running]: PaneStatus.Busy,
    [ThreadStatus.NeedsApproval]: PaneStatus.Stalled,
    [ThreadStatus.Failed]: PaneStatus.Exited,
};

/** The status of `folder`'s newest `origin` thread, `PaneStatus.None` when it has none. */
export async function readReviewThreadStatus({
    folder,
    origin,
}: Readonly<{
    folder: string;
    origin: ThreadOrigin;
}>) {
    const thread = await (
        await readReviewBuild()
    ).findPluginThread({
        cwd: folder,
        origin,
    });
    return thread ? threadPaneStatuses[thread.status] : PaneStatus.None;
}
