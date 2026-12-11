import {
    definePluginApi,
    GitHubCommentTarget,
    gitHubPrShape,
    GitHubReaction,
    manualReviewStateShape,
    PrStatus,
    pullRequestBranchShape,
    pullRequestRefShape,
    reviewCommentShape,
    reviewPaneId,
    reviewPrShape,
    reviewQueuePrShape,
    reviewQueueResponseShape,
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
} from 'object-shape-tester';

export {reviewActivityId} from '@agent-storm/common';

const folderRequestShape = defineShape({
    folder: '',
});

const okResponseShape = defineShape({
    ok: true,
});

const reviewCommentsResponseShape = defineShape({
    comments: [
        reviewCommentShape,
    ],
});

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

const manualReviewStateResponseShape = defineShape({
    /** Null when the skill has no review for the requested PR. */
    review: nullableShape(manualReviewStateShape),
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
        /**
         * Closes the window the manual-review skill recorded for the branch's review. Does nothing
         * when no window is open on it, or on an unsupported OS.
         */
        closeEditorWindow: {
            requestShape: pullRequestBranchShape,
            responseShape: okResponseShape,
        },
        /**
         * The comments the reviewer wrote in the diff pane for the review the folder holds, stored
         * in the manual-review skill's state file so its verdict commands post them alongside the
         * comments typed into the code.
         */
        readReviewComments: {
            requestShape: folderRequestShape,
            responseShape: reviewCommentsResponseShape,
        },
        /**
         * The plain-text explanation the manual-review skill wrote for each file of the review the
         * folder holds, keyed by repo-relative path. Empty when it wrote none.
         */
        readReviewExplanations: {
            requestShape: folderRequestShape,
            responseShape: defineShape({
                fileExplanations: recordShape({
                    keys: '',
                    values: '',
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
        /**
         * Open PRs from any repo still waiting on the `gh` account's review, in review-vir's
         * Reviewer-list order, followed by the PRs assigned to that account that `readLocalQueue`
         * leaves out, except its own. PRs review-vir greys out are left out.
         */
        readReviewQueue: {
            requestShape: defineShape({}),
            responseShape: reviewQueueResponseShape,
        },
        /**
         * Open PRs, drafts included, assigned to the `gh` account (or authored by it with no
         * assignees) whose branch a Build tab folder has checked out, in review-vir's Assignee-list
         * order. Cached and refreshed separately from the review queue.
         */
        readLocalQueue: {
            requestShape: defineShape({}),
            responseShape: reviewQueueResponseShape,
        },
        /**
         * Answers with the folder one queued PR is reviewed in, `<manual-review skill
         * folder>/<owner>/<repo name>/<PR number>`, creating it when asked, plus where the
         * manual-review skill says its review stands. The PR is looked up in the server's cached
         * queue, so a client never names the path. Errors when the PR isn't in the queue.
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
                /** Null when the skill has never recorded a review of the PR's branch. */
                review: nullableShape(manualReviewStateShape),
            }),
        },
        /**
         * Types the Review tab's init command for the PR's repo into its review folder's first
         * Shell tab, spawning that tab if it isn't running. Does nothing when no command is set.
         */
        runReviewInit: {
            requestShape: pullRequestRefShape,
            responseShape: okResponseShape,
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
        /**
         * Finds the folder the PR of a folder's branch is reviewed in, whether `/manual-review
         * here` or the Review tab made it.
         */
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
        /**
         * Sends `prompt` to the folder's review thread, a Build thread hidden from Build's own
         * list, starting one when it has none. Runs on the Manual review model setting, else the
         * folder's default model.
         */
        sendToReviewThread: {
            requestShape: defineShape({
                folder: '',
                prompt: '',
                /** The PR the review is of, which the thread's usage is logged against. */
                prUrl: '',
            }),
            responseShape: defineShape({
                threadId: '',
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
        /** Where the manual-review skill says the review of one PR branch stands. */
        readManualReviewState: {
            requestShape: manualReviewTargetShape,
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
