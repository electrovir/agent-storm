// cspell:word esac

import {
    GitHubPollingDisableReason,
    GitHubReviewState,
    ManualReviewStatus,
    PrReviewNotReadyReason,
    PrStatus,
    RawActorType,
    RawAuthorAssociation,
    RawMergeState,
    RawPrState,
    reviewPrShape,
    reviewQueuePrShape,
    reviewQueueResponseShape,
} from '@agent-storm/common';
import {assert, assertWrap, waitUntil} from '@augment-vir/assert';
import {createArray, DeferredPromise, selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {calculateRelativeDate, getNowInUtcTimezone, toTimestamp} from 'date-vir';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {type RawReviewPr} from './github-review-queue.js';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-review-queues-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {
    combineReviewerQueues,
    organizeAssigneeQueue,
    organizeReviewQueue,
    readPrQueues,
    readPrQueuesIfChanged,
    readReviewPr,
    restoreReviewPrCache,
    stopPrQueues,
    toManualReviewPrStatus,
    toReviewers,
    toViewerReviewRequests,
} = await import('./github-review-queue.js');
const {setReviewHost} = await import('./review-host.js');
const {testReviewHost} = await import('./review-host.mock.js');
const {trackReviewRun} = await import('./manual-review-state.js');
const {writeReviewExplanations} = await import('./review-explanations.js');

const login = 'reviewer';

describe(readPrQueues.name, () => {
    it('keeps both queues idle during the shared GitHub pause', async () => {
        mock.timers.enable({
            apis: ['setTimeout'],
        });
        setReviewHost({
            ...testReviewHost,
            readGitHubPause() {
                return {
                    reason: GitHubPollingDisableReason.RateLimited,
                    resumeAtMs: toTimestamp(
                        calculateRelativeDate(getNowInUtcTimezone(), {
                            minutes: 7,
                        }),
                    ),
                };
            },
        });
        try {
            const snapshot = await readPrQueuesIfChanged({});
            if ('unchangedRevision' in snapshot) {
                throw new Error('The first queue response must include both queues.');
            }
            const {review, local, revision} = snapshot;
            const fields = {
                error: true,
                isUpdating: true,
            } as const;
            const paused = {
                error: 'GitHub polling is paused.',
                isUpdating: false,
            };
            assert.deepEquals(
                [
                    review.queue && selectFrom(review.queue, fields),
                    local.queue && selectFrom(local.queue, fields),
                ],
                [
                    paused,
                    paused,
                ],
            );
            assert.deepEquals(
                [
                    await readPrQueuesIfChanged({
                        knownRevision: revision,
                    }),
                    await readPrQueuesIfChanged({}),
                ],
                [
                    {
                        unchangedRevision: revision,
                    },
                    snapshot,
                ],
            );
        } finally {
            stopPrQueues();
            setReviewHost(undefined);
            mock.timers.reset();
        }
    });

    it('stops the other searches after the first request hits the GitHub rate limit', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-review-search-'));
        const {PATH: previousPath} = process.env;
        const rateLimitResponses = {
            count: 0,
        };
        setReviewHost({
            ...testReviewHost,
            readGitHubPause() {
                return rateLimitResponses.count
                    ? {
                          reason: GitHubPollingDisableReason.RateLimited,
                          resumeAtMs: toTimestamp(
                              calculateRelativeDate(getNowInUtcTimezone(), {
                                  minutes: 7,
                              }),
                          ),
                      }
                    : undefined;
            },
            pauseGitHubForRateLimit() {
                rateLimitResponses.count++;
                return Promise.resolve();
            },
        });
        try {
            await writeFile(
                join(folder, 'gh'),
                [
                    '#!/bin/sh',
                    String.raw`printf '%s\r\n' 'HTTP/2 403' 'X-RateLimit-Remaining: 0' '' '{}'`,
                    'exit 1',
                ].join('\n'),
                {
                    mode: 0o700,
                },
            );
            process.env.PATH = folder;
            await waitUntil.isFalse(async () => {
                const {review} = await readPrQueues();
                return assertWrap.isDefined(review.queue).isUpdating;
            });
            assert.strictEquals(rateLimitResponses.count, 1);
        } finally {
            stopPrQueues();
            setReviewHost(undefined);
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

    it('recovers first pages and continuations from gateway errors', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-review-gateway-'));
        const {PATH: previousPath} = process.env;
        const pullRequests = createArray(35, (index) => {
            return createPr({
                number: index + 1,
            });
        });
        const emptyPage = {
            nodes: [],
            pageInfo: {
                endCursor: null,
                hasNextPage: false,
            },
        };
        const response = {
            data: {
                viewer: {
                    login,
                },
                rateLimit: {
                    cost: 1,
                },
                search0: emptyPage,
                search1: emptyPage,
                search2: emptyPage,
                search3: emptyPage,
            },
        };
        const firstPage = JSON.stringify({
            data: {
                ...response.data,
                search0: {
                    nodes: pullRequests.slice(0, 12),
                    pageInfo: {
                        endCursor: 'more',
                        hasNextPage: true,
                    },
                },
            },
        });
        function continuation({
            start,
            end,
            endCursor,
        }: Readonly<{start: number; end: number; endCursor?: string | undefined}>) {
            return JSON.stringify({
                data: {
                    ...response.data,
                    search: {
                        nodes: pullRequests.slice(start, end),
                        pageInfo: {
                            endCursor: endCursor || null,
                            hasNextPage: !!endCursor,
                        },
                    },
                },
            });
        }
        setReviewHost({
            ...testReviewHost,
            readGitHubPause() {
                return undefined;
            },
            listFolderPrStatuses() {
                return [];
            },
            readBranchPrStatus() {
                return undefined;
            },
            recordBranchPr() {
                return Promise.resolve();
            },
            listPaneFolders() {
                return Promise.resolve([]);
            },
        });
        try {
            await writeFile(
                join(folder, 'gh'),
                [
                    '#!/bin/sh',
                    'case "$*" in',
                    '    *"search(first: 25, after:"*" assignee:@me "*)',
                    String.raw`        printf '%s\n' 'next:25' >> "$0.sizes"`,
                    '        if [ -f "$0.recovered" ]; then',
                    String.raw`            printf '%s\r\n' 'HTTP/2 200' '' '${continuation({
                        start: 12,
                        end: pullRequests.length,
                    })}'`,
                    '            exit 0',
                    '        fi',
                    String.raw`        printf '%s\r\n' 'HTTP/2 502' '' 'Bad gateway.'`,
                    '        exit 1;;',
                    '    *"search(first: 20, after:"*" assignee:@me "*"afterCursor=more"*)',
                    String.raw`        printf '%s\n' 'next:20' >> "$0.sizes"`,
                    String.raw`        printf '%s\r\n' 'HTTP/2 200' '' '${continuation({
                        start: 12,
                        end: 32,
                        endCursor: 'last',
                    })}'`,
                    '        exit 0;;',
                    '    *"search(first: 20, after:"*" assignee:@me "*"afterCursor=last"*)',
                    String.raw`        printf '%s\n' 'last:20' >> "$0.sizes"`,
                    String.raw`        printf '%s\r\n' 'HTTP/2 200' '' '${continuation({
                        start: 32,
                        end: pullRequests.length,
                    })}'`,
                    '        exit 0;;',
                    '    *"search(first: 25,"*" assignee:@me "*)',
                    String.raw`        printf '%s\n' 'first:25' >> "$0.sizes"`,
                    String.raw`        printf '%s\r\n' 'HTTP/2 502' '' 'Bad gateway.'`,
                    '        exit 1;;',
                    '    *"search(first: 12,"*" assignee:@me "*)',
                    String.raw`        printf '%s\n' 'first:12' >> "$0.sizes"`,
                    String.raw`        printf '%s\r\n' 'HTTP/2 200' '' '${firstPage}'`,
                    '        exit 0;;',
                    'esac',
                    String.raw`printf '%s\r\n' 'HTTP/2 200' '' '${JSON.stringify(response)}'`,
                ].join('\n'),
                {
                    mode: 0o700,
                },
            );
            process.env.PATH = folder;
            async function readAfterPoll() {
                await waitUntil.isFalse(async () => {
                    const {review} = await readPrQueues();
                    return assertWrap.isDefined(review.queue).isUpdating;
                });
                return assertWrap.isDefined((await readPrQueues()).review.queue);
            }
            assert.isTruthy((await readAfterPoll()).error);
            assert.strictEquals(await readFile(join(folder, 'gh.sizes'), 'utf8'), 'first:25\n');

            stopPrQueues();
            assert.isTruthy((await readAfterPoll()).error);
            assert.strictEquals(
                await readFile(join(folder, 'gh.sizes'), 'utf8'),
                'first:25\nfirst:12\nnext:25\n',
            );

            stopPrQueues();
            const queue = await readAfterPoll();
            assert.strictEquals(queue.error, '');
            assert.deepEquals(
                queue.pullRequests.map(({number}) => number),
                pullRequests.map(({number}) => number),
            );

            await writeFile(join(folder, 'gh.recovered'), '');
            stopPrQueues();
            const followUp = await readAfterPoll();
            assert.deepEquals(
                {
                    error: followUp.error,
                    numbers: followUp.pullRequests.map(({number}) => number),
                    pageSizes: await readFile(join(folder, 'gh.sizes'), 'utf8'),
                },
                {
                    error: '',
                    numbers: pullRequests.map(({number}) => number),
                    pageSizes:
                        'first:25\nfirst:12\nnext:25\nfirst:12\nnext:20\nlast:20\nfirst:12\nnext:25\n',
                },
            );
        } finally {
            stopPrQueues();
            setReviewHost(undefined);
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

describe(toReviewers.name, () => {
    function createVerdict(author: string, state: GitHubReviewState) {
        return {
            id: `review-${author}`,
            author,
            authorAvatarUrl: `https://example.com/${author}.png`,
            state,
            body: '',
            bodyHtml: '',
            createdAt: '2026-01-01T00:00:00Z',
            url: '',
        };
    }

    it('shows each reviewer once even when GitHub repeats requests or verdicts', () => {
        const request = {
            reviewer: login,
            reviewerAvatarUrl: 'https://example.com/reviewer.png',
        };
        const verdict = createVerdict('bob', GitHubReviewState.Approved);
        assert.deepEquals(
            toReviewers({
                requests: [
                    request,
                    request,
                ],
                verdicts: [
                    verdict,
                    verdict,
                ],
            }).map(({login}) => login),
            [
                'bob',
                login,
            ],
        );
    });

    it('lets an outstanding request replace an earlier verdict and sorts by login', () => {
        assert.deepEquals(
            toReviewers({
                requests: [
                    {
                        reviewer: 'carol',
                        reviewerAvatarUrl: 'https://example.com/carol.png',
                    },
                ],
                verdicts: [
                    createVerdict('Carol', GitHubReviewState.ChangesRequested),
                    createVerdict('bob', GitHubReviewState.Approved),
                ],
            }).map((reviewer) => {
                return {
                    login: reviewer.login,
                    state: reviewer.state,
                };
            }),
            [
                {
                    login: 'bob',
                    state: GitHubReviewState.Approved,
                },
                {
                    login: 'carol',
                    state: GitHubReviewState.Pending,
                },
            ],
        );
    });
});

function createPr({
    number,
    ...overrides
}: Readonly<Partial<RawReviewPr> & {number: number}>): RawReviewPr {
    return {
        number,
        url: `https://github.com/acme/app/pull/${number}`,
        title: `PR ${number}`,
        titleHTML: `PR ${number}`,
        body: '',
        bodyHTML: '',
        bodyText: '',
        createdAt: '2026-01-01T00:00:00Z',
        isDraft: false,
        state: RawPrState.Open,
        headRefOid: `sha-${number}`,
        reviewDecision: null,
        mergeStateStatus: RawMergeState.Blocked,
        reviewThreads: {
            nodes: [],
        },
        timelineItems: {
            nodes: [],
        },
        viewerLatestReview: null,
        viewerLatestReviewRequest: null,
        reviewRequests: {
            totalCount: 0,
        },
        viewerDidAuthor: false,
        author: {
            __typename: RawActorType.User,
            login: 'author',
            avatarUrl: 'https://example.com/author.png',
        },
        authorAssociation: RawAuthorAssociation.Member,
        assignees: {
            nodes: [],
        },
        latestOpinionatedReviews: {
            nodes: [],
        },
        baseRef: {
            name: 'main',
        },
        headRef: {
            name: `branch-${number}`,
            target: null,
        },
        baseRepository: {
            name: 'app',
            owner: {
                login: 'acme',
            },
        },
        headRepository: {
            name: 'app',
            owner: {
                login: 'acme',
            },
        },
        ...overrides,
    };
}

function listedNumbers(prs: ReadonlyArray<RawReviewPr>) {
    return organizeReviewQueue({
        prs,
        login,
    }).map((pr) => pr.number);
}

describe(organizeReviewQueue.name, () => {
    it('lists the author as the assignee when there are none', () => {
        assert.deepEquals(
            organizeReviewQueue({
                prs: [
                    createPr({
                        number: 1,
                    }),
                ],
                login,
            })[0]?.assignees,
            [
                {
                    login: 'author',
                    avatarUrl: 'https://example.com/author.png',
                },
            ],
        );
    });

    it('leaves out PRs that merged or closed while search still lists them as open', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                }),
                createPr({
                    number: 2,
                    state: RawPrState.Merged,
                }),
                createPr({
                    number: 3,
                    state: RawPrState.Closed,
                }),
            ]),
            [
                1,
            ],
        );
    });

    it('puts primary reviews first and stacked PRs under their parent', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                }),
                createPr({
                    number: 2,
                    baseRef: {
                        name: 'branch-3',
                    },
                }),
                createPr({
                    number: 3,
                    bodyText: `Primary reviewer: @${login}`,
                }),
            ]),
            [
                3,
                2,
                1,
            ],
        );
    });

    it('ranks exact logins and gives the inserted code owner block precedence', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                    body: '<!-- code owners start --><!-- code owners end -->',
                    bodyText: `Code owners: @${login}`,
                }),
                createPr({
                    number: 2,
                    bodyText: `Primary reviewers: @${login}-team`,
                }),
                createPr({
                    number: 3,
                    bodyText: `Code Owners: @other, @${login}`,
                }),
                createPr({
                    number: 4,
                    bodyText: `PRIMARY REVIEWERS: @other, @${login}`,
                }),
                createPr({
                    number: 5,
                    body: `<!-- code owners start -->@${login}<!-- code owners end -->`,
                }),
                createPr({
                    number: 6,
                    bodyText: 'Primary reviewer: @Reviewer',
                }),
            ]),
            [
                4,
                3,
                5,
                1,
                2,
                6,
            ],
        );
    });

    it('nests each stacked PR one level under its parent', () => {
        assert.deepEquals(
            organizeReviewQueue({
                prs: [
                    createPr({
                        number: 1,
                    }),
                    createPr({
                        number: 2,
                        baseRef: {
                            name: 'branch-1',
                        },
                    }),
                    createPr({
                        number: 3,
                        baseRef: {
                            name: 'branch-2',
                        },
                    }),
                ],
                login,
            }).map((pr) => {
                return {
                    number: pr.number,
                    chainDepth: pr.chainDepth,
                };
            }),
            [
                {
                    number: 1,
                    chainDepth: 0,
                },
                {
                    number: 2,
                    chainDepth: 1,
                },
                {
                    number: 3,
                    chainDepth: 2,
                },
            ],
        );
    });

    it('lists each PR once when PRs from the same head branch stack on each other', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                    headRef: {
                        name: 'shared',
                        target: null,
                    },
                }),
                createPr({
                    number: 2,
                    baseRef: {
                        name: 'shared',
                    },
                }),
                createPr({
                    number: 3,
                    headRef: {
                        name: 'shared',
                        target: null,
                    },
                    baseRef: {
                        name: 'branch-2',
                    },
                }),
            ]),
            [
                1,
                2,
                3,
            ],
        );
    });

    it('leaves out PRs whose head branch name is unsafe', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                }),
                createPr({
                    number: 2,
                    headRef: {
                        name: '../../escape',
                        target: null,
                    },
                }),
            ]),
            [
                1,
            ],
        );
    });

    it('groups by owner alphabetically', () => {
        assert.deepEquals(
            listedNumbers([
                createPr({
                    number: 1,
                    baseRepository: {
                        name: 'site',
                        owner: {
                            login: 'zeta',
                        },
                    },
                }),
                createPr({
                    number: 2,
                }),
            ]),
            [
                2,
                1,
            ],
        );
    });
});

describe(toViewerReviewRequests.name, () => {
    it('keeps only requests for the viewer and marks every one after the first as a re-request', () => {
        assert.deepEquals(
            toViewerReviewRequests({
                events: [
                    'RR_1',
                    'RR_2',
                    'RR_3',
                ].map((id, index) => {
                    return {
                        id,
                        createdAt: `2026-01-0${index + 1}T00:00:00Z`,
                        actor: {
                            login: 'author',
                            avatarUrl: 'https://example.com/author.png',
                        },
                        requestedReviewer: {
                            login: id === 'RR_2' ? 'someone-else' : login,
                        },
                    };
                }),
                login,
            }).map((request) => {
                return {
                    id: request.id,
                    isReRequest: request.isReRequest,
                };
            }),
            [
                {
                    id: 'RR_1',
                    isReRequest: false,
                },
                {
                    id: 'RR_3',
                    isReRequest: true,
                },
            ],
        );
    });
});

describe(organizeAssigneeQueue.name, () => {
    it('marks the PRs the viewer wrote', () => {
        assert.deepEquals(
            organizeAssigneeQueue({
                login,
                prs: [
                    createPr({
                        number: 1,
                    }),
                    createPr({
                        number: 2,
                        author: {
                            __typename: RawActorType.User,
                            login,
                            avatarUrl: 'https://example.com/reviewer.png',
                        },
                    }),
                ],
            }).map((pr) => pr.isViewerAuthor),
            [
                false,
                true,
            ],
        );
    });

    it('puts drafts after ready PRs', () => {
        assert.deepEquals(
            organizeAssigneeQueue({
                login,
                prs: [
                    createPr({
                        number: 1,
                        isDraft: true,
                    }),
                    createPr({
                        number: 2,
                        createdAt: '2026-02-01T00:00:00Z',
                    }),
                ],
            }).map((pr) => pr.number),
            [
                2,
                1,
            ],
        );
    });

    it('gives each PR the same status the Build tab gives it', () => {
        assert.deepEquals(
            organizeAssigneeQueue({
                login,
                prs: [
                    createPr({
                        number: 1,
                        mergeStateStatus: RawMergeState.Clean,
                    }),
                    createPr({
                        number: 2,
                        viewerLatestReviewRequest: {
                            id: 'request',
                        },
                        reviewThreads: {
                            nodes: [
                                {
                                    isResolved: false,
                                },
                            ],
                        },
                    }),
                    createPr({
                        number: 3,
                        reviewThreads: {
                            nodes: [
                                {
                                    isResolved: false,
                                },
                            ],
                        },
                    }),
                ],
            })
                .map((pr) => {
                    return {
                        number: pr.number,
                        prStatus: pr.prStatus,
                    };
                })
                .toSorted((a, b) => a.number - b.number),
            [
                {
                    number: 1,
                    prStatus: PrStatus.ReadyToMerge,
                },
                {
                    number: 2,
                    prStatus: PrStatus.AwaitingReview,
                },
                {
                    number: 3,
                    prStatus: PrStatus.UnresolvedComments,
                },
            ],
        );
    });
});

describe(combineReviewerQueues.name, () => {
    function createQueuePr(url: string, isAwaitingViewerReview: boolean) {
        return {
            ...reviewQueuePrShape.default,
            url,
            isAwaitingViewerReview,
        };
    }
    const emptyQueue = reviewQueueResponseShape.default;

    it('moves stale requests to reviewed and drops their duplicates there', () => {
        const stale = createQueuePr('https://example.com/stale', false);
        const awaiting = createQueuePr('https://example.com/awaiting', true);
        const assigned = createQueuePr('https://example.com/assigned', false);
        const reviewed = createQueuePr('https://example.com/reviewed', false);

        const combined = combineReviewerQueues([
            {
                ...emptyQueue,
                pullRequests: [
                    stale,
                    awaiting,
                ],
            },
            {
                ...emptyQueue,
                pullRequests: [
                    reviewed,
                    stale,
                ],
            },
            {
                ...emptyQueue,
                pullRequests: [assigned],
            },
        ]);

        assert.deepEquals(
            [
                combined.pullRequests.map((pr) => pr.url),
                combined.reviewedPullRequests.map((pr) => pr.url),
            ],
            [
                [
                    awaiting.url,
                    assigned.url,
                ],
                [
                    stale.url,
                    reviewed.url,
                ],
            ],
        );
    });
});

describe(restoreReviewPrCache.name, () => {
    it('drops a saved PR no one has opened in a while', async () => {
        const root = await mkdtemp(join(tmpdir(), 'agent-storm-review-prs-'));
        const {PATH: previousPath} = process.env;
        const owner = 'restore-owner';
        const repoName = 'restore-repo';
        const savedPr = {
            ...reviewPrShape.default,
            title: 'Saved',
        };
        try {
            await writeFile(
                join(root, 'review-prs.json'),
                JSON.stringify({
                    entries: Object.entries({
                        recent: Date.now(),
                        stale: 0,
                    }).map(
                        ([
                            branchName,
                            startedAt,
                        ]) => {
                            return [
                                `${owner}/${repoName}>${branchName}`,
                                {
                                    number: 1,
                                    startedAt,
                                    fetched: {
                                        reviewPr: savedPr,
                                        updatedAt: '',
                                        startedAt,
                                    },
                                },
                            ];
                        },
                    ),
                }),
            );
            /** A `gh` that fails, so a PR that wasn't restored can't be read at all. */
            await writeFile(join(root, 'gh'), '#!/bin/sh\nexit 1\n', {
                mode: 0o700,
            });
            process.env.PATH = root;

            await restoreReviewPrCache(root);
            async function read(branchName: string) {
                return await readReviewPr({
                    owner,
                    repoName,
                    number: 1,
                    branchName,
                    forceRefresh: false,
                });
            }

            assert.deepEquals(await read('recent'), savedPr);
            await assert.throws(() => read('stale'));
        } finally {
            process.env.PATH = previousPath;
            await rm(root, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(toManualReviewPrStatus.name, () => {
    it('explains why an owed review is not ready yet and marks it started once ready', () => {
        assert.deepEquals(
            [
                toManualReviewPrStatus({
                    prStatus: PrStatus.Approved,
                    review: undefined,
                }),
                toManualReviewPrStatus({
                    prStatus: PrStatus.AwaitingReview,
                    review: undefined,
                }),
                toManualReviewPrStatus({
                    prStatus: PrStatus.AwaitingReview,
                    review: {
                        status: ManualReviewStatus.Started,
                        isPending: true,
                        lastUpdatedAt: 1,
                    },
                }),
                toManualReviewPrStatus({
                    prStatus: PrStatus.AwaitingReview,
                    review: {
                        status: ManualReviewStatus.Aborted,
                        isPending: false,
                        lastUpdatedAt: 1,
                    },
                }),
                toManualReviewPrStatus({
                    prStatus: PrStatus.AwaitingReview,
                    review: {
                        status: ManualReviewStatus.PostFailed,
                        isPending: false,
                        lastUpdatedAt: 1,
                    },
                }),
                toManualReviewPrStatus({
                    prStatus: PrStatus.ReReviewRequested,
                    review: {
                        status: ManualReviewStatus.RequestedChanges,
                        isPending: false,
                        lastUpdatedAt: 1,
                    },
                }),
                toManualReviewPrStatus({
                    prStatus: PrStatus.AwaitingReview,
                    review: {
                        status: ManualReviewStatus.Started,
                        isPending: false,
                        lastUpdatedAt: 1,
                    },
                }),
            ],
            [
                {
                    prStatus: PrStatus.Approved,
                },
                {
                    prStatus: PrStatus.AwaitingReview,
                    reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewNotStarted,
                },
                {
                    prStatus: PrStatus.AwaitingReview,
                    reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewStarting,
                },
                {
                    prStatus: PrStatus.AwaitingReview,
                    reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewAborted,
                },
                {
                    prStatus: PrStatus.AwaitingReview,
                    reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewPostFailed,
                },
                {
                    prStatus: PrStatus.ReReviewRequested,
                    reviewNotReadyReason: PrReviewNotReadyReason.ManualReviewNotStarted,
                },
                {
                    prStatus: PrStatus.ReviewStarted,
                },
            ],
        );
    });
    it('reports a pending or running review and explanations still being written', async () => {
        const prUrl = 'https://github.com/example/repo/pull/1';
        const startedReview = {
            status: ManualReviewStatus.Started,
            isPending: false,
            lastUpdatedAt: 1,
        };
        const abortedReview = {
            status: ManualReviewStatus.Aborted,
            isPending: false,
            lastUpdatedAt: 1,
        };
        function readReasons() {
            return [
                abortedReview,
                {
                    ...abortedReview,
                    isPending: true,
                },
            ].map((review) => {
                return toManualReviewPrStatus({
                    prStatus: PrStatus.AwaitingReview,
                    prUrl,
                    review,
                }).reviewNotReadyReason;
            });
        }

        const idleReasons = readReasons();
        const run = new DeferredPromise<undefined>();
        const tracked = trackReviewRun({
            prUrl,
            run() {
                return run.promise;
            },
        });
        const runningReasons = readReasons();
        run.resolve(undefined);
        await tracked;

        const folder = join(tmpdir(), 'agent-storm-missing-review-folder');
        const writing = writeReviewExplanations({
            folder,
            prUrl,
        });
        const writingStatus = toManualReviewPrStatus({
            prStatus: PrStatus.AwaitingReview,
            review: {
                ...startedReview,
                folder,
            },
        });
        await writing;

        assert.deepEquals(
            {
                idleReasons,
                runningReasons,
                writingReason: writingStatus.reviewNotReadyReason,
            },
            {
                idleReasons: [
                    PrReviewNotReadyReason.ManualReviewAborted,
                    PrReviewNotReadyReason.ManualReviewUpdating,
                ],
                runningReasons: [
                    PrReviewNotReadyReason.ManualReviewStarting,
                    PrReviewNotReadyReason.ManualReviewUpdating,
                ],
                writingReason: PrReviewNotReadyReason.WritingReviewExplanations,
            },
        );
    });
});
