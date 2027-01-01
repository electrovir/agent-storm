// cspell:words esac gitdir

import {PrStatus, RawPrState, type OpenPrNode} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {createArray, shellQuote} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {runCommand, startPerfTrace} from 'agent-storm-util';
import {
    calculateRelativeDate,
    getNowInUtcTimezone,
    toHttpDateString,
    toUtcIsoString,
} from 'date-vir';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {promisify} from 'node:util';
import {
    addWorktree,
    buildPrsByBranch,
    fetchRepoPrs,
    forgetGitInfo,
    getCurrentBranch,
    getGitInfo,
    getRepoSlug,
    GitHubPollingError,
    isWorktreeRoot,
    listenToGitInfoChanges,
    listWorktreeChildren,
    listWorktreeRootChildren,
    parseRepoPrsAnswer,
    readRepoSlug,
    removeWorktree,
} from './git.js';

const exec = promisify(execFile);

function daysAgoIso(days: number): string {
    return toUtcIsoString(
        calculateRelativeDate(getNowInUtcTimezone(), {
            days: -days,
        }),
    );
}

/** Fills in the fields a test doesn't care about, as GitHub answers for a PR without reviews. */
function openPrNodes(nodes: ReadonlyArray<Readonly<Partial<OpenPrNode>>>): OpenPrNode[] {
    return nodes.map((node) => {
        return {
            url: '',
            title: '',
            headRefName: '',
            baseRefName: '',
            headRefOid: '',
            updatedAt: '',
            state: RawPrState.Open,
            mergeStateStatus: '',
            body: '',
            latestOpinionatedReviews: {
                nodes: [],
            },
            reviewRequests: {
                totalCount: 0,
            },
            viewerDidAuthor: false,
            reviewThreads: {
                nodes: [],
            },
            ...node,
        };
    });
}

describe(buildPrsByBranch.name, () => {
    it('keeps an open PR over a terminal one on the same branch', () => {
        const prs = buildPrsByBranch({
            openNodes: openPrNodes([
                {
                    url: 'https://github.com/owner/name/pull/2',
                    headRefName: 'feature',
                    state: RawPrState.Open,
                },
            ]),
            terminalNodes: [
                {
                    url: 'https://github.com/owner/name/pull/1',
                    headRefName: 'feature',
                    state: RawPrState.Closed,
                    closedAt: daysAgoIso(1),
                    baseRefName: 'main',
                    title: '',
                },
            ],
        });
        assert.deepEquals(prs.get('feature'), {
            url: 'https://github.com/owner/name/pull/2',
            title: '',
            status: PrStatus.AwaitingReview,
            baseBranch: '',
            awaitedReviewers: {
                count: 0,
                names: [],
            },
        });
    });

    it('marks open PRs by the viewer review and merge readiness', () => {
        const prs = buildPrsByBranch({
            openNodes: openPrNodes([
                {
                    url: 'https://github.com/owner/name/pull/1',
                    headRefName: 'approved',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                },
                {
                    url: 'https://github.com/owner/name/pull/2',
                    headRefName: 're-requested',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'CHANGES_REQUESTED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: {
                        id: 'RR_1',
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/3',
                    headRefName: 'clean',
                    state: RawPrState.Open,
                    mergeStateStatus: 'CLEAN',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'CHANGES_REQUESTED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                },
                {
                    url: 'https://github.com/owner/name/pull/4',
                    headRefName: 'mine',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    viewerDidAuthor: true,
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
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
                },
                {
                    url: 'https://github.com/owner/name/pull/5',
                    headRefName: 'commented',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [],
                    },
                    viewerLatestReviewRequest: null,
                    reviewThreads: {
                        nodes: [
                            {
                                isResolved: false,
                            },
                        ],
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/6',
                    headRefName: 'approved-by-others',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: false,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                },
                {
                    url: 'https://github.com/owner/name/pull/7',
                    headRefName: 'mine-awaiting-code-owner',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    viewerDidAuthor: true,
                    reviewDecision: 'REVIEW_REQUIRED',
                    headRef: {
                        target: {
                            statusCheckRollup: {
                                state: 'FAILURE',
                            },
                        },
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/9',
                    headRefName: 'approved-awaiting-code-owner-check',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    reviewDecision: 'APPROVED',
                    body: [
                        '<!-- code owners start -->',
                        '## Code Owners',
                        '<details>',
                        '<summary>@code-owner Owned files</summary>',
                        '',
                        '- [.github/workflows/build.yml](https://github.com/owner/name/pull/9/files)',
                        '',
                        '</details>',
                        '<!-- code owners end -->',
                    ].join('\n'),
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                    headRef: {
                        target: {
                            statusCheckRollup: {
                                state: 'FAILURE',
                            },
                        },
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/10',
                    headRefName: 'code-owner-approved-failing',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    reviewDecision: 'APPROVED',
                    body: [
                        '<!-- code owners start -->',
                        '## Code Owners',
                        '<details>',
                        '<summary>@code-owner Owned files</summary>',
                        '',
                        '- [.github/workflows/build.yml](https://github.com/owner/name/pull/9/files)',
                        '',
                        '</details>',
                        '<!-- code owners end -->',
                    ].join('\n'),
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: false,
                                author: {
                                    login: 'Code-Owner',
                                },
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                    headRef: {
                        target: {
                            statusCheckRollup: {
                                state: 'FAILURE',
                            },
                        },
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/10',
                    headRefName: 'code-owner-re-requested-failing',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    reviewDecision: 'APPROVED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: false,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                    reviewRequests: {
                        totalCount: 1,
                    },
                    headRef: {
                        target: {
                            statusCheckRollup: {
                                state: 'FAILURE',
                            },
                        },
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/11',
                    headRefName: 'approved-others-requested-changes',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                            {
                                state: 'CHANGES_REQUESTED',
                                viewerDidAuthor: false,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                },
                {
                    url: 'https://github.com/owner/name/pull/8',
                    headRefName: 'approved-failing',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    reviewDecision: 'APPROVED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                    headRef: {
                        target: {
                            statusCheckRollup: {
                                state: 'FAILURE',
                            },
                        },
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/9',
                    headRefName: 'approved-unresolved',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                    reviewThreads: {
                        nodes: [
                            {
                                isResolved: false,
                            },
                        ],
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/10',
                    headRefName: 'changes-requested-unresolved',
                    state: RawPrState.Open,
                    mergeStateStatus: 'BLOCKED',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'CHANGES_REQUESTED',
                                viewerDidAuthor: true,
                            },
                        ],
                    },
                    viewerLatestReviewRequest: null,
                    reviewThreads: {
                        nodes: [
                            {
                                isResolved: false,
                            },
                        ],
                    },
                },
            ]),
            terminalNodes: [],
        });
        assert.deepEquals(
            Array.from(prs.values(), (pr) => pr.status),
            [
                PrStatus.Approved,
                PrStatus.ReReviewRequested,
                PrStatus.ReadyToMerge,
                PrStatus.UnresolvedComments,
                PrStatus.UnresolvedComments,
                PrStatus.AwaitingReview,
                PrStatus.AwaitingOtherReviews,
                PrStatus.AwaitingOtherReviews,
                PrStatus.ChecksFailed,
                PrStatus.AwaitingOtherReviews,
                PrStatus.OthersRequestedChanges,
                PrStatus.ChecksFailed,
                PrStatus.UnresolvedComments,
                PrStatus.ChangesRequested,
            ],
        );
    });

    it('counts the reviewers a PR waits on', () => {
        const prs = buildPrsByBranch({
            openNodes: openPrNodes([
                {
                    url: 'https://github.com/owner/name/pull/1',
                    headRefName: 'owners',
                    body: '<!-- code owners start -->\n@alice @bob @carol\n<!-- code owners end -->',
                    latestOpinionatedReviews: {
                        nodes: [
                            {
                                state: 'APPROVED',
                                viewerDidAuthor: false,
                                author: {
                                    login: 'carol',
                                },
                            },
                        ],
                    },
                    reviewRequests: {
                        totalCount: 1,
                    },
                },
                {
                    url: 'https://github.com/owner/name/pull/2',
                    headRefName: 'requests',
                    reviewRequests: {
                        totalCount: 3,
                    },
                },
            ]),
            terminalNodes: [],
        });
        assert.deepEquals(
            [
                prs.get('owners')?.awaitedReviewers,
                prs.get('requests')?.awaitedReviewers,
            ],
            [
                {
                    count: 2,
                    names: [
                        'alice',
                        'bob',
                    ],
                },
                {
                    count: 3,
                    names: [],
                },
            ],
        );
    });

    it('puts a review request ahead of a clean merge state', () => {
        const prs = buildPrsByBranch({
            openNodes: openPrNodes([
                {
                    url: 'https://github.com/owner/name/pull/1',
                    headRefName: 'requested',
                    state: RawPrState.Open,
                    mergeStateStatus: 'CLEAN',
                    viewerLatestReviewRequest: {
                        id: 'RR_1',
                    },
                },
            ]),
            terminalNodes: [],
        });
        assert.strictEquals(prs.get('requested')?.status, PrStatus.AwaitingReview);
    });

    it('drops a terminal PR past the seven day window', () => {
        const prs = buildPrsByBranch({
            openNodes: [],
            terminalNodes: [
                {
                    url: 'https://github.com/owner/name/pull/1',
                    headRefName: 'old',
                    state: RawPrState.Merged,
                    closedAt: daysAgoIso(8),
                    baseRefName: 'main',
                    title: '',
                },
                {
                    url: 'https://github.com/owner/name/pull/3',
                    headRefName: 'fresh',
                    state: RawPrState.Merged,
                    closedAt: daysAgoIso(2),
                    baseRefName: 'main',
                    title: '',
                },
            ],
        });
        assert.deepEquals(Array.from(prs.keys()), ['fresh']);
        assert.strictEquals(prs.get('fresh')?.status, PrStatus.Merged);
    });

    it('finds an open PR that merge churn would have pushed out of a single ordered list', () => {
        /**
         * The failure this guards: twenty PRs merged this week, and the one open PR on the
         * worktree's branch hasn't been updated since. A combined `first: 20` ordered by
         * `UPDATED_AT` returns only the merged ones and the branch loses its sidebar marker.
         */
        const prs = buildPrsByBranch({
            openNodes: openPrNodes([
                {
                    url: 'https://github.com/owner/name/pull/1',
                    headRefName: 'stale-but-open',
                    state: RawPrState.Open,
                },
            ]),
            terminalNodes: createArray(20, (index) => {
                return {
                    url: `https://github.com/owner/name/pull/${index + 100}`,
                    headRefName: `merged-${index}`,
                    state: RawPrState.Merged,
                    closedAt: daysAgoIso(1),
                    baseRefName: 'main',
                    title: '',
                };
            }),
        });
        assert.isDefined(prs.get('stale-but-open'));
    });
});

describe(parseRepoPrsAnswer.name, () => {
    function graphqlOutput(state: string) {
        return JSON.stringify({
            data: {
                repo0: {
                    open: {
                        pageInfo: {
                            hasNextPage: false,
                        },
                        nodes: [],
                    },
                    terminal: {
                        nodes: [
                            {
                                url: 'https://github.com/owner/name/pull/1',
                                headRefName: 'feature',
                                state,
                                closedAt: daysAgoIso(1),
                                baseRefName: 'main',
                                title: 'Fix the feature',
                            },
                        ],
                    },
                },
            },
        });
    }

    it('reads a well-formed answer', () => {
        assert.strictEquals(
            parseRepoPrsAnswer(graphqlOutput(RawPrState.Merged)).repo0?.terminal?.nodes[0]?.state,
            RawPrState.Merged,
        );
    });
    it('rejects a PR state the query never returns', () => {
        assert.throws(() => parseRepoPrsAnswer(graphqlOutput('DRAFT')));
    });
    it('leaves a missing repository unanswered', () => {
        assert.isUndefined(
            parseRepoPrsAnswer(
                JSON.stringify({
                    data: {
                        repo0: null,
                    },
                }),
            ).repo0,
        );
    });
});

describe(fetchRepoPrs.name, () => {
    it('reduces open PR pages and separates first pages that still fail when batched', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-pr-gateway-'));
        const {PATH: previousPath} = process.env;
        const nodes = openPrNodes(
            createArray(41, (index) => {
                return {
                    url: `https://github.com/owner/name/pull/${index + 1}`,
                    headRefName: `feature-${index + 1}`,
                };
            }),
        );
        try {
            await writeFile(
                join(folder, 'gh'),
                [
                    '#!/bin/sh',
                    `exec ${shellQuote(process.execPath)} --input-type=module - "$@" <<'JAVASCRIPT'`,
                    String.raw`
import {appendFileSync} from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === 'auth') process.exit(0);
const query = args.find((arg) => arg.startsWith('query='));
const names = args.filter((arg) => /^name\d+=/.test(arg)).map((arg) => arg.split('=')[1]);
const limits = [...query.matchAll(/open: pullRequests\(states: \[OPEN\], first: (\d+),/g)];
const largePage = Number(limits[0][1]);
const after = Number(args.find((arg) => arg.startsWith('after0='))?.split('=')[1] || 0);
if (!after && names.includes('packed')) {
    appendFileSync(${JSON.stringify(join(folder, 'first-pages'))}, names.length + ':' + largePage + '\n');
}
if ((names.includes('packed') && names.length > 1) || (largePage === 25 && after)) {
    if (after) {
        process.stderr.write('gh: HTTP 504\n');
    } else {
        process.stdout.write('HTTP/2 502\r\n\r\n<html></html>');
    }
    process.exitCode = 1;
} else {
    const data = Object.fromEntries(names.map((name, index) => {
        const end = after + Number(limits[index][1]);
        const remaining = name.startsWith('small-') ? [] : ${JSON.stringify(nodes)};
        return ['repo' + index, {
            open: {
                pageInfo: {hasNextPage: end < remaining.length, endCursor: String(end)},
                nodes: remaining.slice(after, end),
            },
            ...(!after && {terminal: {nodes: []}}),
        }];
    }));
    process.stdout.write(JSON.stringify({data}));
}
`,
                    'JAVASCRIPT',
                ].join('\n'),
                {
                    mode: 0o700,
                },
            );
            process.env.PATH = folder;

            const smallRepos = createArray(6, (index) => {
                return {
                    owner: 'owner',
                    name: `small-${index + 1}`,
                };
            });
            const packed = [
                {
                    owner: 'owner',
                    name: 'packed',
                },
                ...smallRepos,
            ];
            const continued = [
                {
                    owner: 'owner',
                    name: 'continued',
                },
            ];
            await fetchRepoPrs(smallRepos);
            assert.isEmpty(await fetchRepoPrs(packed));
            assert.isEmpty(await fetchRepoPrs(continued));
            assert.isEmpty(await fetchRepoPrs(packed));

            for (const repos of [
                packed,
                continued,
            ]) {
                const answers = await fetchRepoPrs(repos);
                const prs = assertWrap.isDefined(answers.get(`owner/${repos[0]?.name}`));
                assert.deepEquals(
                    [...prs.keys()],
                    nodes.map((node) => node.headRefName),
                );
                if (repos === packed) {
                    smallRepos.forEach(({name}) => {
                        assert.isEmpty(assertWrap.isDefined(answers.get(`owner/${name}`)));
                    });
                }
            }
            assert.strictEquals(
                await readFile(join(folder, 'first-pages'), 'utf8'),
                '7:25\n7:20\n1:20\n',
            );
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

    it('caps each open PR page, keeps terminal markers, and surfaces a rate limit', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-repo-prs-'));
        const {PATH: previousPath} = process.env;
        const retryAfter = toHttpDateString(
            calculateRelativeDate(getNowInUtcTimezone(), {
                minutes: 3,
            }),
        );
        const openNodes = openPrNodes(
            createArray(70, (index) => {
                return {
                    url: `https://github.com/owner/name/pull/${index + 1}`,
                    headRefName: `feature-${index + 1}`,
                };
            }),
        );
        const recentlyMerged = [
            'merged',
            'feature-70',
        ].map((headRefName, index) => {
            return {
                url: `https://github.com/owner/name/pull/${100 + index}`,
                headRefName,
                state: RawPrState.Merged,
                closedAt: daysAgoIso(1),
                baseRefName: 'main',
                title: 'Merged feature',
            };
        });
        function page({
            start,
            end,
            cursor,
        }: Readonly<{start: number; end: number; cursor: string}>) {
            return JSON.stringify({
                data: {
                    repo0: {
                        open: {
                            pageInfo: {
                                hasNextPage: true,
                                endCursor: cursor,
                            },
                            nodes: openNodes.slice(start, end),
                        },
                        ...(!start && {
                            terminal: {
                                nodes: recentlyMerged,
                            },
                        }),
                    },
                },
            });
        }

        try {
            await writeFile(
                join(folder, 'gh'),
                [
                    '#!/bin/sh',
                    'case "$*" in',
                    '  "auth status") exit 0 ;;',
                    String.raw`  *"name0=limited"*"after0="*) printf '%s\r\n' 'HTTP/2 429' 'Retry-After: ${retryAfter}' '' '{}'; printf '%s\n' 'HTTP 429 Too Many Requests' >&2; exit 1 ;;`,
                    '  *"after0="*"terminal:"* | *"terminal:"*"after0="*) exit 1 ;;',
                    String.raw`  *"first: 25,"*"terminal:"*) printf '%s\n' '${page({
                        start: 0,
                        end: 25,
                        cursor: 'next-page',
                    })}' ;;`,
                    String.raw`  *"first: 25,"*'after: $after0'*"after0=next-page") printf '%s\n' '${page(
                        {
                            start: 25,
                            end: 50,
                            cursor: 'last-page',
                        },
                    )}' ;;`,
                    String.raw`  *"first: 20,"*'after: $after0'*"after0=last-page") printf '%s\n' '${page(
                        {
                            start: 50,
                            end: 70,
                            cursor: 'beyond-limit',
                        },
                    )}' ;;`,
                    '  *) exit 1 ;;',
                    'esac',
                ].join('\n'),
                {
                    mode: 0o700,
                },
            );
            process.env.PATH = folder;

            const answers = await fetchRepoPrs([
                {
                    owner: 'owner',
                    name: 'name',
                },
            ]);
            const prs = assertWrap.isDefined(answers.get('owner/name'));
            assert.deepEquals(
                {
                    count: prs.size,
                    first: prs.get('feature-1')?.url,
                    last: prs.get('feature-70')?.url,
                    merged: prs.get('merged')?.status,
                },
                {
                    count: 71,
                    first: 'https://github.com/owner/name/pull/1',
                    last: 'https://github.com/owner/name/pull/70',
                    merged: PrStatus.Merged,
                },
            );
            const pollingError = await assertWrap.throws(
                () => {
                    return fetchRepoPrs([
                        {
                            owner: 'owner',
                            name: 'limited',
                        },
                    ]);
                },
                {
                    matchMessage: 'GitHub API rate limit hit',
                },
            );
            assert.instanceOf(pollingError, GitHubPollingError);
            assert.strictEquals(pollingError.resumeAtMs, Date.parse(retryAfter));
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

async function git({
    cwd,
    args,
}: Readonly<{
    cwd: string;
    args: ReadonlyArray<string>;
}>): Promise<void> {
    await exec('git', [...args], {
        cwd,
    });
}

describe(listWorktreeChildren.name, () => {
    it('includes a checkout reached through a visible symlink', async () => {
        const parent = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        const root = join(parent, 'root');
        const checkout = join(parent, 'checkout');
        const linked = join(root, 'linked');
        try {
            await Promise.all([
                mkdir(join(root, '.hidden', '.git'), {
                    recursive: true,
                }),
                mkdir(checkout),
            ]);
            await writeFile(
                join(checkout, '.git'),
                'gitdir: /fixture/main/.git/worktrees/feature\n',
            );
            await symlink(checkout, linked, 'junction');
            await writeFile(join(root, 'notes.txt'), 'A regular file.\n');

            assert.deepEquals(
                {
                    isRoot: await isWorktreeRoot(root),
                    children: await listWorktreeChildren(root),
                    rootChildren: await listWorktreeRootChildren(root),
                    plainCheckout: await listWorktreeRootChildren(checkout),
                },
                {
                    isRoot: true,
                    children: [
                        linked,
                    ],
                    rootChildren: [
                        linked,
                    ],
                    plainCheckout: undefined,
                },
            );
        } finally {
            await rm(parent, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe('worktrees', () => {
    async function initRepo({
        parent,
        mainPath,
    }: Readonly<{
        parent: string;
        mainPath: string;
    }>): Promise<void> {
        await git({
            cwd: parent,
            args: [
                'init',
                'main',
            ],
        });
        await git({
            cwd: mainPath,
            args: [
                'config',
                'user.email',
                'test@example.com',
            ],
        });
        await git({
            cwd: mainPath,
            args: [
                'config',
                'user.name',
                'Test User',
            ],
        });
        await writeFile(join(mainPath, 'tracked.txt'), 'base\n');
        await git({
            cwd: mainPath,
            args: [
                'add',
                'tracked.txt',
            ],
        });
        await git({
            cwd: mainPath,
            args: [
                'commit',
                '-m',
                'Initial commit',
            ],
        });
    }

    it('creates the first checkout beside a matching bare repo', async () => {
        const parent = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        const repoPath = join(parent, 'project');
        try {
            await initRepo({
                parent,
                mainPath: join(parent, 'main'),
            });
            await git({
                cwd: parent,
                args: [
                    'clone',
                    '--bare',
                    'main',
                    join(repoPath, 'project.git'),
                ],
            });

            assert.isTrue(await isWorktreeRoot(repoPath));
            assert.deepEquals(await listWorktreeRootChildren(repoPath), []);
            const {worktreePath} = await addWorktree({
                repoPath,
                name: 'feature',
            });
            assert.deepEquals(await listWorktreeRootChildren(repoPath), [
                join(repoPath, 'feature'),
            ]);
            assert.isTrue((await stat(join(worktreePath, 'tracked.txt'))).isFile());
        } finally {
            await rm(parent, {
                recursive: true,
                force: true,
            });
        }
    });

    async function commitFile({cwd, fileName}: Readonly<{cwd: string; fileName: string}>) {
        await writeFile(join(cwd, fileName), 'content\n');
        await git({
            cwd,
            args: [
                'add',
                fileName,
            ],
        });
        await git({
            cwd,
            args: [
                '-c',
                'user.name=Test User',
                '-c',
                'user.email=test@example.com',
                'commit',
                '-m',
                fileName,
            ],
        });
    }

    async function listFiles(folder: string) {
        return (await readdir(folder)).filter((fileName) => fileName !== '.git').toSorted();
    }

    /** `sibling` has a commit of its own, and `origin` has one that the repo hasn't fetched. */
    async function withStaleRepo(
        callback: (
            params: Readonly<{repoPath: string; siblingPath: string; originPath: string}>,
        ) => Promise<void>,
    ) {
        const parent = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        const originPath = join(parent, 'main');
        const repoPath = join(parent, 'project');
        const siblingPath = join(repoPath, 'sibling');
        try {
            await initRepo({
                parent,
                mainPath: originPath,
            });
            await git({
                cwd: parent,
                args: [
                    'clone',
                    originPath,
                    siblingPath,
                ],
            });
            await commitFile({
                cwd: siblingPath,
                fileName: 'sibling.txt',
            });
            await commitFile({
                cwd: originPath,
                fileName: 'latest.txt',
            });
            await callback({
                repoPath,
                siblingPath,
                originPath,
            });
        } finally {
            await rm(parent, {
                recursive: true,
                force: true,
            });
        }
    }

    it("branches from origin's latest default branch without tracking it", async () => {
        await withStaleRepo(async ({repoPath}) => {
            const {worktreePath} = await addWorktree({
                repoPath,
                name: 'feature',
            });
            assert.deepEquals(await listFiles(worktreePath), [
                'latest.txt',
                'tracked.txt',
            ]);
            await assert.throws(
                git({
                    cwd: worktreePath,
                    args: [
                        'rev-parse',
                        '@{upstream}',
                    ],
                }),
            );
        });
    });

    it('branches from the last fetched default branch when the fetch fails', async () => {
        await withStaleRepo(async ({repoPath, originPath}) => {
            await rm(originPath, {
                recursive: true,
            });
            const {worktreePath} = await addWorktree({
                repoPath,
                name: 'feature',
            });
            assert.deepEquals(await listFiles(worktreePath), ['tracked.txt']);
        });
    });

    it('keeps the commits of a base checkout', async () => {
        await withStaleRepo(async ({repoPath, siblingPath}) => {
            const {worktreePath} = await addWorktree({
                repoPath,
                name: 'stacked',
                baseCheckout: siblingPath,
            });
            assert.deepEquals(await listFiles(worktreePath), [
                'sibling.txt',
                'tracked.txt',
            ]);
        });
    });

    it('checks out an existing branch as it is', async () => {
        await withStaleRepo(async ({repoPath, siblingPath}) => {
            await git({
                cwd: siblingPath,
                args: [
                    'branch',
                    'archived',
                ],
            });
            const {worktreePath} = await addWorktree({
                repoPath,
                name: 'archived',
            });
            assert.deepEquals(
                {
                    branch: await getCurrentBranch(worktreePath),
                    files: await listFiles(worktreePath),
                },
                {
                    branch: 'archived',
                    files: [
                        'sibling.txt',
                        'tracked.txt',
                    ],
                },
            );
        });
    });

    it('removes dirty locked worktrees', async () => {
        const parent = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        const mainPath = join(parent, 'main');
        const worktreePath = join(parent, 'feature-work-item');
        try {
            await initRepo({
                parent,
                mainPath,
            });
            await git({
                cwd: mainPath,
                args: [
                    'worktree',
                    'add',
                    '../feature-work-item',
                ],
            });
            await git({
                cwd: mainPath,
                args: [
                    'worktree',
                    'lock',
                    '../feature-work-item',
                ],
            });
            await writeFile(join(worktreePath, 'tracked.txt'), 'changed\n');
            await writeFile(join(worktreePath, 'untracked.txt'), 'untracked\n');

            await removeWorktree({
                worktreePath,
            });

            const removedWorktree = await stat(worktreePath).catch(() => undefined);
            const remainingChildren = await listWorktreeChildren(parent);

            assert.deepEquals(
                {
                    removedWorktree: !!removedWorktree,
                    remainingChildren,
                },
                {
                    removedWorktree: false,
                    remainingChildren: [
                        mainPath,
                    ],
                },
            );
        } finally {
            await rm(parent, {
                recursive: true,
                force: true,
            });
        }
    });

    it('removes filesystem worktree-looking folders when git removal rejects them', async () => {
        const parent = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        const mainPath = join(parent, 'main');
        const worktreePath = join(parent, 'orphaned-worktree');
        try {
            await initRepo({
                parent,
                mainPath,
            });
            await mkdir(worktreePath);
            await writeFile(join(worktreePath, '.git'), 'gitdir: /missing/gitdir\n');
            await writeFile(join(worktreePath, 'untracked.txt'), 'untracked\n');

            await removeWorktree({
                worktreePath,
            });

            const removedWorktree = await stat(worktreePath).catch(() => undefined);
            const remainingChildren = await listWorktreeChildren(parent);

            assert.deepEquals(
                {
                    removedWorktree: !!removedWorktree,
                    remainingChildren,
                },
                {
                    removedWorktree: false,
                    remainingChildren: [
                        mainPath,
                    ],
                },
            );
        } finally {
            await rm(parent, {
                recursive: true,
                force: true,
            });
        }
    });
});

async function withUnbornCheckout(callback: (folder: string) => Promise<void>) {
    const folder = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
    try {
        await Promise.all([
            mkdir(join(folder, '.git', 'objects'), {
                recursive: true,
            }),
            mkdir(join(folder, '.git', 'refs'), {
                recursive: true,
            }),
        ]);
        await writeFile(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
        await callback(folder);
    } finally {
        forgetGitInfo(folder);
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(getGitInfo.name, () => {
    it('expires Git status by elapsed time through wall clock changes', async () => {
        await withUnbornCheckout(async (folder) => {
            let wallTime = 100_000;
            let elapsedTime = 0;
            const wallClock = mock.method(Date, 'now', () => wallTime);
            const elapsedClock = mock.method(performance, 'now', () => elapsedTime);
            try {
                const clean = await getGitInfo(folder);
                assert.isFalse(clean.dirty);
                await writeFile(join(folder, 'new.txt'), 'new\n');

                wallTime = 200_000;
                elapsedTime = 1000;
                assert.strictEquals(await getGitInfo(folder), clean);

                wallTime = 40_000;
                elapsedTime = 2000;
                assert.isTrue((await getGitInfo(folder)).dirty);
            } finally {
                wallClock.mock.restore();
                elapsedClock.mock.restore();
            }
        });
    });

    async function withCheckout(
        callback: (folder: string) => Promise<void>,
        {isUnborn}: Readonly<{isUnborn?: boolean | undefined}> = {},
    ) {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        try {
            await git({
                cwd: folder,
                args: [
                    'init',
                    '--initial-branch=main',
                ],
            });
            if (!isUnborn) {
                await git({
                    cwd: folder,
                    args: [
                        '-c',
                        'user.name=Test User',
                        '-c',
                        'user.email=test@example.com',
                        'commit',
                        '--allow-empty',
                        '-m',
                        'Initial commit',
                    ],
                });
            }
            await callback(folder);
        } finally {
            forgetGitInfo(folder);
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    }

    async function assertLocalEdits(folder: string) {
        const clean = await getGitInfo(folder);
        await writeFile(join(folder, 'new.txt'), 'new\n');
        const dirty = await getGitInfo(folder, {
            maxAge: {
                milliseconds: 0,
            },
        });
        assert.deepEquals(
            [
                clean,
                dirty,
            ],
            [
                {
                    branch: null,
                    dirty: false,
                    notPushed: false,
                },
                {
                    branch: null,
                    dirty: true,
                    notPushed: false,
                },
            ],
        );
    }

    it('shows local edits before the first commit', async () => {
        await withCheckout(async (folder) => await assertLocalEdits(folder), {
            isUnborn: true,
        });
    });

    it('shows local edits with a detached HEAD', async () => {
        await withCheckout(async (folder) => {
            await git({
                cwd: folder,
                args: [
                    'checkout',
                    '--detach',
                    'HEAD',
                ],
            });
            await assertLocalEdits(folder);
        });
    });

    it('reads the branch and dirty state when Git status exceeds the output buffer', async () => {
        await withCheckout(async (folder) => {
            const options = {
                cwd: folder,
                timeout: {
                    seconds: 5,
                },
            };
            const {stdout} = await runCommand(
                'git',
                [
                    'hash-object',
                    '-w',
                    '--stdin',
                ],
                {
                    ...options,
                    stdin: 'fixture\n',
                },
            );
            const blob = stdout.trim();
            const longName = 'a'.repeat(200);
            await runCommand(
                'git',
                [
                    'update-index',
                    '--index-info',
                ],
                {
                    ...options,
                    stdin: createArray<number, string>(4096, (index) => {
                        return `100644 ${blob}\t${index}-${longName}\n`;
                    }).join(''),
                },
            );

            assert.deepEquals(await getGitInfo(folder), {
                branch: 'main',
                dirty: true,
                notPushed: true,
            });
        });
    });

    it('counts commits as pushed when the upstream has them rebased onto a newer base', async () => {
        await withCheckout(async (folder) => {
            async function commit(fileName: string) {
                await writeFile(join(folder, fileName), `${fileName}\n`);
                await git({
                    cwd: folder,
                    args: [
                        'add',
                        fileName,
                    ],
                });
                await git({
                    cwd: folder,
                    args: [
                        '-c',
                        'user.name=Test User',
                        '-c',
                        'user.email=test@example.com',
                        'commit',
                        '-m',
                        fileName,
                    ],
                });
            }

            await git({
                cwd: folder,
                args: [
                    'switch',
                    '-c',
                    'feature',
                ],
            });
            await commit('feature.txt');
            await git({
                cwd: folder,
                args: [
                    'switch',
                    'main',
                ],
            });
            await commit('newer-base.txt');
            await git({
                cwd: folder,
                args: [
                    'switch',
                    '-c',
                    'rebased-feature',
                ],
            });
            await git({
                cwd: folder,
                args: [
                    '-c',
                    'user.name=Test User',
                    '-c',
                    'user.email=test@example.com',
                    'cherry-pick',
                    'feature',
                ],
            });
            await git({
                cwd: folder,
                args: [
                    'switch',
                    'feature',
                ],
            });
            await git({
                cwd: folder,
                args: [
                    'branch',
                    '--set-upstream-to=rebased-feature',
                ],
            });
            const rebasedUpstream = await getGitInfo(folder);
            await commit('local-only.txt');

            assert.deepEquals(
                [
                    rebasedUpstream,
                    await getGitInfo(folder, {
                        maxAge: {
                            milliseconds: 0,
                        },
                    }),
                ],
                [
                    {
                        branch: 'feature',
                        dirty: false,
                        notPushed: false,
                    },
                    {
                        branch: 'feature',
                        dirty: false,
                        notPushed: true,
                    },
                ],
            );
        });
    });

    it('serves the stored state until a fresh read, which notifies listeners', async () => {
        await withCheckout(async (folder) => {
            const changes: unknown[] = [];
            const stop = listenToGitInfoChanges((change) => {
                if (change.folder === folder) {
                    changes.push(change);
                }
            });
            try {
                const clean = await getGitInfo(folder);
                await writeFile(join(folder, 'new.txt'), 'new\n');
                const cached = getGitInfo(folder);
                assert.strictEquals(cached, clean);
                assert.deepEquals(
                    [
                        cached,
                        changes,
                    ],
                    [
                        clean,
                        [],
                    ],
                );
                const dirty = await getGitInfo(folder, {
                    maxAge: {
                        milliseconds: 0,
                    },
                });
                assert.deepEquals(changes, [
                    {
                        folder,
                        previous: clean,
                        info: dirty,
                    },
                ]);
                assert.isTrue(dirty.dirty);
            } finally {
                stop();
            }
        });
    });

    it('reads status again after forgetting a checkout mid-read', async () => {
        await withCheckout(async (folder) => {
            const pending = getGitInfo(folder);
            assert.strictEquals(getGitInfo(folder), pending);
            forgetGitInfo(folder);
            assert.isFalse((await pending).dirty);
            await writeFile(join(folder, 'new.txt'), 'new\n');

            assert.isTrue(
                (
                    await getGitInfo(folder, {
                        maxAge: {
                            hours: 1,
                        },
                    })
                ).dirty,
            );
        });
    });
});

describe(getCurrentBranch.name, () => {
    it('returns the shared branch read until it settles', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        try {
            const pending = getCurrentBranch(folder);
            const concurrent = getCurrentBranch(folder);
            assert.isNull(await pending);
            assert.strictEquals(concurrent, pending);

            const fresh = getCurrentBranch(folder);
            assert.isNull(await fresh);
            assert.notStrictEquals(fresh, pending);
        } finally {
            forgetGitInfo(folder);
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});

describe(getRepoSlug.name, () => {
    it('expires a missing origin by elapsed time through wall clock changes', async () => {
        await withUnbornCheckout(async (folder) => {
            let wallTime = 200_000;
            let elapsedTime = 0;
            const wallClock = mock.method(Date, 'now', () => wallTime);
            const elapsedClock = mock.method(performance, 'now', () => elapsedTime);
            try {
                const missing = getRepoSlug(folder);
                assert.isNull(await missing);

                wallTime = 500_000;
                elapsedTime = 60_000;
                const cached = getRepoSlug(folder);
                assert.isNull(await cached);
                assert.strictEquals(cached, missing);

                await writeFile(
                    join(folder, '.git', 'config'),
                    '[remote "origin"]\n\turl = https://github.com/example/project.git\n',
                );
                wallTime = 50_000;
                elapsedTime = 120_000;
                assert.deepEquals(await getRepoSlug(folder), {
                    owner: 'example',
                    name: 'project',
                });
            } finally {
                wallClock.mock.restore();
                elapsedClock.mock.restore();
            }
        });
    });

    it('reuses a checkout lookup during and after the Git command', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'agent-storm-git-'));
        try {
            await git({
                cwd: folder,
                args: [
                    'init',
                    '--quiet',
                ],
            });
            await git({
                cwd: folder,
                args: [
                    'config',
                    'remote.origin.url',
                    'https://github.com/example/project.git',
                ],
            });
            const slug = {
                owner: 'example',
                name: 'project',
            };
            await startPerfTrace(async (trace) => {
                const pending = getRepoSlug(folder);
                const concurrent = readRepoSlug(folder);
                assert.deepEquals(await pending, slug);
                assert.strictEquals(concurrent, pending);
                assert.strictEquals(getRepoSlug(folder), pending);
                assert.deepEquals(readRepoSlug(folder), slug);
                assert.isLengthExactly(
                    trace.spans.filter(({name}) => name === 'git remote get-url'),
                    1,
                );
            });
        } finally {
            forgetGitInfo(folder);
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});
