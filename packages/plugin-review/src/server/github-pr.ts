// cspell:words hooray reactable unresolve

import {
    checkContextFields,
    checkResultStates,
    GitHubCheckState,
    GitHubCommentTarget,
    gitHubPrShape,
    GitHubPrState,
    GitHubReaction,
    GitHubReviewState,
    openPrNodeShape,
    PrStatus,
    rawCheckContextPageShape,
    RawCheckContextType,
    RawCheckResult,
    RawCheckStatus,
    RawPrState,
    RawReviewState,
    summarizeAwaitedReviewers,
    toOpenPrStatus,
    type GitHubPr,
    type OpenPrNode,
} from '@agent-storm/common';
import {type PluginServerHost, type RepoSlug} from '@agent-storm/core/server';
import {check} from '@augment-vir/assert';
import {
    chunkArray,
    DeferredPromise,
    extractErrorMessage,
    filterMap,
    getObjectTypedEntries,
    HttpStatus,
    wrapInTry,
    type SelectFrom,
} from '@augment-vir/common';
import {
    extractCommandStderr,
    looksRateLimited,
    normalizePath,
    readGhHttpStatus,
    runGh,
    splitGhResponseHeaders,
} from 'agent-storm-util';
import {convertDuration, type AnyDuration} from 'date-vir';
import {
    assertWrapValidShape,
    defineShape,
    enumShape,
    exactShape,
    nullableShape,
    optionalShape,
    parseJsonWithShape,
    unionShape,
    unknownShape,
} from 'object-shape-tester';
import {createPrCacheFile} from './pr-cache-file.js';
import {readReviewHost} from './review-host.js';

/**
 * Per-connection caps on the one PR query. Each `first:` multiplies into GitHub's GraphQL cost
 * calculation, so these are sized to cover a realistically large review (fifty inline threads,
 * fifty conversation comments) without paying for the pathological case. A PR past these limits
 * shows its first N and the "Open on GitHub" link handles the rest.
 */
const maxThreads = 50;
const maxThreadComments = 20;
const maxConversationComments = 50;
const maxReviews = 20;

/**
 * What {@link toOpenPrStatus} reads beyond the fields a PR query here asks for anyway, so a fetched
 * PR can be shared with the sidebar through {@link shareFolderPrStatus}.
 */
export const prStatusFields =
    'viewerDidAuthor viewerLatestReviewRequest { id } latestOpinionatedReviews(first: 20) { nodes { state viewerDidAuthor author { login } } }';

/** The fields {@link prStatusFields} asks for. */
export const rawPrStatusFields = {
    viewerDidAuthor: false,
    viewerLatestReviewRequest: nullableShape({
        id: '',
    }),
    latestOpinionatedReviews: {
        nodes: [
            {
                state: '',
                viewerDidAuthor: false,
                author: nullableShape({
                    login: '',
                }),
            },
        ],
    },
};

/** Ten names is as many as github.com lists in a reaction's hover text before "and N more". */
const reactionGroupFields =
    'reactionGroups { content viewerHasReacted reactors(first: 10) { totalCount nodes { ... on Actor { login } } } }';

/** The fields {@link rawReviewShape} validates. */
export const reviewFields = 'id state body bodyHTML createdAt url author { login avatarUrl }';

export const commentFields = [
    'id',
    'body',
    'bodyHTML',
    'createdAt',
    'url',
    'author { login avatarUrl }',
    'viewerDidAuthor viewerCanUpdate',
].join(' ');

/**
 * Every individual CI entry on the head commit, not just the rollup verdict — the pane lists them
 * the way github.com's merge box does, so a red rollup says _which_ job failed. `contexts` is a
 * union: Actions jobs are `CheckRun` (with a `conclusion` once finished) and third-party statuses
 * are `StatusContext` (with a `state`).
 */
const maxCheckRuns = 100;

const statusCheckRollupFields = [
    'statusCheckRollup {',
    '  state',
    `  contexts(first: ${maxCheckRuns}) {`,
    '    pageInfo { hasNextPage }',
    '    nodes {',
    '      __typename',
    '      ... on CheckRun { name conclusion status startedAt detailsUrl checkSuite { workflowRun { workflow { name } } } }',
    '      ... on StatusContext { context state createdAt targetUrl description }',
    '    }',
    '  }',
    '}',
].join('\n');

/**
 * A requested reviewer is a `User`, a `Bot`, a `Mannequin`, or a `Team`; only `Team` is named
 * rather than logged in.
 */
export const reviewRequestFields =
    'requestedReviewer { __typename ... on User { login avatarUrl } ... on Bot { login avatarUrl } ... on Mannequin { login avatarUrl } ... on Team { name avatarUrl } }';

/**
 * The open PR is asked for separately because closing a branch's old PR after opening its
 * replacement makes the closed one the most recently updated.
 */
const prQuery = [
    'query($owner: String!, $name: String!, $branch: String!) {',
    '  repository(owner: $owner, name: $name) {',
    '    nameWithOwner',
    '    open: pullRequests(headRefName: $branch, states: [OPEN], first: 3, orderBy: {field: UPDATED_AT, direction: DESC}) {',
    '      nodes { ...PrFields }',
    '    }',
    '    latest: pullRequests(headRefName: $branch, states: [OPEN, MERGED, CLOSED], first: 3, orderBy: {field: UPDATED_AT, direction: DESC}) {',
    '      nodes { ...PrFields }',
    '    }',
    '  }',
    '}',
    'fragment PrFields on PullRequest {',
    '  id number url title titleHTML body bodyHTML state isDraft baseRefName headRefName createdAt mergeStateStatus reviewDecision',
    `  ${prStatusFields}`,
    '  author { login avatarUrl }',
    '  baseRepository { name owner { login } }',
    '  headRepository { nameWithOwner }',
    `  commits(last: 1) { nodes { commit { ${statusCheckRollupFields} } } }`,
    `  latestReviews(first: ${maxReviews}) { nodes { ${reviewFields} } }`,
    `  reviewRequests(first: ${maxReviews}) { totalCount nodes { ${reviewRequestFields} } }`,
    `  reviewThreads(first: ${maxThreads}) {`,
    '    nodes {',
    '      id path line isResolved isOutdated viewerCanResolve viewerCanUnresolve',
    `      comments(first: ${maxThreadComments}) { nodes { ${commentFields} diffHunk } }`,
    '    }',
    '  }',
    `  comments(first: ${maxConversationComments}) { nodes { ${commentFields} } }`,
    '}',
].join('\n');

const replyMutation = [
    'mutation($subjectId: ID!, $body: String!) {',
    '  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $subjectId, body: $body}) {',
    '    comment { id }',
    '  }',
    '}',
].join('\n');

const conversationCommentMutation = [
    'mutation($subjectId: ID!, $body: String!) {',
    '  addComment(input: {subjectId: $subjectId, body: $body}) { clientMutationId }',
    '}',
].join('\n');

const commentMutations: Readonly<Record<GitHubCommentTarget, string>> = {
    [GitHubCommentTarget.Thread]: replyMutation,
    [GitHubCommentTarget.Conversation]: conversationCommentMutation,
};

const addReactionMutation = [
    'mutation($subjectId: ID!, $content: ReactionContent!) {',
    '  addReaction(input: {subjectId: $subjectId, content: $content}) { clientMutationId }',
    '}',
].join('\n');

const removeReactionMutation = [
    'mutation($subjectId: ID!, $content: ReactionContent!) {',
    '  removeReaction(input: {subjectId: $subjectId, content: $content}) { clientMutationId }',
    '}',
].join('\n');

const editThreadCommentMutation = [
    'mutation($commentId: ID!, $body: String!) {',
    '  updatePullRequestReviewComment(input: {pullRequestReviewCommentId: $commentId, body: $body}) {',
    '    pullRequestReviewComment { id }',
    '  }',
    '}',
].join('\n');

/**
 * What the thread mutations return: the thread's PR with every field its ring status is computed
 * from, so resolving a thread updates the ring without another request.
 */
const threadPrStatusFields = [
    'thread { pullRequest {',
    `  url state headRefName baseRefName mergeStateStatus reviewDecision body author { login } ${prStatusFields}`,
    '  baseRepository { name owner { login } }',
    `  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { ${checkContextFields} } } } } }`,
    `  reviewThreads(first: ${maxThreads}) { nodes { isResolved } }`,
    `  reviewRequests(first: ${maxReviews}) { totalCount nodes { ${reviewRequestFields} } }`,
    '} }',
].join('\n');

const resolveThreadMutation = [
    'mutation($threadId: ID!) {',
    `  result: resolveReviewThread(input: {threadId: $threadId}) { ${threadPrStatusFields} }`,
    '}',
].join('\n');

const unresolveThreadMutation = [
    'mutation($threadId: ID!) {',
    `  result: unresolveReviewThread(input: {threadId: $threadId}) { ${threadPrStatusFields} }`,
    '}',
].join('\n');

/** Null for a deleted account. Users, bots, and mannequins have a `login`; teams have a `name`. */
export const rawReviewRequestShape = defineShape({
    requestedReviewer: nullableShape({
        login: optionalShape(''),
        name: optionalShape(''),
        avatarUrl: nullableShape(''),
    }),
});

const threadMutationResponseShape = defineShape({
    result: {
        thread: {
            pullRequest: {
                url: '',
                state: enumShape(RawPrState),
                headRefName: '',
                baseRefName: '',
                mergeStateStatus: '',
                reviewDecision: nullableShape(''),
                body: '',
                author: nullableShape({
                    login: '',
                }),
                ...rawPrStatusFields,
                baseRepository: nullableShape({
                    name: '',
                    owner: {
                        login: '',
                    },
                }),
                commits: {
                    nodes: [
                        {
                            commit: {
                                statusCheckRollup: nullableShape({
                                    state: enumShape(RawCheckResult),
                                    contexts: rawCheckContextPageShape,
                                }),
                            },
                        },
                    ],
                },
                reviewThreads: {
                    nodes: [
                        {
                            isResolved: false,
                        },
                    ],
                },
                reviewRequests: {
                    totalCount: 0,
                    nodes: [
                        rawReviewRequestShape,
                    ],
                },
            },
        },
    },
});

const graphqlResponseShape = defineShape({
    data: nullableShape(unknownShape()),
    errors: nullableShape([
        {
            message: '',
        },
    ]),
});

export class GitHubPollingPausedError extends Error {
    public override readonly name = 'GitHubPollingPausedError';
}

export class GitHubGatewayError extends Error {
    public override readonly name = 'GitHubGatewayError';
}

/** Whether `error` is GitHub rejecting a request for going over its rate limits. */
export function isGitHubRateLimitError(error: unknown) {
    return (
        !(error instanceof GitHubGatewayError) &&
        looksRateLimited(
            [
                extractErrorMessage(error),
                extractCommandStderr(error),
            ].join('\n'),
        )
    );
}

/**
 * Run one GraphQL document through `gh api graphql` and hand back its `data`, for the caller to
 * validate against the shape of what it asked for. Variables go through `-f` (always strings),
 * which GraphQL coerces into the declared variable types — including the `ReactionContent` enum,
 * whose values are already GitHub's own literals.
 *
 * Background polls consult the host's shared pause and report rate limits and unavailable
 * responses.
 */
export async function runGraphql(
    query: string,
    variables: Readonly<Record<string, string>>,
    pollingHost?:
        | Readonly<
              SelectFrom<
                  PluginServerHost,
                  {
                      readGitHubPause: true;
                      pauseGitHubForRateLimit: true;
                      pauseGitHubForUnavailable: true;
                  }
              >
          >
        | undefined,
) {
    if (pollingHost?.readGitHubPause()) {
        throw new GitHubPollingPausedError('GitHub polling is paused.');
    }
    const result = await runGh([
        'api',
        'graphql',
        ...(pollingHost ? ['--include'] : []),
        '-f',
        `query=${query}`,
        ...getObjectTypedEntries(variables).flatMap(
            ([
                key,
                value,
            ]) => {
                return [
                    '-f',
                    `${key}=${value}`,
                ];
            },
        ),
    ]);
    /**
     * On an HTTP error `gh` prints the response body to stdout, and GitHub's 5xx bodies are HTML
     * pages, not JSON.
     */
    const {body, headers} = splitGhResponseHeaders(result.stdout);
    const parsed = wrapInTry(() => parseJsonWithShape(body || '{}', graphqlResponseShape), {
        fallbackValue: undefined,
    });
    const errorMessage = parsed?.errors?.map((error) => error.message).join('; ');
    if (parsed && !errorMessage && result.exitCode === 0) {
        return parsed.data;
    }
    /** With an empty stderr, Node's exit error repeats the command arguments. */
    const stderr = result.stderr.startsWith('Command failed: gh ') ? '' : result.stderr.trim();
    const spawnError = /^spawn gh (E[A-Z]+)$/.exec(stderr)?.[1];
    if (result.exitCode && spawnError) {
        const message = `The GitHub CLI (gh) could not start (${spawnError}).`;
        pollingHost?.pauseGitHubForUnavailable?.(message);
        throw new GitHubPollingPausedError(message);
    }
    const message = parsed
        ? errorMessage
            ? `GitHub rejected the request: ${errorMessage}`
            : `GitHub request failed: ${stderr || 'unknown gh failure'}`
        : `GitHub request failed: ${stderr || 'GitHub sent back a non-JSON response'}. Try again shortly.`;
    const httpStatus = readGhHttpStatus({
        headers,
        stderr,
    });
    const isGatewayError =
        httpStatus === HttpStatus.BadGateway || httpStatus === HttpStatus.GatewayTimeout;
    if (pollingHost && !isGatewayError) {
        if (
            looksRateLimited(`${message}\n${stderr}`, {
                headers,
            })
        ) {
            await pollingHost.pauseGitHubForRateLimit(message, headers);
            throw new GitHubPollingPausedError(message);
        } else if (result.exitCode && !headers && !httpStatus && !body.trim()) {
            const unavailableMessage = 'The GitHub CLI (gh) failed without returning a response.';
            pollingHost.pauseGitHubForUnavailable?.(unavailableMessage);
            throw new GitHubPollingPausedError(unavailableMessage);
        }
    }
    throw Object.assign(isGatewayError ? new GitHubGatewayError(message) : new Error(message), {
        stderr,
    });
}

const prStates: Readonly<Record<RawPrState, GitHubPrState>> = {
    [RawPrState.Open]: GitHubPrState.Open,
    [RawPrState.Merged]: GitHubPrState.Merged,
    [RawPrState.Closed]: GitHubPrState.Closed,
};

const reviewStates: Readonly<Record<RawReviewState, GitHubReviewState>> = {
    [RawReviewState.Approved]: GitHubReviewState.Approved,
    [RawReviewState.ChangesRequested]: GitHubReviewState.ChangesRequested,
    [RawReviewState.Commented]: GitHubReviewState.Commented,
    [RawReviewState.Dismissed]: GitHubReviewState.Dismissed,
    [RawReviewState.Pending]: GitHubReviewState.Pending,
};

/** Null for a deleted account. */
const rawAuthorShape = defineShape(
    nullableShape({
        login: '',
        avatarUrl: '',
    }),
);

/**
 * `content` stays a plain string so a reaction GitHub adds later is dropped by
 * {@link toReactionGroups} rather than failing the whole answer.
 */
const rawReactionGroupShape = defineShape({
    content: '',
    viewerHasReacted: false,
    reactors: {
        totalCount: 0,
        nodes: [
            nullableShape({
                login: '',
            }),
        ],
    },
});

const rawCommentFields = {
    id: '',
    body: '',
    bodyHTML: '',
    createdAt: '',
    url: '',
    author: rawAuthorShape,
    viewerDidAuthor: false,
    viewerCanUpdate: false,
    reactionGroups: nullableShape([
        rawReactionGroupShape,
    ]),
};

const rawCommentShape = defineShape(rawCommentFields);

const reactionsResponseShape = defineShape({
    nodes: [
        nullableShape({
            id: '',
            reactionGroups: nullableShape([
                rawReactionGroupShape,
            ]),
        }),
    ],
});

/**
 * Asked for apart from the PR queries: nested under threads and comments there, `reactors` is
 * charged once per comment slot every thread could hold, which made reactions nearly all of a
 * refresh's GitHub rate-limit cost. Listed by id, it is charged once per comment that exists.
 */
async function fetchReactionGroups(commentIds: ReadonlyArray<string>) {
    const pages = await Promise.all(
        chunkArray(commentIds, {
            chunkSize: 100,
        }).map(async (ids) => {
            return assertWrapValidShape(
                await runGraphql(
                    `query { nodes(ids: ${JSON.stringify(ids)}) { ... on Reactable { id ${reactionGroupFields} } } }`,
                    {},
                ),
                reactionsResponseShape,
            ).nodes;
        }),
    );
    const reactionsByComment = new Map<
        string,
        NonNullable<(typeof reactionsResponseShape.runtimeType)['nodes'][number]>['reactionGroups']
    >();
    pages.forEach((nodes) => {
        nodes.forEach((node) => {
            if (node) {
                reactionsByComment.set(node.id, node.reactionGroups);
            }
        });
    });
    return reactionsByComment;
}

/** Fills in the reactions that {@link commentFields} leaves out. */
export async function addReactionGroups<
    Thread extends Readonly<typeof rawThreadShape.runtimeType>,
>({
    threads,
    comments,
}: Readonly<{
    threads: ReadonlyArray<Thread>;
    comments: ReadonlyArray<Readonly<typeof rawCommentShape.runtimeType>>;
}>) {
    if (!threads.length && !comments.length) {
        return {
            threads: [],
            comments: [],
        };
    }
    const commentIds = new Set<string>();
    threads.forEach((thread) => {
        thread.comments.nodes.forEach(({id}) => {
            commentIds.add(id);
        });
    });
    comments.forEach(({id}) => {
        commentIds.add(id);
    });
    const reactions = commentIds.size ? await fetchReactionGroups([...commentIds]) : undefined;
    function addTo<Comment extends Readonly<typeof rawCommentShape.runtimeType>>(comment: Comment) {
        return {
            ...comment,
            reactionGroups: reactions?.get(comment.id),
        };
    }
    return {
        threads: threads.map((thread) => {
            return {
                ...thread,
                comments: {
                    nodes: thread.comments.nodes.map(addTo),
                },
            };
        }),
        comments: comments.map(addTo),
    };
}

/** The fields of a review thread that {@link toThread} reads. */
export const rawThreadFields = {
    id: '',
    path: '',
    line: nullableShape(0),
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: false,
    viewerCanUnresolve: false,
    comments: {
        nodes: [
            defineShape({
                ...rawCommentFields,
                diffHunk: '',
            }),
        ],
    },
};

const rawThreadShape = defineShape(rawThreadFields);

/**
 * The fields of {@link reviewFields}. `state` stays a plain string so a state GitHub adds later
 * reads as a comment instead of failing the whole answer.
 */
export const rawReviewShape = defineShape({
    id: '',
    state: '',
    body: '',
    bodyHTML: '',
    createdAt: '',
    url: '',
    author: rawAuthorShape,
});

const rawCheckRunShape = defineShape({
    __typename: exactShape(RawCheckContextType.CheckRun),
    name: '',
    /** Null until the run finishes. */
    conclusion: nullableShape(enumShape(RawCheckResult)),
    status: enumShape(RawCheckStatus),
    startedAt: nullableShape(''),
    detailsUrl: nullableShape(''),
    checkSuite: {
        workflowRun: nullableShape({
            workflow: {
                name: '',
            },
        }),
    },
});

const rawStatusContextShape = defineShape({
    __typename: exactShape(RawCheckContextType.StatusContext),
    context: '',
    state: enumShape(RawCheckResult),
    createdAt: '',
    targetUrl: nullableShape(''),
    description: nullableShape(''),
});

const rawCheckContextShape = defineShape(unionShape(rawCheckRunShape, rawStatusContextShape));

export const rawPrShape = defineShape({
    id: '',
    number: 0,
    url: '',
    title: '',
    titleHTML: '',
    body: '',
    bodyHTML: '',
    state: enumShape(RawPrState),
    isDraft: false,
    baseRefName: '',
    headRefName: '',
    createdAt: '',
    mergeStateStatus: '',
    reviewDecision: nullableShape(''),
    ...rawPrStatusFields,
    author: rawAuthorShape,
    baseRepository: nullableShape({
        name: '',
        owner: {
            login: '',
        },
    }),
    /** Null once the fork it came from is deleted. */
    headRepository: nullableShape({
        nameWithOwner: '',
    }),
    commits: {
        nodes: [
            {
                commit: {
                    statusCheckRollup: nullableShape({
                        state: enumShape(RawCheckResult),
                        contexts: {
                            pageInfo: {
                                hasNextPage: false,
                            },
                            nodes: [
                                rawCheckContextShape,
                            ],
                        },
                    }),
                },
            },
        ],
    },
    latestReviews: {
        nodes: [
            rawReviewShape,
        ],
    },
    reviewRequests: {
        totalCount: openPrNodeShape.default.reviewRequests.totalCount,
        nodes: [
            rawReviewRequestShape,
        ],
    },
    reviewThreads: {
        nodes: [
            rawThreadShape,
        ],
    },
    comments: {
        nodes: [
            rawCommentShape,
        ],
    },
});

const prQueryResponseShape = defineShape({
    repository: nullableShape({
        /** GitHub's current name, which differs from the remote's after a rename or transfer. */
        nameWithOwner: '',
        open: {
            nodes: [
                rawPrShape,
            ],
        },
        latest: {
            nodes: [
                rawPrShape,
            ],
        },
    }),
});

/**
 * GitHub returns a null `author` for comments left by a deleted account. "ghost" is what github.com
 * itself shows in that spot.
 */
const deletedAuthorLogin = 'ghost';

function toReactionGroups(
    raw: ReadonlyArray<Readonly<typeof rawReactionGroupShape.runtimeType>> | null | undefined,
) {
    return filterMap(
        raw || [],
        (group) => {
            /** GitHub returns a group per reaction kind whether or not anyone used it. */
            const count = group.reactors.totalCount;
            if (
                count > 0 &&
                /** Drop any reaction GitHub adds later that this build doesn't know how to render. */
                check.isEnumValue(group.content, GitHubReaction)
            ) {
                return {
                    reaction: group.content,
                    count,
                    viewerHasReacted: group.viewerHasReacted,
                    reactors: filterMap(
                        group.reactors.nodes,
                        (node) => node?.login,
                        check.isTruthy,
                    ),
                };
            }
            return undefined;
        },
        check.isDefined,
    );
}

function toComment(raw: Readonly<typeof rawCommentShape.runtimeType>) {
    return {
        id: raw.id,
        author: raw.author?.login || deletedAuthorLogin,
        authorAvatarUrl: raw.author?.avatarUrl || '',
        body: raw.body,
        bodyHtml: raw.bodyHTML,
        createdAt: raw.createdAt,
        url: raw.url,
        reactions: toReactionGroups(raw.reactionGroups),
        /** Repo admins can update anyone's comment, but only the author's own is theirs to edit. */
        viewerCanEdit: raw.viewerDidAuthor && raw.viewerCanUpdate,
    };
}

export function toThread(raw: Readonly<typeof rawThreadShape.runtimeType>) {
    return {
        id: raw.id,
        path: raw.path,
        line: raw.line ?? null,
        isResolved: raw.isResolved,
        isOutdated: raw.isOutdated,
        /** Which permission matters depends on which direction the button would move the thread. */
        viewerCanResolve: raw.isResolved ? raw.viewerCanUnresolve : raw.viewerCanResolve,
        diffHunk: raw.comments.nodes[0]?.diffHunk || '',
        comments: raw.comments.nodes.map(toComment),
    };
}

export function toReview(raw: Readonly<typeof rawReviewShape.runtimeType>) {
    return {
        id: raw.id,
        author: raw.author?.login || deletedAuthorLogin,
        authorAvatarUrl: raw.author?.avatarUrl || '',
        state: check.isEnumValue(raw.state, RawReviewState)
            ? reviewStates[raw.state]
            : GitHubReviewState.Commented,
        body: raw.body,
        bodyHtml: raw.bodyHTML,
        createdAt: raw.createdAt,
        url: raw.url,
    };
}

/**
 * Requests whose reviewer GitHub won't name — a deleted account, or a team the token can't see —
 * are dropped rather than rendered as a blank row.
 */
export function toReviewRequests(
    raw: ReadonlyArray<Readonly<typeof rawReviewRequestShape.runtimeType>>,
) {
    return filterMap(
        raw,
        ({requestedReviewer}) => {
            const reviewer = requestedReviewer?.login || requestedReviewer?.name;
            if (!reviewer) {
                return undefined;
            }
            return {
                reviewer,
                reviewerAvatarUrl: requestedReviewer.avatarUrl || '',
            };
        },
        check.isDefined,
    );
}

type RawCheckContext = typeof rawCheckContextShape.runtimeType;

const checkConverters: {
    [ContextType in RawCheckContextType]: (
        raw: Readonly<Extract<RawCheckContext, {__typename: ContextType}>>,
    ) => {
        name: string;
        workflow: string;
        state: GitHubCheckState;
        url: string;
        description: string;
    };
} = {
    /**
     * A run's verdict lives in `conclusion` once it finishes and is null while it runs, so an
     * unfinished run reads as pending regardless of its `status`.
     */
    [RawCheckContextType.CheckRun](raw) {
        return {
            name: raw.name,
            workflow: raw.checkSuite.workflowRun?.workflow.name || '',
            state: raw.conclusion ? checkResultStates[raw.conclusion] : GitHubCheckState.Pending,
            url: raw.detailsUrl || '',
            description: '',
        };
    },
    [RawCheckContextType.StatusContext](raw) {
        return {
            name: raw.context,
            workflow: '',
            state: checkResultStates[raw.state],
            url: raw.targetUrl || '',
            description: raw.description || '',
        };
    },
};

function toCheck(raw: Readonly<RawCheckContext>) {
    /** TypeScript can't pair each converter with its own union member through the index. */
    return (
        checkConverters[raw.__typename] satisfies (raw: any) => unknown as (
            raw: Readonly<RawCheckContext>,
        ) => ReturnType<(typeof checkConverters)[RawCheckContextType]>
    )(raw);
}

/**
 * Flatten one GraphQL PR node into the shape the pane consumes. Exported for tests: this is the
 * only part of the GitHub integration that can be exercised without a network call, and it's where
 * the enum translations and null-author fallbacks live.
 */
export function toPr(raw: Readonly<typeof rawPrShape.runtimeType>) {
    const graphqlState = prStates[raw.state];
    const rollup = raw.commits.nodes[0]?.commit.statusCheckRollup;
    return {
        id: raw.id,
        owner: raw.baseRepository?.owner.login || '',
        repoName: raw.baseRepository?.name || '',
        number: raw.number,
        url: raw.url,
        title: raw.title,
        titleHtml: raw.titleHTML,
        body: raw.body,
        bodyHtml: raw.bodyHTML,
        /** Draft isn't a GraphQL `state` — it's a flag on top of `OPEN`. */
        state:
            graphqlState === GitHubPrState.Open && raw.isDraft ? GitHubPrState.Draft : graphqlState,
        author: raw.author?.login || deletedAuthorLogin,
        authorAvatarUrl: raw.author?.avatarUrl || '',
        baseRefName: raw.baseRefName,
        headRefName: raw.headRefName,
        createdAt: raw.createdAt,
        checks: rollup ? checkResultStates[rollup.state] : GitHubCheckState.None,
        checkRuns: (rollup?.contexts.nodes || []).map(toCheck),
        reviews: raw.latestReviews.nodes.map(toReview),
        reviewRequests: toReviewRequests(raw.reviewRequests.nodes),
        threads: raw.reviewThreads.nodes.map(toThread),
        comments: raw.comments.nodes.map(toComment),
    };
}

/**
 * How long a fetched PR is served back without asking GitHub again, so re-opening the tab or
 * switching folders back and forth costs nothing. Past this, a read still answers from the cache at
 * once while a fresh fetch runs for the reads after it.
 */
const prCacheTtl: AnyDuration = {
    minutes: 5,
};

type FolderPrResult = GitHubPr | null;

export function createPrFetchFailureHandler<Entry extends object>(cache: Map<string, Entry>) {
    const failedFallbacks = new WeakMap<Entry, Entry | undefined>();
    return ({
        cacheKey,
        entry,
        previous,
    }: Readonly<{cacheKey: string; entry: Entry; previous: Entry | undefined}>) => {
        failedFallbacks.set(entry, previous);
        if (cache.get(cacheKey) !== entry) {
            return;
        }
        /**
         * A fallback that itself failed is never restored, even when a later fetch already replaced
         * it in the cache.
         */
        let fallback = previous;
        while (fallback && failedFallbacks.has(fallback)) {
            fallback = failedFallbacks.get(fallback);
        }
        if (fallback) {
            cache.set(cacheKey, fallback);
        } else {
            cache.delete(cacheKey);
        }
    };
}

/**
 * Last PR fetched per folder. Lives here rather than in the browser so every client — and a reload
 * — shares one GitHub rate-limit budget, and so a reopened tab paints without a round trip to
 * GitHub.
 */
const prCacheByFolder = new Map<
    string,
    {
        fetching: DeferredPromise<FolderPrResult>;
        startedAt: number;
    }
>();
const handleFolderPrFetchFailure = createPrFetchFailureHandler(prCacheByFolder);
const folderPrCacheFile = createPrCacheFile({
    fileName: 'folder-prs.json',
    savedShape: defineShape({
        startedAt: 0,
        pr: nullableShape(gitHubPrShape),
    }),
    cache: prCacheByFolder,
    toSaved(entry, pr) {
        return {
            startedAt: entry.startedAt,
            pr,
        };
    },
});

/**
 * Puts back the folder PRs saved before the server last stopped, for folders still on the PR's
 * branch. Folders read before this finishes keep what they fetched.
 */
export async function restoreFolderPrCache(dataDir: string) {
    await Promise.all(
        (await folderPrCacheFile.load(dataDir)).map(
            async ([
                folder,
                {startedAt, pr},
            ]) => {
                const branch = await readReviewHost()
                    .getCurrentBranch(folder)
                    .catch(() => null);
                /**
                 * A branch switched while the server was down would otherwise show, and post verdicts
                 * to, the old branch's PR. The client already looks past a saved empty answer once the
                 * folder list finds a PR.
                 */
                if (!branch || (pr && pr.headRefName !== branch) || prCacheByFolder.has(folder)) {
                    return;
                }
                const fetching = new DeferredPromise<FolderPrResult>();
                fetching.resolve(pr || null);
                prCacheByFolder.set(folder, {
                    fetching,
                    startedAt,
                });
            },
        ),
    );
}

/**
 * How long a fetch also answers forced refreshes. Every open window polls the PR it shows on its
 * own timer, so without this each window spends its own GitHub call on the same data.
 */
const forcedRefreshReuseWindow: AnyDuration = {
    seconds: 25,
};

/** When the last write to GitHub finished, so a refresh right after one shows it. */
const gitHubWriteState = {
    lastWriteAt: 0,
};

/** Whether a fetch started at `startedAt` started after the last write to GitHub, so it shows it. */
export function isAfterLastGitHubWrite(startedAt: number) {
    return startedAt > gitHubWriteState.lastWriteAt;
}

/** A forced refresh can share a pending or recent fetch started after the last GitHub write. */
export function canReuseForForcedRefresh(startedAt: number, isInFlight = false) {
    return (
        isAfterLastGitHubWrite(startedAt) &&
        (isInFlight ||
            Date.now() - startedAt <
                convertDuration(forcedRefreshReuseWindow, {
                    milliseconds: true,
                }).milliseconds)
    );
}

/** Drops a folder's cached PR when its branch changes. Returns a function that stops it. */
export function startFolderPrCacheReset() {
    return readReviewHost().listenToGitInfoChanges(({folder, previous, info}) => {
        if (previous.branch !== info.branch) {
            prCacheByFolder.delete(folder);
        }
    });
}

/**
 * Everything the GitHub pane needs for one folder, or null when there's nothing to show: the folder
 * isn't a git checkout, its `origin` isn't on github.com, or the branch has no PR. The return type
 * is explicit because a read can retry after its cache entry changes.
 */
export async function fetchFolderPr({
    folder,
    forceRefresh,
}: Readonly<{
    folder: string;
    forceRefresh?: boolean | undefined;
}>): Promise<FolderPrResult> {
    const cacheKey = normalizePath(folder);
    const cached = prCacheByFolder.get(cacheKey);
    const isCacheFresh =
        !!cached &&
        Date.now() - cached.startedAt <
            convertDuration(prCacheTtl, {
                milliseconds: true,
            }).milliseconds;
    if (cached && !forceRefresh && !isCacheFresh && cached.fetching.isSettled) {
        /**
         * Nothing awaits this fetch, so its rejection needs a handler. A failed fetch puts `cached`
         * back for the next read.
         */
        startFolderPrFetch({
            cacheKey,
            folder,
        }).fetching.promise.catch(() => undefined);
        return await cached.fetching.promise;
    }
    if (
        cached &&
        (forceRefresh
            ? canReuseForForcedRefresh(cached.startedAt, !cached.fetching.isSettled)
            : isCacheFresh)
    ) {
        const pr = await cached.fetching.promise;
        const current = prCacheByFolder.get(cacheKey);
        /** The client only forces past an empty answer once the folder list has found a PR. */
        if (current === cached && (pr || !forceRefresh)) {
            return pr;
        } else if (
            current &&
            current !== cached &&
            (!forceRefresh ||
                canReuseForForcedRefresh(current.startedAt, !current.fetching.isSettled))
        ) {
            return await fetchFolderPr({
                folder,
            });
        }
    }
    const entry = startFolderPrFetch({
        cacheKey,
        folder,
    });
    const pr = await entry.fetching.promise;
    return prCacheByFolder.get(cacheKey) === entry
        ? pr
        : await fetchFolderPr({
              folder,
          });
}

/** Makes a new fetch the folder's cache entry, falling back to the previous entry if it fails. */
function startFolderPrFetch({
    cacheKey,
    folder,
}: Readonly<{
    cacheKey: string;
    folder: string;
}>) {
    const previous = prCacheByFolder.get(cacheKey);
    const entry = {
        fetching: new DeferredPromise<FolderPrResult>(),
        startedAt: Date.now(),
    };
    prCacheByFolder.set(cacheKey, entry);
    queryFolderPr(folder).then(
        (pr) => {
            entry.fetching.resolve(pr);
            void folderPrCacheFile.save();
        },
        (error: unknown) => {
            handleFolderPrFetchFailure({
                cacheKey,
                entry,
                previous,
            });
            entry.fetching.reject(error);
        },
    );
    return entry;
}

/**
 * The first of `prs` whose branch lives in `fullRepoName` itself. `headRefName` also matches a
 * fork's PR from a branch of the same name.
 */
export function findOwnPr<
    Pr extends Readonly<{headRepository?: Readonly<{nameWithOwner: string}> | null | undefined}>,
>(prs: ReadonlyArray<Pr>, fullRepoName: string) {
    return prs.find(
        (pr) => pr.headRepository?.nameWithOwner.toLowerCase() === fullRepoName.toLowerCase(),
    );
}

async function queryFolderPr(folder: string) {
    const [
        slug,
        branch,
    ] = await Promise.all([
        readReviewHost().getRepoSlug(folder),
        readReviewHost().getCurrentBranch(folder),
    ]);
    if (!slug || !branch) {
        return null;
    }
    const repository = assertWrapValidShape(
        await runGraphql(prQuery, {
            owner: slug.owner,
            name: slug.name,
            branch,
        }),
        prQueryResponseShape,
    ).repository;
    const node =
        findOwnPr(repository?.open.nodes || [], repository?.nameWithOwner || '') ||
        findOwnPr(repository?.latest.nodes || [], repository?.nameWithOwner || '');
    if (!node) {
        return null;
    }
    const [
        ,
        withReactions,
    ] = await Promise.all([
        shareFolderPrStatus({
            folder,
            slug,
            pr: node,
        }),
        addReactionGroups({
            threads: node.reviewThreads.nodes,
            comments: node.comments.nodes,
        }),
    ]);
    return toPr({
        ...node,
        reviewThreads: {
            nodes: withReactions.threads,
        },
        comments: {
            nodes: withReactions.comments,
        },
    });
}

const terminalPrStatuses: Readonly<Record<RawPrState, PrStatus | undefined>> = {
    [RawPrState.Open]: undefined,
    [RawPrState.Merged]: PrStatus.Merged,
    [RawPrState.Closed]: PrStatus.Closed,
};

/** A PR as a query here fetches it, with everything its ring status is computed from. */
type StatusFieldsPr = Readonly<
    Omit<Parameters<typeof toOpenPrStatus>[0], 'headRef'> & {
        url: string;
        state: RawPrState;
        headRefName: string;
        baseRefName: string;
        commits: Readonly<{
            nodes: ReadonlyArray<
                Readonly<{
                    commit: Readonly<{
                        statusCheckRollup?: NonNullable<
                            NonNullable<OpenPrNode['headRef']>['target']
                        >['statusCheckRollup'];
                    }>;
                }>
            >;
        }>;
    }
>;

function toFetchedPrStatus(pr: StatusFieldsPr) {
    return (
        terminalPrStatuses[pr.state] ||
        toOpenPrStatus({
            ...pr,
            headRef: {
                target: {
                    statusCheckRollup: pr.commits.nodes[0]?.commit.statusCheckRollup,
                },
            },
        })
    );
}

/**
 * Shows a PR this plugin just fetched in the sidebar, which otherwise keeps what its own, much less
 * frequent GitHub lookup last saw.
 */
export async function shareFolderPrStatus({
    folder,
    slug,
    pr,
}: Readonly<{
    folder: string;
    slug: Readonly<RepoSlug>;
    pr: StatusFieldsPr &
        SelectFrom<Parameters<typeof summarizeAwaitedReviewers>[0], {reviewRequests: true}>;
}>) {
    const status = toFetchedPrStatus(pr);
    const prFields = {
        url: pr.url,
        baseBranch: pr.baseRefName || undefined,
        ...(status === PrStatus.AwaitingOtherReviews && {
            awaitedReviewers: summarizeAwaitedReviewers(pr),
        }),
    };
    if (
        readReviewHost().readBranchPrStatus({
            ...slug,
            branchName: pr.headRefName,
            ...prFields,
        }) === status
    ) {
        return;
    }
    await readReviewHost().recordFolderPrStatus({
        folder,
        slug,
        branchName: pr.headRefName,
        prInfo: {
            ...prFields,
            status,
        },
    });
}

export async function postComment({
    target,
    subjectId,
    body,
}: Readonly<{
    target: GitHubCommentTarget;
    subjectId: string;
    body: string;
}>) {
    await runGraphql(commentMutations[target], {
        subjectId,
        body,
    });
    gitHubWriteState.lastWriteAt = Date.now();
}

export async function setReaction({
    subjectId,
    reaction,
    add,
}: Readonly<{
    subjectId: string;
    reaction: GitHubReaction;
    add: boolean;
}>) {
    await runGraphql(add ? addReactionMutation : removeReactionMutation, {
        subjectId,
        content: reaction,
    });
    gitHubWriteState.lastWriteAt = Date.now();
}

export async function editThreadComment({
    commentId,
    body,
}: Readonly<{
    commentId: string;
    body: string;
}>) {
    await runGraphql(editThreadCommentMutation, {
        commentId,
        body,
    });
    gitHubWriteState.lastWriteAt = Date.now();
}

export async function setThreadResolved({
    threadId,
    resolved,
}: Readonly<{
    threadId: string;
    resolved: boolean;
}>) {
    const response = assertWrapValidShape(
        await runGraphql(resolved ? resolveThreadMutation : unresolveThreadMutation, {
            threadId,
        }),
        threadMutationResponseShape,
    );
    gitHubWriteState.lastWriteAt = Date.now();
    const pr = response.result.thread.pullRequest;
    if (pr.baseRepository) {
        const status = toFetchedPrStatus(pr);
        await readReviewHost().recordBranchPr({
            owner: pr.baseRepository.owner.login,
            name: pr.baseRepository.name,
            branchName: pr.headRefName,
            prInfo: {
                url: pr.url,
                status,
                baseBranch: pr.baseRefName,
                ...(status === PrStatus.AwaitingOtherReviews && {
                    awaitedReviewers: summarizeAwaitedReviewers(pr),
                }),
            },
        });
    }
}
