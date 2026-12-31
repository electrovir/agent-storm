// cspell:words forgejo, gitea

export enum PaneKind {
    Shell = 'shell',
}

/**
 * How the app tells the user about a notification: where it shows, and whether it stays. Plugins
 * can't add one.
 */
export enum NotificationDelivery {
    /** A toast in each open window. */
    InApp = 'inApp',
    /**
     * Toasts and push notifications stay until dismissed instead of hiding on their own. Off by
     * default, whatever the type's `isOptIn`. A push notification only stays where the browser
     * honors `requireInteraction`.
     */
    Persistent = 'persistent',
    /** The operating system's notification, sent to each device that turned them on. */
    Push = 'push',
}

/** The parts of the UI that each get their own font family and size in Settings. */
export enum FontRole {
    /** The app's labels and controls. */
    Interface = 'interface',
    /** Text the user types to talk to an AI or comment on code. */
    Prompt = 'prompt',
    /** The Diff and Review panes. */
    Code = 'code',
    /** The Shell tabs. */
    Terminal = 'terminal',
}

/** The kind, and default tab id, of the Diff pane. Stored in every folder's tab layout. */
export const diffPaneId = 'diff';
/** The kind, and default tab id, of the Review pane. Stored in every folder's tab layout. */
export const reviewPaneId = 'review';
/** The kind of the Viewer pane. Stored in every Viewer tab of a folder's tab layout. */
export const viewerPaneId = 'viewer';
/**
 * The Files plugin's id, which is also its pane's kind. Stored in every Files tab of a folder's tab
 * layout.
 */
export const filesPaneId = 'files';

/** How the Viewer pane shows a file. */
export enum ViewerFileType {
    Html = 'html',
    Markdown = 'markdown',
    /** Shown as a table, with the first row as its header. */
    Csv = 'csv',
    /** Shown as a table, with the first row as its header. */
    Tsv = 'tsv',
    Image = 'image',
}

/** What reading a file for the Viewer pane found. */
export enum ViewerFileStatus {
    Loaded = 'loaded',
    /** The file's modified time is the one the caller already has, so no content is sent. */
    Unchanged = 'unchanged',
    NotFound = 'notFound',
    NotAFile = 'notAFile',
    UnsupportedType = 'unsupportedType',
    TooLarge = 'tooLarge',
}

/** The terminal plugin's id, which keys its settings in the user's settings file. */
export const terminalPluginId = 'terminal';

/** Which checkout a Diff tab shows. */
export enum DiffView {
    /** The folder's own working tree. */
    Source = 'source',
    /** The copy of the branch that its manual review runs in. */
    ManualReview = 'manualReview',
    /** Everything the folder's branch committed since it split from its PR's base branch. */
    PullRequest = 'pullRequest',
}

/** How a split in a pane layout lays out its children. */
export enum SplitDirection {
    /** Side by side, left to right. */
    Row = 'row',
    /** Stacked, top to bottom. */
    Column = 'column',
}

/** The edge of a tab group a dragged tab is dropped on, which splits the group on that side. */
export enum SplitEdge {
    Left = 'left',
    Right = 'right',
    Top = 'top',
    Bottom = 'bottom',
}

export enum PaneStatus {
    /** No PTY has ever been started for this pane. */
    None = 'none',
    /**
     * PTY is alive and producing output recently, or Claude's hooks report unfinished work that is
     * still showing signs of life.
     */
    Busy = 'busy',
    /**
     * Claude's hooks report unfinished work (a turn or background tasks), but nothing has shown
     * signs of life for a while, so it may be hung.
     */
    Stalled = 'stalled',
    /** PTY is alive but has been quiet for a moment. */
    Idle = 'idle',
    /** PTY process exited (the pane shows its last buffered output). */
    Exited = 'exited',
}

/** Whether a tab in this state is in the middle of something that shouldn't be interrupted. */
export const busyPaneStatuses: Readonly<Record<PaneStatus, boolean>> = {
    [PaneStatus.Busy]: true,
    [PaneStatus.Stalled]: true,
    [PaneStatus.Idle]: false,
    [PaneStatus.Exited]: false,
    [PaneStatus.None]: false,
};

/** How the Build sidebar gathers its folders under group headers. */
export enum SidebarGrouping {
    Off = 'off',
    /**
     * Folders whose immediate parent folder holds another sidebar folder share a group named after
     * that parent. The rest go under Other.
     */
    Parent = 'parent',
    /** The groups the user made by dragging folders onto each other, from `sidebarFolderGroups`. */
    Manual = 'manual',
}

/**
 * How the sidebar orders folders within each group. `Date` uses each folder's filesystem creation
 * time (newest first), falling back to name for folders the backend couldn't stat. `Activity` uses
 * the last time the user typed into any of the folder's panes, falling back to name for folders
 * nobody has typed in. `Status` puts the highest-precedence PR status ring first, falling back to
 * activity for ties. `Manual` uses the order the user dragged folders and threads into.
 *
 * The first variant is the default (`enumShape` picks the first value when the field is absent from
 * config), so `Name` stays as the out-of-the-box behavior.
 */
export enum SidebarSorting {
    Name = 'name',
    Date = 'date',
    Activity = 'activity',
    Status = 'status',
    Manual = 'manual',
}

/**
 * How the Diff pane lays out a file's two versions. `Auto` picks by screen size — inline on a
 * phone, side-by-side otherwise — and is what a config with no stored choice falls back to.
 */
export enum DiffLayout {
    Auto = 'auto',
    Split = 'split',
    Inline = 'inline',
}

/**
 * How a file in the Diff pane differs on one side of the index. Derived from a single letter of
 * `git status --porcelain`'s two-letter code — the index column for a staged entry, the worktree
 * column for an unstaged one.
 */
export enum GitFileChange {
    Added = 'added',
    Modified = 'modified',
    Deleted = 'deleted',
    Renamed = 'renamed',
    Untracked = 'untracked',
}

/**
 * Which pair of trees a diff compares. `Staged` is `HEAD` → index (what a commit would contain);
 * `Unstaged` is index → working tree (what a commit would leave behind). A partially-staged file
 * appears on both sides with different content, which is exactly why the pane can't collapse them
 * into one `HEAD` → working tree diff. `PullRequest` is the merge base with the PR's base branch →
 * `HEAD`, which nothing in the pane can stage or discard.
 */
export enum GitDiffSide {
    Staged = 'staged',
    Unstaged = 'unstaged',
    PullRequest = 'pullRequest',
}

/**
 * Lifecycle state of a pull request, flattened from GitHub's separate `state` + `isDraft` fields
 * into the one value the UI actually branches on.
 */
export enum GitHubPrState {
    Draft = 'draft',
    Open = 'open',
    Merged = 'merged',
    Closed = 'closed',
}

/**
 * Aggregate CI result for the PR's head commit, collapsed from GitHub's `statusCheckRollup.state`.
 * `None` covers both "the repo runs no checks" and "the rollup isn't computed yet".
 */
export enum GitHubCheckState {
    None = 'none',
    Pending = 'pending',
    Success = 'success',
    Failure = 'failure',
}

/** One reviewer's latest verdict on the PR. */
export enum GitHubReviewState {
    Approved = 'approved',
    ChangesRequested = 'changesRequested',
    Commented = 'commented',
    Dismissed = 'dismissed',
    Pending = 'pending',
}

/**
 * Where a new comment lands. A thread reply is addressed by the review thread's node id; a
 * conversation comment by the pull request's own node id.
 */
export enum GitHubCommentTarget {
    Thread = 'thread',
    Conversation = 'conversation',
}

/**
 * The eight reactions GitHub allows on a comment. Values are GitHub's own `ReactionContent` enum
 * literals so they can be handed straight to the `addReaction` / `removeReaction` mutations without
 * a translation table.
 */
export enum GitHubReaction {
    ThumbsUp = 'THUMBS_UP',
    ThumbsDown = 'THUMBS_DOWN',
    Laugh = 'LAUGH',
    Hooray = 'HOORAY',
    Confused = 'CONFUSED',
    Heart = 'HEART',
    Rocket = 'ROCKET',
    Eyes = 'EYES',
}

/**
 * A git host that a repo's remote can point at. Values match `ForgeType` in `forge-adapter`, which
 * replaces this once that package is published.
 */
export enum ForgeType {
    Github = 'github',
    Gitea = 'gitea',
    Forgejo = 'forgejo',
    Gitlab = 'gitlab',
}

/** Why the backend switched GitHub polling off on its own. */
export enum GitHubPollingDisableReason {
    RateLimited = 'rate-limited',
    Unauthenticated = 'unauthenticated',
    Unavailable = 'unavailable',
}

/** Where a folder's watch mode stands. */
export enum WatchModeStatus {
    Off = 'off',
    /** Polling the PR, with nothing for the AI to do yet. */
    Watching = 'watching',
    /** An AI pass is running in the folder's Watch tab. */
    Working = 'working',
    /** Held back while the user reviews the branch or the folder's other AI tabs are busy. */
    Paused = 'paused',
}

/**
 * Where a folder's PR stands from the `gh` user's point of view. A re-requested review counts as
 * `AwaitingReview` again, or as `ReReviewRequested` when that user's latest verdict requested
 * changes.
 */
export enum PrStatus {
    None = 'none',
    AwaitingReview = 'awaitingReview',
    /**
     * Same as `AwaitingReview` except the viewer's local manual review of the branch is set up and
     * ready to read, and, for a checkout watch mode is on in, no watch mode pass or PR check is
     * still running.
     */
    ReviewStarted = 'reviewStarted',
    /** Same as `AwaitingReview` except the viewer's latest verdict on the PR requested changes. */
    ReReviewRequested = 'reReviewRequested',
    /** Has unresolved review threads, and no verdict that outranks them. */
    UnresolvedComments = 'unresolvedComments',
    ChangesRequested = 'changesRequested',
    Approved = 'approved',
    /** The viewer wrote or approved it, but someone else requested changes. */
    OthersRequestedChanges = 'othersRequestedChanges',
    /**
     * The viewer wrote or approved it and left nothing unresolved, but a code owner that
     * pull-request-vir listed in the description hasn't approved, or GitHub still requires a
     * review.
     */
    AwaitingOtherReviews = 'awaitingOtherReviews',
    /** Same as `AwaitingOtherReviews` except every code owner approved and a check failed. */
    ChecksFailed = 'checksFailed',
    /** GitHub's merge button is green. */
    ReadyToMerge = 'readyToMerge',
    Merged = 'merged',
    /** Closed without merging. */
    Closed = 'closed',
}

/**
 * Whether a PR with each status is waiting on the viewer's review, which is when it can carry a
 * `PrReviewNotReadyReason` and become `ReviewStarted` once a manual review starts on the branch.
 */
export const owedReviewStatuses = {
    [PrStatus.None]: false,
    [PrStatus.AwaitingReview]: true,
    [PrStatus.ReviewStarted]: false,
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
} as const satisfies Record<PrStatus, boolean>;

/** A {@link PrStatus} that is waiting on the viewer's review. */
export type OwedReviewStatus = {
    [Status in PrStatus]: (typeof owedReviewStatuses)[Status] extends true ? Status : never;
}[PrStatus];

export function isOwedReviewStatus(prStatus: PrStatus): prStatus is OwedReviewStatus {
    return owedReviewStatuses[prStatus];
}

/**
 * Why a PR whose review is requested (`AwaitingReview` or `ReReviewRequested`) has not become
 * `ReviewStarted` yet.
 */
export enum PrReviewNotReadyReason {
    /** Watch mode is running a pass on the branch. */
    WatchModeWorking = 'watchModeWorking',
    /** PR checks are still running while watch mode is enabled. */
    ChecksRunning = 'checksRunning',
    /** No manual review has been started for the current review request yet. */
    ManualReviewNotStarted = 'manualReviewNotStarted',
    /** The manual review is still being set up. */
    ManualReviewStarting = 'manualReviewStarting',
    /** An AI Review thread is still writing file explanations for the manual review. */
    WritingReviewExplanations = 'writingReviewExplanations',
    /** The manual review was aborted. */
    ManualReviewAborted = 'manualReviewAborted',
    /** Posting the previous manual review verdict failed. */
    ManualReviewPostFailed = 'manualReviewPostFailed',
    /** Another manual review action is still running. */
    ManualReviewUpdating = 'manualReviewUpdating',
}

/** Statuses of a PR that's no longer open. */
export const finishedPrStatuses: Readonly<Record<PrStatus, boolean>> = {
    [PrStatus.None]: false,
    [PrStatus.AwaitingReview]: false,
    [PrStatus.ReviewStarted]: false,
    [PrStatus.ReReviewRequested]: false,
    [PrStatus.UnresolvedComments]: false,
    [PrStatus.ChangesRequested]: false,
    [PrStatus.Approved]: false,
    [PrStatus.OthersRequestedChanges]: false,
    [PrStatus.AwaitingOtherReviews]: false,
    [PrStatus.ChecksFailed]: false,
    [PrStatus.ReadyToMerge]: false,
    [PrStatus.Merged]: true,
    [PrStatus.Closed]: true,
};

/** Where a review stands, as Agent Storm records it in `~/.agent-storm/manual-review/state.json`. */
export enum ManualReviewStatus {
    Started = 'started',
    Approved = 'approved',
    RequestedChanges = 'requestedChanges',
    Commented = 'commented',
    PostFailed = 'postFailed',
    Aborted = 'aborted',
}

/** A verdict a manual review posts. */
export enum ManualReviewVerdict {
    Approve = 'approve',
    RequestChanges = 'request-changes',
    Comment = 'comment',
}

/**
 * What an admin can trust a PR by, spelled as agent-storm-util's trusted review source keys. A PR's
 * code only runs once its source (its repo or that repo's owner) and its author are both trusted.
 */
export enum ReviewTrustKind {
    /** A repo, named `<owner>/<repo>`. */
    Repo = 'repo',
    /** Every repo of a user or org. */
    Owner = 'owner',
    /** A user who opens PRs. */
    Author = 'author',
}

/**
 * The first-run setup's screens, in the order they show. Each is recorded as finished on its own,
 * so a step added in a later release opens setup with just that step on installs that finished the
 * others.
 */
export enum OnboardingStep {
    Folders = 'folders',
    GitHub = 'github',
    StartAtLogin = 'start-at-login',
    Notifications = 'notifications',
}

/** Whether this computer trusts the root certificate that signs Agent Storm's HTTPS certificate. */
export enum RootTrust {
    Trusted = 'trusted',
    Untrusted = 'untrusted',
    /** Agent Storm has no way to check on this operating system. */
    Unknown = 'unknown',
}
