import {type FolderInfo, PrStatus} from '@agent-storm/common';
import {type SelectFrom} from '@augment-vir/common';
import {type Thread, ThreadStatus} from '../build-api.js';

/** Whether the sidebar shows `thread` with a spinner: its AI or its background tasks still work. */
export function isThreadWorking(
    thread: Readonly<SelectFrom<Thread, {status: true; backgroundTaskCount: true}>>,
) {
    return (
        thread.status === ThreadStatus.Running ||
        (thread.status === ThreadStatus.Idle && !!thread.backgroundTaskCount)
    );
}

/**
 * `thread`'s status, but `NeedsApproval` while it has a question open. An `ask_user` question
 * outlasts the turn that asked it, so the thread's own status says nothing about it.
 */
export function readShownThreadStatus(
    thread: Readonly<SelectFrom<Thread, {status: true; isAskingQuestion: true}>>,
) {
    return thread.isAskingQuestion ? ThreadStatus.NeedsApproval : thread.status;
}

/** Which status a group of chats shows: the highest ranked among them. */
export const statusPriority: Readonly<Record<ThreadStatus, number>> = {
    [ThreadStatus.Idle]: 0,
    [ThreadStatus.Failed]: 1,
    [ThreadStatus.Running]: 2,
    [ThreadStatus.NeedsApproval]: 3,
};

/** PR statuses that wait on the viewer's own review. */
export const isAwaitingViewerReview: Readonly<Record<PrStatus, boolean>> = {
    [PrStatus.None]: false,
    [PrStatus.AwaitingReview]: true,
    [PrStatus.ReviewStarted]: true,
    [PrStatus.ReReviewRequested]: true,
    [PrStatus.UnresolvedComments]: false,
    [PrStatus.ChangesRequested]: false,
    [PrStatus.Approved]: false,
    [PrStatus.OthersRequestedChanges]: false,
    [PrStatus.AwaitingOtherReviews]: false,
    [PrStatus.ChecksFailed]: false,
    [PrStatus.ReadyToMerge]: false,
    [PrStatus.Merged]: false,
    [PrStatus.Closed]: false,
};

/**
 * Whether a thread opens on its PR's Diff and Review tabs: the PR waits on the viewer's review, or
 * the thread has no messages yet, such as the thread the server makes for a worktree it finds.
 */
export function isReviewTabsWanted({
    thread,
    folder,
}: Readonly<{
    thread: Readonly<SelectFrom<Thread, {userMessageCount: true}>> | undefined;
    folder: Readonly<SelectFrom<FolderInfo, {prUrl: true; prStatus: true}>> | undefined;
}>) {
    return (
        !!folder?.prUrl &&
        (isAwaitingViewerReview[folder.prStatus] || thread?.userMessageCount === 0)
    );
}
