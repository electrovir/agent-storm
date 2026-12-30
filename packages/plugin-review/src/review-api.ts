import {
    definePluginApi,
    GitHubCommentTarget,
    gitHubPrShape,
    GitHubReaction,
    manualReviewStateShape,
    ManualReviewVerdict,
    PrStatus,
    pullRequestBranchShape,
    pullRequestRefShape,
    reviewCommentShape,
    reviewPaneId,
    reviewPrShape,
    reviewQueuePrShape,
    reviewQueueResponseShape,
    ReviewTrustKind,
    ThreadOrigin,
} from '@agent-storm/common';
import {
    defineShape,
    enumShape,
    intersectShape,
    nullableShape,
    optionalShape,
    pickShape,
    recordShape,
    unionShape,
} from 'object-shape-tester';

export {reviewActivityId} from '@agent-storm/common';

const folderRequestShape = defineShape({
    folder: '',
});

const okResponseShape = defineShape({
    ok: true,
});

const reviewCommentsShape = defineShape([
    reviewCommentShape,
]);

const reviewCommentsResponseShape = defineShape({
    comments: reviewCommentsShape,
});

export const reviewFileExplanationsShape = defineShape(
    recordShape({
        keys: '',
        values: '',
    }),
);

const queueReadResultShape = unionShape(
    {
        queue: reviewQueueResponseShape,
    },
    {
        loadError: '',
    },
);

const manualReviewTargetShape = defineShape({
    ...pullRequestBranchShape.default,
    number: optionalShape(pullRequestRefShape.default.number, {
        alsoUndefined: true,
    }),
    url: optionalShape(reviewQueuePrShape.default.url, {
        alsoUndefined: true,
    }),
});

export type ManualReviewTarget = typeof manualReviewTargetShape.runtimeType;

/** What a manual review button does, besides posting a verdict. */
export enum ManualReviewAction {
    /** Starts the review in the PR's copy, or brings an existing one up to the PR's head. */
    Start = 'start',
    /** Starts the review over, throwing away what was read and any comments not yet posted. */
    Reset = 'reset',
    /** Deletes the review's copy and branch without posting anything. */
    Abort = 'abort',
}

/**
 * Names the PR and the folder its Review pane is in: its review folder, or the Build folder that
 * has it checked out.
 */
const manualReviewRequestShape = defineShape({
    ...pullRequestRefShape.default,
    folder: '',
});

const manualReviewStateResponseShape = defineShape({
    /** Null when there's no review of the requested PR. */
    review: nullableShape(manualReviewStateShape),
    /**
     * Whether any action runs on the review, including one the server started on its own. No other
     * action can run until it finishes.
     */
    isRunning: false,
    /** Files the review's diff shows that the PR doesn't change, left by a broken refresh. */
    staleFiles: [
        '',
    ],
});

/** The Review plugin's calls into its server part. */
export const reviewApi = definePluginApi({
    pluginId: reviewPaneId,
    calls: {
        /** Turns the built-in `/watch-pr` on or off for a folder. */
        setWatchMode: {
            requestShape: defineShape({
                folder: '',
                isEnabled: false,
            }),
            responseShape: okResponseShape,
        },
        /**
         * Shows `status` on the PR's rings everywhere right away, until GitHub shows it too. Null
         * drops it.
         */
        holdPrStatus: {
            requestShape: defineShape({
                url: '',
                status: nullableShape(enumShape(PrStatus)),
            }),
            responseShape: okResponseShape,
        },
        /** Each field is present when its read succeeded. */
        readReviewDetails: {
            requestShape: folderRequestShape,
            responseShape: defineShape({
                /**
                 * The comments the reviewer wrote in the diff pane for the review the folder holds,
                 * stored in the manual review state file so its verdict posts them alongside the
                 * comments typed into the code.
                 */
                comments: optionalShape(reviewCommentsShape, {
                    alsoUndefined: true,
                }),
                /**
                 * The plain-text explanation an AI wrote for each file of the review the folder
                 * holds, keyed by repo-relative path. Empty when none was written.
                 */
                fileExplanations: optionalShape(reviewFileExplanationsShape, {
                    alsoUndefined: true,
                }),
            }),
        },
        addReviewComment: {
            requestShape: defineShape({
                folder: '',
                path: '',
                line: 0,
                body: '',
            }),
            responseShape: reviewCommentsResponseShape,
        },
        updateReviewComment: {
            requestShape: defineShape({
                folder: '',
                id: '',
                body: '',
            }),
            responseShape: reviewCommentsResponseShape,
        },
        deleteReviewComment: {
            requestShape: defineShape({
                folder: '',
                id: '',
            }),
            responseShape: reviewCommentsResponseShape,
        },
        /**
         * Everything the GitHub pane shows, in one call: the PR itself, each reviewer's verdict,
         * every inline review thread, and the main conversation. One round trip because it's one
         * GraphQL query — splitting it per section would multiply the rate-limit cost for no
         * benefit. `pr` is null when the folder isn't a checkout, its `origin` isn't on github.com,
         * its branch has no PR, or `gh` isn't installed or authenticated.
         */
        readFolderPr: {
            requestShape: defineShape({
                folder: '',
                /**
                 * True skips the server's per-folder cache and queries GitHub. Used by the refresh
                 * button and after posting anything, where the point is to see what actually
                 * landed.
                 */
                forceRefresh: false,
            }),
            responseShape: defineShape({
                pr: nullableShape(gitHubPrShape),
            }),
        },
        readPrQueues: {
            requestShape: defineShape({
                knownRevision: optionalShape('', {
                    alsoUndefined: true,
                }),
            }),
            responseShape: defineShape(
                unionShape(
                    {
                        /**
                         * Open PRs from any repo still waiting on the `gh` account's review, in
                         * review-vir's Reviewer-list order, followed by the PRs assigned to that
                         * account that the local queue leaves out, except its own. PRs review-vir greys
                         * out are left out.
                         */
                        review: queueReadResultShape,
                        /**
                         * Open PRs, drafts included, assigned to the `gh` account (or authored by it
                         * with no assignees) whose branch a Build tab folder has checked out, in
                         * review-vir's Assignee-list order. Cached and refreshed separately from the
                         * review queue.
                         */
                        local: queueReadResultShape,
                        revision: optionalShape('', {
                            alsoUndefined: true,
                        }),
                    },
                    {
                        unchangedRevision: '',
                    },
                ),
            ),
        },
        /**
         * Answers with the folder one queued PR is reviewed in, `<manual review
         * folder>/<owner>/<repo name>/<PR number>`, creating it when asked, plus where its review
         * stands. The PR is looked up in the server's cached queue, so a client never names the
         * path. Errors when the PR isn't in the queue.
         */
        resolveReviewFolder: {
            requestShape: defineShape({
                ...pullRequestRefShape.default,
                /** False only resolves the path, so selecting a PR leaves no folder behind. */
                createFolder: false,
            }),
            responseShape: defineShape({
                folder: '',
                pullRequest: reviewQueuePrShape,
                /** Null when no review of the PR's branch was ever recorded. */
                review: nullableShape(manualReviewStateShape),
            }),
        },
        /**
         * Runs a manual review action, then for a start types the Review tab's init command for the
         * PR's repo into the review copy's first Shell tab. Errors without running anything until
         * the PR's source and author are both trusted.
         */
        runManualReview: {
            requestShape: defineShape({
                ...manualReviewRequestShape.default,
                action: enumShape(ManualReviewAction),
            }),
            responseShape: defineShape({
                /** True when another action was running on the review, so this one didn't run. */
                isAlreadyRunning: false,
            }),
        },
        /**
         * Posts the review with `verdict`, along with the comments typed into its copy and those
         * written in the Diff pane. Errors without running anything until the PR's source and
         * author are both trusted.
         */
        submitManualReview: {
            requestShape: defineShape({
                ...manualReviewRequestShape.default,
                verdict: enumShape(ManualReviewVerdict),
            }),
            responseShape: okResponseShape,
        },
        /** Whether the PR's source (its repo or that repo's owner) and its author are trusted. */
        readReviewTrust: {
            requestShape: manualReviewRequestShape,
            responseShape: defineShape({
                /** The login of whoever opened the PR. Empty when GitHub doesn't say. */
                author: '',
                /** Also true when the review's Build folder is trusted. */
                isSourceTrusted: false,
                isAuthorTrusted: false,
                /**
                 * What GitHub says about the author, for the trust prompt. Missing when the source
                 * and author are both trusted already, and when GitHub doesn't say who opened the
                 * PR.
                 */
                authorProfile: optionalShape(
                    {
                        avatarUrl: '',
                        isBot: false,
                        /** Whether GitHub lists the author as someone with access to the repo. */
                        isCollaborator: false,
                    },
                    {
                        alsoUndefined: true,
                    },
                ),
            }),
        },
        /** Trusts a repo, owner, or PR author for every manual review from now on. */
        saveReviewTrust: {
            requestShape: defineShape({
                kind: enumShape(ReviewTrustKind),
                /** `<owner>/<repo>` for a repo. */
                name: '',
            }),
            responseShape: okResponseShape,
            isAdminOnly: true,
        },
        /**
         * One PR's title, description, and the review threads the `gh` account started (plus all
         * unresolved threads when it's assigned to the PR). The server caches each PR until a
         * request sets `forceRefresh`.
         */
        readReviewPr: {
            requestShape: defineShape({
                ...pullRequestRefShape.default,
                /**
                 * The server caches each PR by its repo and head branch, which folders' PR lookups
                 * share.
                 */
                branchName: '',
                /** True skips the server's cache and queries GitHub. */
                forceRefresh: false,
            }),
            responseShape: reviewPrShape,
        },
        /** Finds the folder the PR of a folder's branch is reviewed in. */
        findManualReviewCopy: {
            requestShape: intersectShape(
                folderRequestShape,
                pickShape(manualReviewTargetShape, {
                    number: true,
                }),
            ),
            responseShape: defineShape({
                /** Null until the matching review checkout exists. */
                folder: nullableShape(''),
            }),
        },
        /** The folder's newest review and watch mode threads. */
        readReviewThreads: {
            requestShape: folderRequestShape,
            responseShape: defineShape({
                threads: [
                    defineShape({
                        threadId: '',
                        origin: enumShape(ThreadOrigin),
                    }),
                ],
            }),
        },
        /**
         * The newest Build thread in the branch's local checkout. Undefined when there's none, or
         * when the branch is its repo's default branch.
         */
        readBranchThread: {
            requestShape: pullRequestBranchShape,
            responseShape: defineShape({
                threadId: nullableShape(''),
            }),
        },
        /** Where the manual review of one PR branch stands. */
        readManualReviewState: {
            requestShape: intersectShape(
                manualReviewTargetShape,
                defineShape({
                    /** Leaves `staleFiles` empty. */
                    statusOnly: optionalShape(false),
                }),
            ),
            responseShape: manualReviewStateResponseShape,
        },
        /** Posts a reply into a review thread, or a new top-level comment on the PR. */
        postGitHubComment: {
            requestShape: defineShape({
                target: enumShape(GitHubCommentTarget),
                subjectId: '',
                body: '',
            }),
            responseShape: okResponseShape,
        },
        /** Replaces the body of one of the viewer's own review thread comments. */
        editGitHubThreadComment: {
            requestShape: defineShape({
                commentId: '',
                body: '',
            }),
            responseShape: okResponseShape,
        },
        setGitHubReaction: {
            requestShape: defineShape({
                /** Node id of the comment being reacted to. */
                subjectId: '',
                reaction: enumShape(GitHubReaction),
                /** True adds the viewer's reaction, false removes it. */
                add: false,
            }),
            responseShape: okResponseShape,
        },
        setGitHubThreadResolved: {
            requestShape: defineShape({
                threadId: '',
                /** True resolves the thread, false reopens it. */
                resolved: false,
            }),
            responseShape: okResponseShape,
        },
    },
});
