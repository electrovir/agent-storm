import {
    collaboratorAssociations,
    failedCheckResults,
    ForgeType,
    GitHubReaction,
    isTrustedBot,
    mergeableMergeStates,
    openPrNodeShape,
    RawActorType,
    RawAuthorAssociation,
    RawCheckResult,
    RawCheckStatus,
    RawMergeable,
    RawMergeState,
    RawPrState,
    RawReviewDecision,
    RawReviewState,
    runningCheckStatuses,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    chunkArray,
    createArray,
    filterMap,
    getOrSetFromMap,
    omitObjectKeys,
    typedObjectFromEntries,
    wait,
} from '@augment-vir/common';
import {runGhCommand} from 'agent-storm-util';
import {type AnyDuration, convertDuration, getNowInUtcTimezone, toUtcIsoString} from 'date-vir';
import {createHash} from 'node:crypto';
import {
    assertWrapValidShape,
    defineShape,
    enumShape,
    exactShape,
    nullableShape,
    partialShape,
    recordShape,
    unionShape,
} from 'object-shape-tester';
import {
    findOwnPr,
    isGitHubRateLimitError,
    prStatusFields,
    rawPrStatusFields,
    runGraphql,
    shareFolderPrStatus,
} from './github-pr.js';
import {readReviewHost} from './review-host.js';

/** Gating jobs that only go green once everything else does, so they never count as failing work. */
const gatingCheckNames: ReadonlyArray<string> = [
    'Check Review Status',
    'All Tests Done',
    'PR Review',
];

const rawLoginShape = defineShape(
    nullableShape({
        login: '',
    }),
);

/** An empty string for a field the check has no value for, as `gh pr view --json` prints it. */
const rawStatusCheckShape = defineShape(
    partialShape({
        name: '',
        context: '',
        workflowName: '',
        status: unionShape(enumShape(RawCheckStatus), exactShape('')),
        conclusion: unionShape(enumShape(RawCheckResult), exactShape('')),
        state: unionShape(enumShape(RawCheckResult), exactShape('')),
        startedAt: '',
        createdAt: '',
        /** An Actions job's is `…/actions/runs/<run id>/job/<job id>`. */
        detailsUrl: '',
    }),
);

export type RawStatusCheck = typeof rawStatusCheckShape.runtimeType;

const rawRequestedReviewerShape = defineShape(
    partialShape({
        login: '',
        name: '',
        slug: '',
    }),
);

export enum RawReviewRequestEventType {
    Requested = 'ReviewRequestedEvent',
    Removed = 'ReviewRequestRemovedEvent',
}

/**
 * A PR in the flattened form `gh pr view --json` prints, which is what {@link classifyPrCheck}
 * reads.
 */
const rawPrViewFields = {
    number: 0,
    url: '',
    title: '',
    body: '',
    headRefName: '',
    headRefOid: '',
    baseRefName: '',
    baseRefOid: '',
    author: rawLoginShape,
    isDraft: false,
    state: enumShape(RawPrState),
    /** Empty or null when the repo doesn't require a review. */
    reviewDecision: nullableShape(unionShape(enumShape(RawReviewDecision), exactShape(''))),
    mergeStateStatus: unionShape(enumShape(RawMergeState), exactShape('')),
    mergeable: unionShape(enumShape(RawMergeable), exactShape('')),
    assignees: [
        rawLoginShape,
    ],
    latestReviews: [
        {
            author: rawLoginShape,
            authorAssociation: enumShape(RawAuthorAssociation),
            state: enumShape(RawReviewState),
            submittedAt: '',
        },
    ],
    /** Every review, oldest first. Unlike `latestReviews`, a later comment hides no verdict here. */
    reviews: [
        {
            author: rawLoginShape,
            state: enumShape(RawReviewState),
            submittedAt: nullableShape(''),
            commit: nullableShape({
                oid: '',
            }),
            body: nullableShape(''),
            comments: nullableShape({
                nodes: [
                    {
                        body: '',
                    },
                ],
            }),
        },
    ],
    reviewRequests: [
        rawRequestedReviewerShape,
    ],
    /** Oldest first. */
    reviewRequestEvents: [
        {
            __typename: enumShape(RawReviewRequestEventType),
            createdAt: '',
            /** Empty for a team, or a reviewer who deleted their account. */
            requestedReviewer: nullableShape(rawRequestedReviewerShape),
        },
    ],
    statusCheckRollup: nullableShape([
        rawStatusCheckShape,
    ]),
};

export const rawPrViewShape = defineShape(rawPrViewFields);

export type RawPrView = typeof rawPrViewShape.runtimeType;

const rawThreadCommentShape = defineShape({
    id: '',
    /** Null once the author deletes their account. */
    author: nullableShape({
        __typename: enumShape(RawActorType),
        login: '',
    }),
    authorAssociation: enumShape(RawAuthorAssociation),
    body: '',
    createdAt: '',
    reactionGroups: nullableShape([
        {
            content: enumShape(GitHubReaction),
            viewerHasReacted: false,
        },
    ]),
});

type RawThreadComment = typeof rawThreadCommentShape.runtimeType;

const rawReviewThreadShape = defineShape({
    id: '',
    isResolved: false,
    comments: {
        nodes: [
            rawThreadCommentShape,
        ],
    },
});

export type RawReviewThread = typeof rawReviewThreadShape.runtimeType;

/** A status check rollup entry: an Actions job's `CheckRun` or a third-party `StatusContext`. */
const rawCheckContextShape = defineShape(
    partialShape({
        name: '',
        /** Null until the run finishes. */
        conclusion: nullableShape(enumShape(RawCheckResult)),
        status: nullableShape(enumShape(RawCheckStatus)),
        startedAt: nullableShape(''),
        detailsUrl: nullableShape(''),
        checkSuite: nullableShape({
            workflowRun: nullableShape({
                workflow: {
                    name: '',
                },
            }),
        }),
        context: '',
        state: enumShape(RawCheckResult),
        createdAt: '',
    }),
);

const rawCheckContextPageShape = defineShape({
    totalCount: 0,
    pageInfo: {
        hasNextPage: false,
        endCursor: nullableShape(''),
    },
    nodes: [
        rawCheckContextShape,
    ],
});

const rawWatchedPrFields = {
    /**
     * `statusCheckRollup` is never filled here. The rollup is read from `commits` instead.
     * `baseRefOid` is read from `baseRef` instead.
     */
    ...omitObjectKeys(rawPrViewFields, ['baseRefOid']),
    ...rawPrStatusFields,
    author: nullableShape({
        __typename: enumShape(RawActorType),
        login: '',
    }),
    assignees: {
        nodes: rawPrViewFields.assignees,
    },
    latestReviews: {
        nodes: rawPrViewFields.latestReviews,
    },
    reviews: {
        nodes: rawPrViewFields.reviews,
    },
    reviewRequestEvents: {
        nodes: rawPrViewFields.reviewRequestEvents,
    },
    reviewRequests: {
        totalCount: openPrNodeShape.default.reviewRequests.totalCount,
        nodes: [
            {
                requestedReviewer: nullableShape(rawRequestedReviewerShape),
            },
        ],
    },
    commits: {
        nodes: [
            {
                commit: {
                    oid: '',
                    statusCheckRollup: nullableShape({
                        state: enumShape(RawCheckResult),
                        contexts: rawCheckContextPageShape,
                    }),
                    /** The rollup lists a workflow run only once the run has created a job. */
                    checkSuites: {
                        nodes: [
                            {
                                status: enumShape(RawCheckStatus),
                                checkRuns: {
                                    totalCount: 0,
                                },
                                workflowRun: nullableShape({
                                    url: '',
                                    workflow: {
                                        name: '',
                                    },
                                }),
                            },
                        ],
                    },
                },
            },
        ],
    },
    /** The base branch's current tip. The PR's own `baseRefOid` stays where the PR was opened. */
    baseRef: nullableShape({
        target: nullableShape({
            oid: '',
        }),
    }),
    /** Null once the fork it came from is deleted. */
    headRepository: nullableShape({
        nameWithOwner: '',
    }),
    reviewThreads: {
        nodes: [
            rawReviewThreadShape,
        ],
    },
};

const watchedPrResponseShape = defineShape({
    viewer: {
        login: '',
    },
    repository: nullableShape({
        open: {
            nodes: [
                rawWatchedPrFields,
            ],
        },
        closed: {
            nodes: [
                {
                    ...omitObjectKeys(rawWatchedPrFields, [
                        'commits',
                        'reviewThreads',
                    ]),
                    state: unionShape(exactShape(RawPrState.Merged), exactShape(RawPrState.Closed)),
                },
            ],
        },
    }),
});

const moreCheckContextsResponseShape = defineShape({
    repository: nullableShape({
        object: nullableShape({
            statusCheckRollup: nullableShape({
                contexts: rawCheckContextPageShape,
            }),
        }),
    }),
});

export enum ThreadStatus {
    Actionable = 'actionable',
    /** A human answered a thread the AI handed to them, so it's work again. */
    HumanReplied = 'human-replied',
    /** The AI handed this thread to a human and nobody has answered yet. */
    AwaitingHuman = 'awaiting-human',
    /**
     * The AI left this thread for a human to resolve, such as a merge guard holding the PR until
     * another one deploys, and nobody has answered yet.
     */
    LeftForHuman = 'left-for-human',
    NeedsViewerThumbsUp = 'needs-viewer-thumbs-up',
}

/** How each thread status counts toward the PR's open work. */
const threadStatusRoles: Readonly<
    Record<
        ThreadStatus,
        {
            isWork: boolean;
            awaitsViewerThumbsUp: boolean;
            awaitsHumanAnswer: boolean;
        }
    >
> = {
    [ThreadStatus.Actionable]: {
        isWork: true,
        awaitsViewerThumbsUp: false,
        awaitsHumanAnswer: false,
    },
    [ThreadStatus.HumanReplied]: {
        isWork: true,
        awaitsViewerThumbsUp: false,
        awaitsHumanAnswer: false,
    },
    [ThreadStatus.AwaitingHuman]: {
        isWork: false,
        awaitsViewerThumbsUp: false,
        awaitsHumanAnswer: true,
    },
    [ThreadStatus.LeftForHuman]: {
        isWork: false,
        awaitsViewerThumbsUp: false,
        awaitsHumanAnswer: true,
    },
    [ThreadStatus.NeedsViewerThumbsUp]: {
        isWork: false,
        awaitsViewerThumbsUp: true,
        awaitsHumanAnswer: false,
    },
};

export enum PrNeed {
    MergeConflict = 'merge conflict',
    Comments = 'comments',
    Tests = 'tests',
    ReRequestReview = 're-request review',
    MergeBlocked = 'merge blocked',
}

const supersedesChangeRequest: Readonly<Record<RawReviewState, boolean>> = {
    [RawReviewState.Approved]: true,
    [RawReviewState.ChangesRequested]: true,
    [RawReviewState.Commented]: false,
    [RawReviewState.Dismissed]: true,
    [RawReviewState.Pending]: false,
};

function toLogin(value: Readonly<{login: string}> | null | undefined) {
    return value?.login || '';
}

function isAiBody(body: string) {
    return body.startsWith('AI: ');
}

/**
 * Marks a file comment watch mode leaves for a human to read: why it re-requested a review, or what
 * it changed in the PR's title or description. Only a human resolves it, so it is never work for a
 * pass and never holds up the merge.
 */
export const reviewRequestNoteMarker = '<!-- watch-mode-review-request -->';

/**
 * Marks an `AI: ` reply that leaves its thread for a human to resolve, such as a merge guard
 * holding the PR until another one deploys. The thread waits on a human, as an assignee's thread
 * does after any `AI: ` reply, and still keeps watch mode from merging.
 */
export const leftForHumanMarker = '<!-- watch-mode-left-for-human -->';

/** Written by someone GitHub lists as having access to the repo, or by a trusted review bot. */
function isTrustedComment({
    comment,
    trustedBotLogins,
}: Readonly<{
    comment: Readonly<RawThreadComment>;
    trustedBotLogins: ReadonlyArray<string>;
}>) {
    return (
        collaboratorAssociations[comment.authorAssociation] ||
        isTrustedBot({
            author: comment.author,
            trustedBotLogins,
        })
    );
}

/** A collaborator writing as themselves, not through the AI. */
function isHumanComment(comment: Readonly<RawThreadComment>) {
    return (
        comment.author?.__typename === RawActorType.User &&
        collaboratorAssociations[comment.authorAssociation] &&
        !isAiBody(comment.body)
    );
}

function hasViewerThumbsUp(comment: Readonly<RawThreadComment>) {
    return !!comment.reactionGroups?.some((group) => {
        return group.content === GitHubReaction.ThumbsUp && group.viewerHasReacted;
    });
}

/**
 * Only comments from repo collaborators and trusted review bots can make a thread work, so a
 * stranger's comment on a public repo never steers the AI. Anything else waits for the viewer's 👍.
 * The latest `AI: ` reply hands a thread back when an assignee opened it, since only the assignee
 * resolves their own threads, or when it carries {@link leftForHumanMarker}: the thread waits on a
 * human until a collaborator replies after it. An assignee's own reply in a thread, whoever opened
 * it, also makes it work.
 */
export function classifyThread({
    thread,
    assignees,
    trustedBotLogins,
}: Readonly<{
    thread: Readonly<RawReviewThread>;
    assignees: ReadonlyArray<string>;
    trustedBotLogins: ReadonlyArray<string>;
}>) {
    const comments = thread.comments.nodes;
    const first = comments[0];
    /** Skips the per-comment login lookups when the PR has no assignees. */
    const hasAssignees = assignees.length > 0;
    const isAssigneeThread =
        hasAssignees &&
        !!first &&
        !isAiBody(first.body) &&
        assignees.includes(toLogin(first.author));
    /**
     * Walks back from the newest reply and stops at the AI's last reply, with no slice of the
     * comments.
     */
    let hasHumanReply = false;
    for (let replyIndex = comments.length - 1; replyIndex > 0; replyIndex--) {
        const reply = assertWrap.isDefined(comments[replyIndex]);
        if (
            isAiBody(reply.body) &&
            isTrustedComment({
                comment: reply,
                trustedBotLogins,
            })
        ) {
            const isLeftForHuman = reply.body.includes(leftForHumanMarker);
            if (hasHumanReply && (isAssigneeThread || isLeftForHuman)) {
                return ThreadStatus.HumanReplied;
            } else if (isLeftForHuman) {
                return ThreadStatus.LeftForHuman;
            } else if (isAssigneeThread) {
                return ThreadStatus.AwaitingHuman;
            } else {
                break;
            }
        }
        hasHumanReply ||= isHumanComment(reply);
    }
    if (
        (hasAssignees &&
            comments.some((comment) => {
                return isHumanComment(comment) && assignees.includes(toLogin(comment.author));
            })) ||
        (first &&
            (hasViewerThumbsUp(first) ||
                (isTrustedComment({
                    comment: first,
                    trustedBotLogins,
                }) &&
                    (isTrustedBot({
                        author: first.author,
                        trustedBotLogins,
                    }) ||
                        isAiBody(first.body) ||
                        first.body.includes('<!-- do-later-review-comment -->')))))
    ) {
        return ThreadStatus.Actionable;
    } else {
        return ThreadStatus.NeedsViewerThumbsUp;
    }
}

function checkName(statusCheck: Readonly<RawStatusCheck>) {
    return statusCheck.name || statusCheck.context || '';
}

/** Missing times sort last, so a run that has not started counts as the newest one. */
function checkStartedAt(statusCheck: Readonly<RawStatusCheck>) {
    return statusCheck.startedAt || statusCheck.createdAt || '9999';
}

/**
 * A `CheckRun` reports `conclusion` and a `StatusContext` reports `state`. A cancelled run is
 * usually one a newer run superseded and has nothing for a pass to fix; when it does block the
 * merge, the PR reads as merge blocked instead.
 */
function isFailed(statusCheck: Readonly<RawStatusCheck>) {
    const result = statusCheck.conclusion || statusCheck.state;
    return !!result && result !== RawCheckResult.Cancelled && failedCheckResults[result];
}

function isStatusRunning(status: RawStatusCheck['status']) {
    return !!status && runningCheckStatuses[status];
}

function isRunning(statusCheck: Readonly<RawStatusCheck>) {
    return (
        isStatusRunning(statusCheck.status) ||
        (statusCheck.conclusion || statusCheck.state) === RawCheckResult.Pending
    );
}

/** Counts the latest check attempts and uses running jobs to identify stale failures. */
function summarizeCheckRollup(rollup: ReadonlyArray<Readonly<RawStatusCheck>>) {
    const runIdsByUrl = new Map<string, number | false>();
    function workflowRunId({detailsUrl}: Readonly<RawStatusCheck>) {
        if (!detailsUrl) {
            return undefined;
        }
        const cached = runIdsByUrl.get(detailsUrl);
        if (cached != undefined) {
            return cached === false ? undefined : cached;
        }
        const runIdText = /\/actions\/runs\/(\d+)/.exec(detailsUrl)?.[1];
        const runId = runIdText ? Number(runIdText) : undefined;
        runIdsByUrl.set(detailsUrl, runId ?? false);
        return runId;
    }

    /**
     * A newer workflow run's job can start before an older run's job does, which made a stale pass
     * look like the latest run while GitHub blocked the merge on the newer failure. GitHub hands
     * out run ids in creation order, so those decide. A re-run attempt keeps its run id, so start
     * time breaks ties between attempts of the same job.
     */
    function isNewerCheck({
        statusCheck,
        than,
    }: Readonly<{
        statusCheck: Readonly<RawStatusCheck>;
        than: Readonly<RawStatusCheck>;
    }>) {
        const runId = workflowRunId(statusCheck);
        const otherRunId = workflowRunId(than);
        if (runId != undefined && otherRunId != undefined) {
            if (runId !== otherRunId) {
                return runId > otherRunId;
            } else if (checkName(statusCheck) !== checkName(than)) {
                return false;
            }
        }
        return checkStartedAt(statusCheck) > checkStartedAt(than);
    }

    function indexRunningChecks(runningChecks: ReadonlyArray<Readonly<RawStatusCheck>>) {
        const latestByName = new Map<string, Readonly<RawStatusCheck>>();
        let highestRunId = -Infinity;
        let latestStart = '';
        let latestStartWithoutRunId = '';
        runningChecks.forEach((statusCheck) => {
            const startedAt = checkStartedAt(statusCheck);
            latestStart = startedAt > latestStart ? startedAt : latestStart;
            const runId = workflowRunId(statusCheck);
            if (runId == undefined) {
                latestStartWithoutRunId =
                    startedAt > latestStartWithoutRunId ? startedAt : latestStartWithoutRunId;
                return;
            }
            highestRunId = Math.max(highestRunId, runId);
            const name = checkName(statusCheck);
            const latest = latestByName.get(name);
            if (
                !latest ||
                isNewerCheck({
                    statusCheck,
                    than: latest,
                })
            ) {
                latestByName.set(name, statusCheck);
            }
        });
        return function hasNewerRunningCheck(failed: Readonly<RawStatusCheck>) {
            const runId = workflowRunId(failed);
            const startedAt = checkStartedAt(failed);
            if (runId == undefined) {
                return latestStart > startedAt;
            } else if (highestRunId > runId || latestStartWithoutRunId > startedAt) {
                return true;
            }
            const latest = latestByName.get(checkName(failed));
            return (
                !!latest &&
                isNewerCheck({
                    statusCheck: latest,
                    than: failed,
                })
            );
        };
    }

    const checksByWorkflow = new Map<
        string,
        {
            latestByName: Map<string, Readonly<RawStatusCheck>>;
            runningChecks: Readonly<RawStatusCheck>[];
        }
    >();
    rollup.forEach((statusCheck) => {
        const workflowName = statusCheck.workflowName || '';
        const name = checkName(statusCheck);
        const isRunningWorkflowJob = !!workflowName && isStatusRunning(statusCheck.status);
        if (!name && !isRunningWorkflowJob) {
            return;
        }
        let workflow = checksByWorkflow.get(workflowName);
        if (!workflow) {
            workflow = {
                latestByName: new Map(),
                runningChecks: [],
            };
            checksByWorkflow.set(workflowName, workflow);
        }
        if (isRunningWorkflowJob) {
            workflow.runningChecks.push(statusCheck);
        }
        if (!name) {
            return;
        }
        const latest = workflow.latestByName.get(name);
        if (
            !latest ||
            isNewerCheck({
                statusCheck,
                than: latest,
            })
        ) {
            workflow.latestByName.set(name, statusCheck);
        }
    });
    const failingCheckNames = new Set<string>();
    let pendingCount = 0;
    let gatingPendingCount = 0;
    let hasGatingFailure = false;
    for (const {latestByName, runningChecks} of checksByWorkflow.values()) {
        let hasNewerRunningCheck: ReturnType<typeof indexRunningChecks> | undefined;
        for (const [
            name,
            statusCheck,
        ] of latestByName) {
            const pending = isRunning(statusCheck) ? 1 : 0;
            if (gatingCheckNames.includes(name)) {
                gatingPendingCount += pending;
                hasGatingFailure ||= isFailed(statusCheck);
                continue;
            }
            pendingCount += pending;
            /**
             * A workflow run creates its later jobs only once earlier ones finish, so while a newer
             * run of the same workflow is still going, an older failure of a job it hasn't created
             * yet is stale.
             */
            if (isFailed(statusCheck)) {
                if (runningChecks.length) {
                    hasNewerRunningCheck ||= indexRunningChecks(runningChecks);
                    if (hasNewerRunningCheck(statusCheck)) {
                        continue;
                    }
                }
                failingCheckNames.add(name);
            }
        }
    }
    return {
        pendingCount,
        gatingPendingCount,
        hasGatingFailure,
        failingChecks: [...failingCheckNames].toSorted(),
    };
}

const emptyCheckRollup: ReadonlyArray<Readonly<RawStatusCheck>> = [];
const checkSummariesByRollup = new WeakMap<
    ReadonlyArray<Readonly<RawStatusCheck>>,
    ReturnType<typeof summarizeCheckRollup>
>();

export type PrCheck = ReturnType<typeof classifyPrCheck>;

export const watchPrWorkShape = defineShape({
    actionableThreadIds: [''],
    failingChecks: [''],
    /** A saved pass can have thread IDs without a snapshot of their replies. */
    actionableHumanReplyIds: nullableShape(['']),
});

function hasNewValue({
    current,
    previous,
}: Readonly<{
    current: ReadonlyArray<string>;
    previous: ReadonlyArray<string>;
}>) {
    if (!current.length || !previous.length) {
        return !!current.length;
    }
    const previousValues = new Set(previous);
    return current.some((value) => !previousValues.has(value));
}

export function hasNewPrWork({
    previous: {actionableThreadIds, failingChecks, actionableHumanReplyIds},
    current,
}: Readonly<{
    previous: Readonly<typeof watchPrWorkShape.runtimeType>;
    current: Readonly<PrCheck>;
}>) {
    return (
        hasNewValue({
            current: current.actionableThreadIds,
            previous: actionableThreadIds,
        }) ||
        hasNewValue({
            current: current.failingChecks,
            previous: failingChecks,
        }) ||
        (actionableHumanReplyIds != undefined &&
            hasNewValue({
                current: current.actionableHumanReplyIds,
                previous: actionableHumanReplyIds,
            }))
    );
}

/** Pure half of {@link fetchPrCheck}: everything `check-pr.sh` derives from GitHub's answers. */
export function classifyPrCheck({
    pr,
    threads,
    viewerLogin,
    checkedAt,
    trustedBotLogins,
}: Readonly<{
    pr: Readonly<
        Omit<RawPrView, 'statusCheckRollup'> & {
            statusCheckRollup?: Readonly<RawPrView['statusCheckRollup']> | undefined;
        }
    >;
    threads: ReadonlyArray<Readonly<RawReviewThread>>;
    viewerLogin: string;
    checkedAt: string;
    trustedBotLogins: ReadonlyArray<string>;
}>) {
    const assignees = filterMap(pr.assignees, toLogin, check.isTruthy);
    const authorLogin = toLogin(pr.author);
    const unresolvedThreads = [];
    const actionableThreadIds: string[] = [];
    const actionableHumanReplyIds: string[] = [];
    const openThreadAuthors = new Set<string>();
    let isAwaitingViewerThumbsUp = false;
    let isAwaitingHumanAnswer = false;
    let isAwaitingViewerThreadAnswer = false;
    for (const thread of threads) {
        if (thread.isResolved || thread.comments.nodes[0]?.body.includes(reviewRequestNoteMarker)) {
            continue;
        }
        const status = classifyThread({
            thread,
            assignees,
            trustedBotLogins,
        });
        const participants = new Set<string>();
        const humanReplyIds: string[] = [];
        thread.comments.nodes.forEach((comment, index) => {
            const login = toLogin(comment.author);
            if (login) {
                participants.add(login);
            }
            if (index > 0 && isHumanComment(comment)) {
                humanReplyIds.push(comment.id);
            }
        });
        const openedBy = toLogin(thread.comments.nodes[0]?.author) || 'unknown';
        unresolvedThreads.push({
            id: thread.id,
            status,
            openedBy,
            participants: [...participants],
            humanReplyIds,
        });

        const roles = threadStatusRoles[status];
        openThreadAuthors.add(openedBy);
        if (roles.isWork) {
            actionableThreadIds.push(thread.id);
            humanReplyIds.forEach((replyId) => {
                actionableHumanReplyIds.push(replyId);
            });
        }
        isAwaitingViewerThumbsUp ||= roles.awaitsViewerThumbsUp;
        if (roles.awaitsHumanAnswer) {
            isAwaitingHumanAnswer = true;
            isAwaitingViewerThreadAnswer ||= openedBy === viewerLogin;
        }
    }

    const rollup = pr.statusCheckRollup?.length ? pr.statusCheckRollup : emptyCheckRollup;
    const cachedCheckSummary = checkSummariesByRollup.get(rollup);
    const checkSummary = cachedCheckSummary || summarizeCheckRollup(rollup);
    if (!cachedCheckSummary) {
        checkSummariesByRollup.set(rollup, checkSummary);
    }
    const {pendingCount, gatingPendingCount, hasGatingFailure, failingChecks} = checkSummary;

    const mergeState = pr.mergeStateStatus || RawMergeState.Unknown;
    const mergeable = pr.mergeable || RawMergeable.Unknown;
    const reviewDecision = pr.reviewDecision || 'NONE';
    const requestedReviewers = filterMap(
        pr.reviewRequests,
        ({login, name, slug}) => login || name || slug || '',
        check.isTruthy,
    );
    /** The Set is only built once there are two or more requested reviewers. */
    let requestedReviewerNames: ReadonlySet<string> | undefined;
    function isReviewRequested(login: string) {
        if (requestedReviewers.length <= 1) {
            return requestedReviewers[0] === login;
        }
        requestedReviewerNames ||= new Set(requestedReviewers);
        return requestedReviewerNames.has(login);
    }
    const collaboratorLogins = new Set<string>();
    let latestReviewAt = '';
    const reviews = pr.latestReviews.map(({author, authorAssociation, state, submittedAt}) => {
        const login = toLogin(author);
        if (collaboratorAssociations[authorAssociation]) {
            collaboratorLogins.add(login);
            latestReviewAt = submittedAt > latestReviewAt ? submittedAt : latestReviewAt;
        }
        return {
            login,
            state,
        };
    });
    const changeRequestsByLogin = new Map<string, boolean>();
    /**
     * A changes-requested review whose threads are all resolved has been answered, so it belongs
     * back in the reviewer's queue whether or not a pass pushed anything for it.
     */
    let viewerVerdict: RawPrView['reviews'][number] | undefined;
    /**
     * A note or thread reply posted from the viewer's account through the AI files as a review by
     * the viewer, so it is left out here.
     */
    let viewerReviewedAt = '';
    pr.reviews.forEach((review) => {
        const login = toLogin(review.author);
        if (login && (supersedesChangeRequest[review.state] || !changeRequestsByLogin.has(login))) {
            changeRequestsByLogin.set(login, review.state === RawReviewState.ChangesRequested);
        }
        if (login !== viewerLogin) {
            return;
        } else if (
            review.state === RawReviewState.Approved ||
            review.state === RawReviewState.ChangesRequested
        ) {
            viewerVerdict = review;
        }
        if (
            review.submittedAt &&
            review.submittedAt > viewerReviewedAt &&
            !isAiBody(review.body || review.comments?.nodes[0]?.body || '')
        ) {
            viewerReviewedAt = review.submittedAt;
        }
    });
    const viewerRequestEvent = pr.reviewRequestEvents.findLast((event) => {
        return event.requestedReviewer?.login === viewerLogin;
    });
    /** Logins whose latest approval, change request, or dismissal is a change request. */
    const changesRequestedBy: string[] = [];
    /**
     * From `reviews` rather than `latestReviews`, where a later comment hides the change request,
     * such as a pass's reply posted from the viewer's account. The viewer is left out: GitHub drops
     * the viewer's request for their own review as soon as a pass posts another reply, so
     * `isViewerReReviewDue` hands that case to watch mode's owed-review requests instead.
     */
    const reReviewLogins: string[] = [];
    changeRequestsByLogin.forEach((isChangeRequested, login) => {
        if (!isChangeRequested) {
            return;
        }
        changesRequestedBy.push(login);
        if (
            collaboratorLogins.has(login) &&
            !openThreadAuthors.has(login) &&
            login !== authorLogin &&
            login !== viewerLogin &&
            !isReviewRequested(login)
        ) {
            reReviewLogins.push(login);
        }
    });
    const summaryOnlyReReviewLogins = reReviewLogins.length ? new Set(reReviewLogins) : undefined;
    if (summaryOnlyReReviewLogins) {
        for (const thread of threads) {
            summaryOnlyReReviewLogins.delete(toLogin(thread.comments.nodes[0]?.author));
            if (!summaryOnlyReReviewLogins.size) {
                break;
            }
        }
    }
    const isConflicted =
        mergeable === RawMergeable.Conflicting || mergeState === RawMergeState.Dirty;
    const baseNeeds = [
        isConflicted && PrNeed.MergeConflict,
        actionableThreadIds.length > 0 && PrNeed.Comments,
        failingChecks.length > 0 && PrNeed.Tests,
        reReviewLogins.length > 0 && PrNeed.ReRequestReview,
    ].filter(check.isTruthy);
    const isNothingOpen =
        !baseNeeds.length &&
        !pr.isDraft &&
        !unresolvedThreads.length &&
        !pendingCount &&
        (!pr.reviewDecision || pr.reviewDecision === RawReviewDecision.Approved);
    /**
     * GitHub still refusing the merge once every visible check passed, the gating checks finished,
     * and review is satisfied means something this check can't see is failing. A failed gate with a
     * review request still open is that reviewer not having approved yet: a human wait.
     */
    const isBlockedWithNothingOpen =
        isNothingOpen && !gatingPendingCount && mergeState === RawMergeState.Blocked;
    const isAwaitingRequestedReview =
        isBlockedWithNothingOpen && hasGatingFailure && requestedReviewers.length > 0;
    const needs = [
        ...baseNeeds,
        isBlockedWithNothingOpen && !isAwaitingRequestedReview && PrNeed.MergeBlocked,
    ].filter(check.isTruthy);
    const humanActivityAt = threads.reduce((latestAt, {comments}) => {
        return comments.nodes.reduce((latestCommentAt, comment) => {
            return comment.createdAt > latestCommentAt && isHumanComment(comment)
                ? comment.createdAt
                : latestCommentAt;
        }, latestAt);
    }, latestReviewAt);

    return {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        body: pr.body,
        state: pr.state,
        checkedAt,
        branch: pr.headRefName,
        baseBranch: pr.baseRefName,
        baseSha: pr.baseRefOid,
        headSha: pr.headRefOid,
        authorLogin,
        isDraft: pr.isDraft,
        assignees,
        reviewDecision,
        mergeState,
        mergeable,
        isConflicted,
        reviews,
        requestedReviewers,
        unresolvedThreads,
        actionableThreadIds,
        actionableHumanReplyIds,
        pendingCount,
        gatingPendingCount,
        /**
         * `failingChecks` belongs to the check summary cached per rollup, so each result gets its
         * own copy.
         */
        failingChecks: failingChecks.slice(),
        reReviewLogins,
        /** The `reReviewLogins` who opened no review thread, so left nothing that can be resolved. */
        summaryOnlyReReviewLogins: summaryOnlyReReviewLogins ? [...summaryOnlyReReviewLogins] : [],
        needs,
        isReadyToMerge: isNothingOpen && mergeableMergeStates[mergeState],
        isAwaitingRequestedReview,
        isAwaitingViewerReview: isAwaitingRequestedReview && isReviewRequested(viewerLogin),
        /** ISO time of the viewer's latest approval or change request, empty when there is none. */
        viewerVerdictAt: viewerVerdict?.submittedAt || '',
        /** The commit the viewer's latest approval or change request was on. */
        viewerVerdictSha: viewerVerdict?.commit?.oid || '',
        /** ISO time of the viewer's latest review written by the viewer, empty when there is none. */
        viewerReviewedAt,
        /**
         * The viewer's review is still requested, but GitHub no longer lists the request: any
         * review by the viewer clears it, including a note posted from the viewer's account through
         * the AI, and that leaves no removal event.
         */
        isViewerRequestDropped:
            viewerRequestEvent?.__typename === RawReviewRequestEventType.Requested &&
            viewerRequestEvent.createdAt > viewerReviewedAt &&
            !isReviewRequested(viewerLogin),
        changesRequestedBy,
        /**
         * Every thread from the viewer's change request is resolved, and the head has moved past
         * it.
         */
        isViewerReReviewDue:
            changeRequestsByLogin.get(viewerLogin) === true &&
            !openThreadAuthors.has(viewerLogin) &&
            viewerVerdict?.commit?.oid !== pr.headRefOid,
        /**
         * A pass answered a thread the viewer opened and handed it back to them, and the viewer
         * hasn't approved the head since.
         */
        isViewerThreadAnswerDue:
            isAwaitingViewerThreadAnswer &&
            !(
                viewerVerdict?.state === RawReviewState.Approved &&
                viewerVerdict.commit?.oid === pr.headRefOid
            ),
        isBlockedOnHuman: isAwaitingViewerThumbsUp || isAwaitingRequestedReview,
        /** A review thread waits on a human's answer or the viewer's 👍. */
        isAwaitingThreadAnswer: isAwaitingViewerThumbsUp || isAwaitingHumanAnswer,
        /** ISO time of the latest collaborator review or comment, empty when there is none. */
        humanActivityAt,
    };
}

/** The same report `check-pr.sh` prints, which is what the AI's pass instructions describe. */
export function formatPrCheck(prCheck: Readonly<PrCheck>) {
    return [
        `pr: ${prCheck.number}`,
        `state: ${prCheck.state}`,
        `checked at: ${prCheck.checkedAt}`,
        `url: ${prCheck.url}`,
        `branch: ${prCheck.branch}`,
        `head sha: ${prCheck.headSha}`,
        `draft: ${prCheck.isDraft ? 'yes' : 'no'}`,
        `assignees: ${prCheck.assignees.join(',')}`,
        `review decision: ${prCheck.reviewDecision}`,
        `merge state: ${prCheck.mergeState}`,
        `mergeable: ${prCheck.mergeable}`,
        `merge conflict: ${prCheck.isConflicted ? 'yes' : 'no'}`,
        ...prCheck.reviews.map((review) => `review: ${review.login} ${review.state}`),
        ...prCheck.requestedReviewers.map((login) => `review requested: ${login}`),
        `unresolved threads: ${prCheck.unresolvedThreads.length}`,
        `actionable threads: ${prCheck.actionableThreadIds.length}`,
        ...prCheck.unresolvedThreads.map((thread) => {
            return [
                `unresolved thread: ${thread.id} ${thread.status}`,
                `opened by ${thread.openedBy}`,
                `participants: ${thread.participants.join(',')}`,
            ].join(', ');
        }),
        `pending checks: ${prCheck.pendingCount}`,
        `pending gating checks: ${prCheck.gatingPendingCount}`,
        `failing checks: ${prCheck.failingChecks.length}`,
        ...prCheck.failingChecks.map((name) => `failing check: ${name}`),
        ...prCheck.needs.map((need) => `needs: ${need}`),
        `ready to merge: ${prCheck.isReadyToMerge ? 'yes' : 'no'}`,
        `blocked on human feedback: ${prCheck.isBlockedOnHuman ? 'yes' : 'no'}`,
    ].join('\n');
}

const checkContextFields = [
    'totalCount',
    'pageInfo { hasNextPage endCursor }',
    'nodes {',
    '  ... on CheckRun { name conclusion status startedAt detailsUrl checkSuite { workflowRun { workflow { name } } } }',
    '  ... on StatusContext { context state createdAt }',
    '}',
].join('\n');

/**
 * Everything one watch mode check reads about the branch's PR, in one request. Each connection
 * holds at most one page, so a PR past that many reviews or threads is read only in part. Watch
 * loads check history and review threads only for open PRs.
 */
const watchedPrQuery = [
    'query($owner: String!, $repo: String!, $branch: String!) {',
    '  viewer { login }',
    '  repository(owner: $owner, name: $repo) {',
    '    open: pullRequests(headRefName: $branch, states: [OPEN], first: 3, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...WatchedPr ...WatchedOpenPr } }',
    '    closed: pullRequests(headRefName: $branch, states: [MERGED, CLOSED], first: 3, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...WatchedPr } }',
    '  }',
    '}',
    'fragment WatchedPr on PullRequest {',
    '  number url title body headRefName headRefOid baseRefName baseRef { target { oid } } isDraft state reviewDecision mergeStateStatus mergeable',
    `  ${prStatusFields}`,
    '  headRepository { nameWithOwner }',
    '  author { __typename login }',
    '  assignees(first: 100) { nodes { login } }',
    '  latestReviews(first: 100) { nodes { author { login } authorAssociation state submittedAt } }',
    '  reviews(last: 100) { nodes { author { login } state submittedAt commit { oid } body comments(first: 1) { nodes { body } } } }',
    '  reviewRequestEvents: timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]) { nodes { __typename ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } ... on ReviewRequestRemovedEvent { createdAt requestedReviewer { ... on User { login } } } } }',
    '  reviewRequests(first: 100) { totalCount nodes { requestedReviewer { ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { name slug } } } }',
    '}',
    'fragment WatchedOpenPr on PullRequest {',
    `  commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100) { ${checkContextFields} } } checkSuites(first: 100) { nodes { status checkRuns { totalCount } workflowRun { url workflow { name } } } } } } }`,
    '  reviewThreads(first: 100) {',
    '    nodes {',
    '      id isResolved',
    '      comments(first: 100) { nodes { id author { __typename login } authorAssociation body createdAt reactionGroups { content viewerHasReacted } } }',
    '    }',
    '  }',
    '}',
].join('\n');

const moreCheckContextsQuery = [
    'query($owner: String!, $repo: String!, $sha: GitObjectID!, $after: String!) {',
    '  repository(owner: $owner, name: $repo) {',
    `    object(oid: $sha) { ... on Commit { statusCheckRollup { contexts(first: 100, after: $after) { ${checkContextFields} } } } }`,
    '  }',
    '}',
].join('\n');

/**
 * The full rollup starting with `page`. A rerun adds entries rather than replacing them, so a busy
 * PR can pass one page, and a check missing from the rollup would read as not failing.
 */
async function fetchCheckContexts({
    owner,
    repoName,
    sha,
    page,
}: Readonly<{
    owner: string;
    repoName: string;
    sha: string;
    page: Readonly<typeof rawCheckContextPageShape.runtimeType>;
}>) {
    const seenCursors = new Set<string>();
    const checks = page.nodes.map(toStatusCheck);
    let pageInfo = page.pageInfo;
    while (pageInfo.hasNextPage) {
        const cursor = pageInfo.endCursor;
        if (!cursor || seenCursors.has(cursor)) {
            throw new Error(
                'The GitHub cursor for the next page of PR checks is missing or repeated.',
            );
        }
        const nextPage = assertWrapValidShape(
            await runGraphql(moreCheckContextsQuery, {
                owner,
                repo: repoName,
                sha,
                after: cursor,
            }),
            moreCheckContextsResponseShape,
        ).repository?.object?.statusCheckRollup?.contexts;
        if (!nextPage) {
            throw new Error('GitHub response is missing the next page of PR checks.');
        }
        seenCursors.add(cursor);
        pageInfo = nextPage.pageInfo;
        nextPage.nodes.forEach((node) => {
            checks.push(toStatusCheck(node));
        });
    }
    return checks;
}

function toStatusCheck({
    name,
    context,
    checkSuite,
    status,
    conclusion,
    state,
    startedAt,
    createdAt,
    detailsUrl,
}: Readonly<typeof rawCheckContextShape.runtimeType>) {
    return {
        name: name || '',
        context: context || '',
        workflowName: checkSuite?.workflowRun?.workflow.name || '',
        status: status || '',
        conclusion: conclusion || '',
        state: state || '',
        startedAt: startedAt || '',
        createdAt: createdAt || '',
        detailsUrl: detailsUrl || '',
    } satisfies RawStatusCheck;
}

const pendingCheckContextReads = new Map<string, Promise<ReadonlyArray<RawStatusCheck>>>();
const checkContextPageHashes = new WeakMap<
    Parameters<typeof fetchCheckContexts>[0]['page'],
    string
>();
const singlePageCheckContexts = new WeakMap<
    Parameters<typeof fetchCheckContexts>[0]['page'],
    ReadonlyArray<RawStatusCheck>
>();

function readCheckContexts({
    state,
    ...params
}: Readonly<Parameters<typeof fetchCheckContexts>[0] & {state: RawCheckResult}>) {
    if (!params.page.pageInfo.hasNextPage) {
        return getOrSetFromMap(singlePageCheckContexts, params.page, () => {
            return params.page.nodes.map(toStatusCheck);
        });
    }
    const pageHash = getOrSetFromMap(checkContextPageHashes, params.page, () => {
        return createHash('sha256').update(JSON.stringify(params.page)).digest('hex');
    });
    const key = JSON.stringify([
        `${params.owner}/${params.repoName}`.toLowerCase(),
        params.sha,
        state,
        pageHash,
    ]);
    const pending = pendingCheckContextReads.get(key);
    if (pending) {
        return pending;
    }
    const fetching = fetchCheckContexts(params);
    pendingCheckContextReads.set(key, fetching);
    function clearPendingRead() {
        pendingCheckContextReads.delete(key);
    }
    void fetching.then(clearPendingRead, clearPendingRead);
    return fetching;
}

/**
 * Rollup states that stay put until a check reruns. A rerun adds a context, and the rollup still
 * counts the superseded failed runs, so it can stay `FAILURE` after the rerun passes. Only the
 * context count shows the rerun.
 */
const finishedRollupStates: ReadonlyArray<RawCheckResult> = [
    RawCheckResult.Success,
    RawCheckResult.Failure,
    RawCheckResult.Error,
];

/**
 * Each branch's last complete rollup, by `owner/repo>branch`. A finished rollup can reuse its
 * cached checks while the head commit and first page still match.
 */
const checkContextCache = new Map<
    string,
    {
        sha: string;
        state: RawCheckResult;
        firstPage: Readonly<typeof rawCheckContextPageShape.runtimeType>;
        contexts: ReadonlyArray<RawStatusCheck>;
    }
>();

const branchChangeNodeShape = defineShape({
    number: 0,
    headRepository: nullableShape({
        nameWithOwner: '',
    }),
    updatedAt: '',
    headRefOid: '',
    mergeStateStatus: '',
    reviewDecision: nullableShape(''),
    headRef: nullableShape({
        target: nullableShape(
            partialShape({
                statusCheckRollup: nullableShape({
                    state: '',
                    /** A rerun adds a context without always changing `state`. */
                    contexts: {
                        totalCount: 0,
                    },
                }),
            }),
        ),
    }),
    reviewThreads: {
        nodes: [
            {
                isResolved: false,
            },
        ],
    },
});

const branchChangeResponseShape = defineShape({
    /** Keyed by the query's `branch<index>` aliases. */
    repository: nullableShape(
        recordShape({
            keys: '',
            values: {
                nodes: [
                    branchChangeNodeShape,
                ],
            },
        }),
    ),
});

const branchChangeQueriesBySize = new Map<number, string>();

/**
 * One aliased `pullRequests`, `branch<index>`, per branch, so watched branches of a repo share
 * calls. `headRef` rather than `commits(last: 1)`, which is a nested list and costs more.
 */
function readBranchChangeQuery(branchCount: number) {
    const cached = branchChangeQueriesBySize.get(branchCount);
    if (cached) {
        return cached;
    }
    const aliases = createArray(branchCount, (index) => `branch${index}`);
    const query = [
        `query($owner: String!, $repo: String!, ${aliases
            .map((alias) => `$${alias}: String!`)
            .join(', ')}) {`,
        '  repository(owner: $owner, name: $repo) {',
        ...aliases.map((alias) => {
            return [
                `    ${alias}: pullRequests(headRefName: $${alias}, states: [OPEN], first: 3, orderBy: {field: CREATED_AT, direction: DESC}) {`,
                '      nodes { number headRepository { nameWithOwner } updatedAt headRefOid mergeStateStatus reviewDecision headRef { target { ... on Commit { statusCheckRollup { state contexts { totalCount } } } } } reviewThreads(first: 100) { nodes { isResolved } } }',
                '    }',
            ].join('\n');
        }),
        '  }',
        '}',
    ].join('\n');
    branchChangeQueriesBySize.set(branchCount, query);
    return query;
}

/**
 * A key per branch that changes whenever the branch's open PR does in a way a watch check reads,
 * empty for a branch with no open PR.
 */
export function toBranchChangeKeys({
    branches,
    fullRepoName,
    repository,
}: Readonly<{
    branches: ReadonlyArray<string>;
    /** `owner/repo`, so a fork's PR from a same-named branch is skipped. */
    fullRepoName: string;
    repository: Readonly<typeof branchChangeResponseShape.runtimeType>['repository'];
}>) {
    return branches.map((_branch, index) => {
        const pr = findOwnPr(repository?.[`branch${index}`]?.nodes || [], fullRepoName);
        return pr ? createHash('sha256').update(JSON.stringify(pr)).digest('hex') : '';
    });
}

type BranchChangeBatch = {
    branchIndexes: ReadonlyMap<string, number> | undefined;
    startedAt: number;
    fetching: Promise<ReadonlyArray<string>>;
};

const branchChangeBatchWindow: AnyDuration = {
    milliseconds: 250,
};

/**
 * Each repo's batched change check, by `owner/repo`, with when each branch last asked for it so a
 * branch no longer watched drops out of the batch.
 */
const branchChangeCache = new Map<
    string,
    {
        requestedAt: Map<string, number>;
        batch: BranchChangeBatch | undefined;
    }
>();

async function fetchBranchChangeKeys({
    owner,
    repoName,
    branches,
}: Readonly<{
    owner: string;
    repoName: string;
    branches: ReadonlyArray<string>;
}>) {
    /**
     * GitHub answers HTTP 502 once a query runs past its ten second limit, which one call for
     * dozens of branches often does, and each failed call sends every branch to a full check.
     */
    const keyChunks = await Promise.all(
        chunkArray(branches, {
            chunkSize: 10,
        }).map(async (chunk) => {
            return toBranchChangeKeys({
                branches: chunk,
                fullRepoName: `${owner}/${repoName}`,
                repository: assertWrapValidShape(
                    await runGraphql(readBranchChangeQuery(chunk.length), {
                        owner,
                        repo: repoName,
                        ...typedObjectFromEntries(
                            chunk.map((branch, index) => {
                                return [
                                    `branch${index}`,
                                    branch,
                                ];
                            }),
                        ),
                    }),
                    branchChangeResponseShape,
                ).repository,
            });
        }),
    );
    return keyChunks.flat();
}

/**
 * The {@link toBranchChangeKeys} key of `branch`, from calls shared with every branch of the same
 * repo checked recently. An empty result prompts a full PR check. Rate limits reject so Watch can
 * pause before making another request.
 */
export async function readBranchChangeKey({
    owner,
    repoName,
    branch,
}: Readonly<{
    owner: string;
    repoName: string;
    branch: string;
}>) {
    const repoKey = `${owner}/${repoName}`.toLowerCase();
    const now = Date.now();
    const cached = branchChangeCache.get(repoKey);
    const requestedAt = cached?.requestedAt || new Map<string, number>();
    requestedAt.set(branch, now);
    const batch: BranchChangeBatch =
        cached?.batch &&
        (!cached.batch.branchIndexes || cached.batch.branchIndexes.has(branch)) &&
        now - cached.batch.startedAt <
            convertDuration(
                {
                    minutes: 5,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds
            ? cached.batch
            : {
                  branchIndexes: undefined,
                  startedAt: now,
                  fetching: wait(branchChangeBatchWindow).then(async () => {
                      const requestedSince =
                          now -
                          convertDuration(
                              {
                                  minutes: 15,
                              },
                              {
                                  milliseconds: true,
                              },
                          ).milliseconds;
                      const branches: string[] = [];
                      const branchIndexes = new Map<string, number>();
                      requestedAt.forEach((at, requestedBranch) => {
                          if (at <= requestedSince) {
                              requestedAt.delete(requestedBranch);
                          } else {
                              branchIndexes.set(requestedBranch, branches.length);
                              branches.push(requestedBranch);
                          }
                      });
                      batch.branchIndexes = branchIndexes;
                      return await fetchBranchChangeKeys({
                          owner,
                          repoName,
                          branches,
                      });
                  }),
              };
    if (batch !== cached?.batch) {
        branchChangeCache.set(repoKey, {
            requestedAt,
            batch,
        });
    }
    try {
        return (await batch.fetching)[batch.branchIndexes?.get(branch) ?? -1] || '';
    } catch (error) {
        const current = branchChangeCache.get(repoKey);
        if (current?.batch === batch) {
            branchChangeCache.set(repoKey, {
                ...current,
                batch: undefined,
            });
        }
        if (isGitHubRateLimitError(error)) {
            throw error;
        }
        return '';
    }
}

/** Runs `gh` in `folder`, so commands that default to the current branch's PR find it. */
export async function runGhIn(
    folder: string,
    args: ReadonlyArray<string>,
    shouldStart?: (() => boolean) | undefined,
) {
    return (
        await runGhCommand({
            args,
            cwd: folder,
            shouldStart,
        })
    ).stdout;
}

type RawCheckSuite = {
    status: RawCheckStatus;
    checkRuns: {
        totalCount: number;
    };
    workflowRun?: {url: string; workflow: {name: string}} | null | undefined;
};

/** The suites of workflow runs that are queued without any job, as pending checks. */
export function findQueuedSuiteChecks(suites: ReadonlyArray<Readonly<RawCheckSuite>>) {
    return filterMap(
        suites,
        ({status, checkRuns, workflowRun}): RawStatusCheck | undefined => {
            return workflowRun && !checkRuns.totalCount && isStatusRunning(status)
                ? {
                      name: workflowRun.workflow.name,
                      workflowName: workflowRun.workflow.name,
                      status,
                      detailsUrl: workflowRun.url,
                  }
                : undefined;
        },
        check.isDefined,
    );
}

const pendingWatchedPrReads = new Map<
    string,
    Readonly<{
        checkedAt: string;
        response: Promise<typeof watchedPrResponseShape.runtimeType>;
    }>
>();

/** The current GitHub login and the PR of `branch`. `prCheck` is undefined when there is no PR. */
export async function fetchPrCheck({
    folder,
    owner,
    repoName,
    branch,
}: Readonly<{
    folder: string;
    owner: string;
    repoName: string;
    branch: string;
}>) {
    const fullRepoName = `${owner}/${repoName}`;
    const branchKey = `${fullRepoName.toLowerCase()}>${branch}`;
    const pending = pendingWatchedPrReads.get(branchKey);
    const read = pending || {
        checkedAt: toUtcIsoString(getNowInUtcTimezone()),
        response: runGraphql(watchedPrQuery, {
            owner,
            repo: repoName,
            branch,
        })
            .then((response) => assertWrapValidShape(response, watchedPrResponseShape))
            .finally(() => {
                pendingWatchedPrReads.delete(branchKey);
            }),
    };
    if (!pending) {
        pendingWatchedPrReads.set(branchKey, read);
    }
    const {repository, viewer} = await read.response;
    if (!viewer.login) {
        throw new Error('GitHub did not return the current account login.');
    }
    /** A branch reused for a new PR keeps its closed ones, so the open one wins. */
    const openPr = findOwnPr(repository?.open.nodes || [], fullRepoName);
    const closedPr = openPr ? undefined : findOwnPr(repository?.closed.nodes || [], fullRepoName);
    const pr =
        openPr ||
        (closedPr && {
            ...closedPr,
            commits: {
                nodes: [],
            },
            reviewThreads: {
                nodes: [],
            },
        });
    if (!pr) {
        return {
            viewerLogin: viewer.login,
            prCheck: undefined,
        };
    }
    await shareFolderPrStatus({
        folder,
        slug: {
            owner,
            name: repoName,
        },
        pr,
    });
    /** Watch stops for closed and merged PRs regardless of their check results. */
    const headCommit = pr.state === RawPrState.Open ? pr.commits.nodes[0]?.commit : undefined;
    const cachedCheckContexts = checkContextCache.get(branchKey);
    const checkContexts = headCommit?.statusCheckRollup
        ? headCommit.statusCheckRollup.contexts.pageInfo.hasNextPage &&
          cachedCheckContexts?.sha === headCommit.oid &&
          cachedCheckContexts.state === headCommit.statusCheckRollup.state &&
          check.deepEquals(cachedCheckContexts.firstPage, headCommit.statusCheckRollup.contexts)
            ? cachedCheckContexts.contexts
            : await readCheckContexts({
                  owner,
                  repoName,
                  sha: headCommit.oid,
                  state: headCommit.statusCheckRollup.state,
                  page: headCommit.statusCheckRollup.contexts,
              })
        : [];
    if (headCommit?.statusCheckRollup && checkContexts !== cachedCheckContexts?.contexts) {
        /**
         * A `FAILURE` rollup holds while other checks still run, and their finishing changes
         * neither the state nor the count.
         */
        if (
            headCommit.statusCheckRollup.contexts.pageInfo.hasNextPage &&
            finishedRollupStates.includes(headCommit.statusCheckRollup.state) &&
            !checkContexts.some(({status, state}) => {
                return isStatusRunning(status) || state === RawCheckResult.Pending;
            })
        ) {
            checkContextCache.set(branchKey, {
                sha: headCommit.oid,
                state: headCommit.statusCheckRollup.state,
                firstPage: headCommit.statusCheckRollup.contexts,
                contexts: checkContexts,
            });
        } else if (
            cachedCheckContexts &&
            checkContextCache.get(branchKey) === cachedCheckContexts
        ) {
            checkContextCache.delete(branchKey);
        }
    }
    const [
        settings,
        folderSettings,
    ] = await Promise.all([
        readReviewHost().loadSettings(),
        readReviewHost().loadFolderSettings(folder),
    ]);
    /**
     * A rerun can sit queued for days without creating a job, which leaves it out of the rollup, so
     * it counts as pending here until the stuck-checks pass clears it. Apps other than Actions
     * leave suites with no run queued forever, so only workflow runs count.
     */
    const queuedSuiteChecks = findQueuedSuiteChecks(headCommit?.checkSuites.nodes || []);
    const statusCheckRollup = queuedSuiteChecks.length
        ? [
              ...checkContexts,
              ...queuedSuiteChecks,
          ]
        : checkContexts;
    const prCheck = classifyPrCheck({
        pr: {
            ...pr,
            /**
             * In the `app/<login>` form `gh pr view` prints for a bot, which no review author's
             * login matches.
             */
            author: pr.author && {
                login:
                    pr.author.__typename === RawActorType.Bot
                        ? `app/${pr.author.login}`
                        : pr.author.login,
            },
            baseRefOid: pr.baseRef?.target?.oid || '',
            assignees: pr.assignees.nodes,
            latestReviews: pr.latestReviews.nodes,
            reviews: pr.reviews.nodes,
            reviewRequestEvents: pr.reviewRequestEvents.nodes,
            reviewRequests: filterMap(
                pr.reviewRequests.nodes,
                ({requestedReviewer}) => requestedReviewer,
                check.isTruthy,
            ),
            statusCheckRollup,
        },
        threads: pr.reviewThreads.nodes,
        viewerLogin: viewer.login,
        checkedAt: read.checkedAt,
        trustedBotLogins: [
            ...settings.forges[ForgeType.Github].trustedBotLogins,
            ...folderSettings.flatMap(({forges}) => {
                return forges?.[ForgeType.Github]?.trustedBotLogins || [];
            }),
        ],
    });
    return {
        viewerLogin: viewer.login,
        prCheck,
    };
}
