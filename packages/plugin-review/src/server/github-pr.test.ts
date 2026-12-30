// cspell:word unresolve
import {
    GitHubCheckState,
    gitHubPrShape,
    GitHubPrState,
    GitHubReaction,
    GitHubReviewState,
    RawCheckContextType,
    RawCheckResult,
    RawCheckStatus,
    RawPrState,
} from '@agent-storm/common';
import {assert, waitUntil} from '@augment-vir/assert';
import {awaitedForEach, selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {tryGit} from 'agent-storm-util';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkValidShape} from 'object-shape-tester';
import {
    createPrFetchFailureHandler,
    fetchFolderPr,
    findOwnPr,
    rawPrShape,
    restoreFolderPrCache,
    runGraphql,
    toPr,
} from './github-pr.js';
import {setReviewHost} from './review-host.js';
import {testReviewHost} from './review-host.mock.js';

/** Minimal PR node; each test overrides only the fields it exercises. */
const baseRawPr: typeof rawPrShape.runtimeType = {
    ...rawPrShape.default,
    id: 'PR_1',
    number: 7,
    url: 'https://github.com/owner/name/pull/7',
    title: 'Add a thing',
    state: RawPrState.Open,
    baseRefName: 'dev',
    headRefName: 'feature',
    author: {
        login: 'electrovir',
        avatarUrl: 'https://avatars.example/electrovir',
    },
};

const baseRawComment = {
    id: 'IC_1',
    body: '',
    bodyHTML: '',
    createdAt: '2026-08-01T00:00:00Z',
    url: 'https://github.com/owner/name/pull/7#issuecomment-1',
    author: {
        login: 'reviewer',
        avatarUrl: '',
    },
    viewerDidAuthor: false,
    viewerCanUpdate: false,
};

const baseRawCheckRun = {
    __typename: RawCheckContextType.CheckRun,
    name: '',
    status: RawCheckStatus.Completed,
    checkSuite: {
        workflowRun: null,
    },
} as const;

describe(runGraphql.name, () => {
    it('reports the rejecting response headers before returning a search error', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-review-rate-limit-'));
        const {PATH: previousPath} = process.env;
        const reported: {message: string; headers: string | undefined}[] = [];
        try {
            await writeFile(
                join(folder, 'gh'),
                [
                    '#!/bin/sh',
                    'if [ "$3" = "--include" ]; then',
                    String.raw`printf '%s\r\n' 'HTTP/2 429' 'Retry-After: 180' '' '{}'`,
                    'fi',
                    String.raw`printf '%s\n' 'Request throttled' >&2`,
                    'exit 1',
                ].join('\n'),
                {
                    mode: 0o700,
                },
            );
            process.env.PATH = folder;
            await assert.throws(
                () => {
                    return runGraphql(
                        'query { viewer { login } }',
                        {},
                        {
                            readGitHubPause() {
                                return undefined;
                            },
                            pauseGitHubForRateLimit(message, headers) {
                                reported.push({
                                    message,
                                    headers,
                                });
                                return Promise.resolve();
                            },
                        },
                    );
                },
                {
                    matchMessage: 'GitHub request failed: Request throttled',
                },
            );
            assert.deepEquals(reported, [
                {
                    message: 'GitHub request failed: Request throttled',
                    headers: 'HTTP/2 429\r\nRetry-After: 180',
                },
            ]);
        } finally {
            if (previousPath == undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = previousPath;
            }
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});

function createRollup(
    rollup: NonNullable<
        (typeof rawPrShape.runtimeType)['commits']['nodes'][number]['commit']['statusCheckRollup']
    >,
) {
    return {
        nodes: [
            {
                commit: {
                    statusCheckRollup: rollup,
                },
            },
        ],
    };
}

describe(createPrFetchFailureHandler.name, () => {
    it('keeps the last successful fetch after two overlapping refreshes fail', () => {
        const completed = {
            title: 'Last known',
        };
        const earlier = {
            title: 'Earlier refresh',
        };
        const latest = {
            title: 'Latest refresh',
        };
        const cacheKey = '/fixture';
        const cache = new Map<string, typeof completed>();
        cache.set(cacheKey, latest);
        const handleFailure = createPrFetchFailureHandler(cache);

        handleFailure({
            cacheKey,
            entry: earlier,
            previous: completed,
        });
        const whileLatestIsPending = cache.get(cacheKey);
        handleFailure({
            cacheKey,
            entry: latest,
            previous: earlier,
        });

        assert.deepEquals(
            {
                whileLatestIsPending,
                afterBothFail: cache.get(cacheKey),
            },
            {
                whileLatestIsPending: latest,
                afterBothFail: completed,
            },
        );
    });
});

describe(toPr.name, () => {
    it('reads a draft as its own state rather than open', () => {
        assert.strictEquals(
            toPr({
                ...baseRawPr,
                isDraft: true,
            }).state,
            GitHubPrState.Draft,
        );
    });

    it('maps every rollup failure variant onto one failure state', () => {
        const states = [
            RawCheckResult.Failure,
            RawCheckResult.Error,
        ].map((state) => {
            return toPr({
                ...baseRawPr,
                commits: createRollup({
                    state,
                    contexts: {
                        pageInfo: {
                            hasNextPage: false,
                        },
                        nodes: [],
                    },
                }),
            }).checks;
        });
        assert.deepEquals(states, [
            GitHubCheckState.Failure,
            GitHubCheckState.Failure,
        ]);
    });

    it('reports no checks when the head commit has no rollup', () => {
        assert.strictEquals(toPr(baseRawPr).checks, GitHubCheckState.None);
    });

    it('drops reactions nobody used and keeps the viewer flag on the rest', () => {
        const pr = toPr({
            ...baseRawPr,
            comments: {
                nodes: [
                    {
                        ...baseRawComment,
                        body: 'looks good',
                        reactionGroups: [
                            {
                                content: 'THUMBS_UP',
                                viewerHasReacted: true,
                                reactors: {
                                    totalCount: 2,
                                    nodes: [
                                        {
                                            login: 'reviewer',
                                        },
                                        {
                                            login: 'author',
                                        },
                                    ],
                                },
                            },
                            {
                                content: 'CONFUSED',
                                viewerHasReacted: false,
                                reactors: {
                                    totalCount: 0,
                                    nodes: [],
                                },
                            },
                        ],
                    },
                ],
            },
        });
        assert.deepEquals(pr.comments[0]?.reactions, [
            {
                reaction: GitHubReaction.ThumbsUp,
                count: 2,
                viewerHasReacted: true,
                reactors: [
                    'reviewer',
                    'author',
                ],
            },
        ]);
    });

    it('names a deleted comment author ghost', () => {
        const pr = toPr({
            ...baseRawPr,
            comments: {
                nodes: [
                    {
                        ...baseRawComment,
                        author: null,
                    },
                ],
            },
        });
        assert.strictEquals(pr.comments[0]?.author, 'ghost');
    });

    it('takes the diff hunk from a thread first comment and folds unresolve permission in', () => {
        const pr = toPr({
            ...baseRawPr,
            reviewThreads: {
                nodes: [
                    {
                        id: 'RT_1',
                        path: 'packages/server/src/index.ts',
                        line: 42,
                        isResolved: true,
                        isOutdated: false,
                        viewerCanResolve: false,
                        viewerCanUnresolve: true,
                        comments: {
                            nodes: [
                                {
                                    ...baseRawComment,
                                    id: 'RC_1',
                                    diffHunk: '@@ -1 +1 @@',
                                },
                                {
                                    ...baseRawComment,
                                    id: 'RC_2',
                                    diffHunk: '@@ -9 +9 @@',
                                },
                            ],
                        },
                    },
                ],
            },
        });
        assert.isDefined(pr.threads[0]);
        assert.deepEquals(
            selectFrom(pr.threads[0], {
                id: true,
                path: true,
                line: true,
                isResolved: true,
                viewerCanResolve: true,
                diffHunk: true,
            }),
            {
                id: 'RT_1',
                path: 'packages/server/src/index.ts',
                line: 42,
                isResolved: true,
                viewerCanResolve: true,
                diffHunk: '@@ -1 +1 @@',
            },
        );
    });

    it('reads a still-running check run as pending, since its conclusion is null', () => {
        const pr = toPr({
            ...baseRawPr,
            commits: createRollup({
                state: RawCheckResult.Pending,
                contexts: {
                    pageInfo: {
                        hasNextPage: false,
                    },
                    nodes: [
                        {
                            __typename: RawCheckContextType.CheckRun,
                            name: 'build (ubuntu-latest)',
                            conclusion: null,
                            status: RawCheckStatus.InProgress,
                            detailsUrl: 'https://github.com/owner/name/runs/1',
                            checkSuite: {
                                workflowRun: {
                                    workflow: {
                                        name: 'Tests',
                                    },
                                },
                            },
                        },
                    ],
                },
            }),
        });
        assert.deepEquals(pr.checkRuns, [
            {
                name: 'build (ubuntu-latest)',
                workflow: 'Tests',
                state: GitHubCheckState.Pending,
                url: 'https://github.com/owner/name/runs/1',
                description: '',
            },
        ]);
    });

    it('counts timed out and cancelled runs as failed but not skipped ones', () => {
        const pr = toPr({
            ...baseRawPr,
            commits: createRollup({
                state: RawCheckResult.Failure,
                contexts: {
                    pageInfo: {
                        hasNextPage: false,
                    },
                    nodes: [
                        {
                            ...baseRawCheckRun,
                            name: 'lint',
                            conclusion: RawCheckResult.TimedOut,
                        },
                        {
                            ...baseRawCheckRun,
                            name: 'e2e',
                            conclusion: RawCheckResult.Cancelled,
                        },
                        {
                            ...baseRawCheckRun,
                            name: 'docs',
                            conclusion: RawCheckResult.Skipped,
                        },
                        {
                            __typename: RawCheckContextType.StatusContext,
                            context: 'ci/external',
                            state: RawCheckResult.Success,
                            createdAt: '2026-01-01T00:00:00Z',
                            targetUrl: 'https://ci.example/1',
                            description: 'all good',
                        },
                    ],
                },
            }),
        });
        assert.deepEquals(
            pr.checkRuns.map((checkRun) => {
                return selectFrom(checkRun, {
                    name: true,
                    state: true,
                });
            }),
            [
                {
                    name: 'lint',
                    state: GitHubCheckState.Failure,
                },
                {
                    name: 'e2e',
                    state: GitHubCheckState.Failure,
                },
                {
                    name: 'docs',
                    state: GitHubCheckState.None,
                },
                {
                    name: 'ci/external',
                    state: GitHubCheckState.Success,
                },
            ],
        );
    });

    it('names a requested team by its name and drops a reviewer it cannot see', () => {
        const pr = toPr({
            ...baseRawPr,
            reviewRequests: {
                totalCount: 3,
                nodes: [
                    {
                        requestedReviewer: {
                            login: 'electrovir',
                            avatarUrl: 'https://avatars.example/electrovir',
                        },
                    },
                    {
                        requestedReviewer: {
                            name: 'platform',
                        },
                    },
                    {
                        requestedReviewer: null,
                    },
                ],
            },
        });
        assert.deepEquals(pr.reviewRequests, [
            {
                reviewer: 'electrovir',
                reviewerAvatarUrl: 'https://avatars.example/electrovir',
            },
            {
                reviewer: 'platform',
                reviewerAvatarUrl: '',
            },
        ]);
    });

    it('falls back to a plain comment for a review state it does not know', () => {
        const pr = toPr({
            ...baseRawPr,
            latestReviews: {
                nodes: [
                    {
                        ...baseRawComment,
                        id: 'PRR_1',
                        state: 'SOMETHING_NEW',
                    },
                ],
            },
        });
        assert.strictEquals(pr.reviews[0]?.state, GitHubReviewState.Commented);
    });
});

describe('rawPrShape', () => {
    it('rejects an answer whose PR state or check type it does not know', () => {
        assert.deepEquals(
            [
                {
                    ...baseRawPr,
                    state: 'SOMETHING_NEW',
                },
                {
                    ...baseRawPr,
                    commits: {
                        nodes: [
                            {
                                commit: {
                                    statusCheckRollup: {
                                        state: RawCheckResult.Success,
                                        contexts: {
                                            pageInfo: {
                                                hasNextPage: false,
                                            },
                                            nodes: [
                                                {
                                                    ...baseRawCheckRun,
                                                    __typename: 'SomethingNew',
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        ],
                    },
                },
                baseRawPr,
            ].map((pr) => checkValidShape(pr, rawPrShape)),
            [
                false,
                false,
                true,
            ],
        );
    });
});

describe(findOwnPr.name, () => {
    it('skips a fork PR from a branch of the same name', () => {
        assert.deepEquals(
            findOwnPr(
                [
                    {
                        number: 1,
                        headRepository: {
                            nameWithOwner: 'forker/name',
                        },
                    },
                    {
                        number: 2,
                        headRepository: {
                            nameWithOwner: 'Owner/Name',
                        },
                    },
                ],
                'owner/name',
            ),
            {
                number: 2,
                headRepository: {
                    nameWithOwner: 'Owner/Name',
                },
            },
        );
    });
    it('matches nothing from a deleted fork', () => {
        assert.isUndefined(
            findOwnPr(
                [
                    {
                        headRepository: null,
                    },
                ],
                'owner/name',
            ),
        );
    });
});

describe(restoreFolderPrCache.name, () => {
    it('restores only the folders still on the saved PR branch', async () => {
        const root = await mkdtemp(join(tmpdir(), 'agent-storm-folder-prs-'));
        const sameBranch = join(root, 'same');
        const switchedBranch = join(root, 'switched');
        const pr = {
            ...gitHubPrShape.default,
            headRefName: 'feature',
        };
        try {
            await awaitedForEach(
                [
                    [
                        sameBranch,
                        'feature',
                    ],
                    [
                        switchedBranch,
                        'other',
                    ],
                ] as const,
                async ([
                    folder,
                    branch,
                ]) => {
                    await tryGit(root, [
                        'init',
                        '--initial-branch',
                        branch,
                        folder,
                    ]);
                },
            );
            await writeFile(
                join(root, 'folder-prs.json'),
                JSON.stringify({
                    entries: [
                        sameBranch,
                        switchedBranch,
                    ].map((folder) => {
                        return [
                            folder,
                            {
                                startedAt: Date.now(),
                                pr,
                            },
                        ];
                    }),
                }),
            );
            setReviewHost(testReviewHost);

            await restoreFolderPrCache(root);

            assert.deepEquals(
                await Promise.all(
                    [
                        sameBranch,
                        switchedBranch,
                    ].map(async (folder) => {
                        return await fetchFolderPr({
                            folder,
                        });
                    }),
                ),
                [
                    pr,
                    null,
                ],
            );
            /** The fetch for the dropped folder saves behind the read, into the dir removed below. */
            await waitUntil.isTrue(async () => {
                return (await readFile(join(root, 'folder-prs.json'), 'utf8')).includes(
                    '"pr":null',
                );
            });
        } finally {
            setReviewHost(undefined);
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });
});
