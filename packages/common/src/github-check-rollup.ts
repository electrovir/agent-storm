import {
    assertWrapValidShape,
    defineShape,
    enumShape,
    exactShape,
    nullableShape,
    partialShape,
    unionShape,
} from 'object-shape-tester';
import {
    failedCheckResults,
    RawCheckResult,
    RawCheckStatus,
    runningCheckStatuses,
} from './github-raw-enums.js';

/** Gating jobs that only go green once everything else does, so they never count as failing work. */
export const gatingCheckNames: ReadonlyArray<string> = [
    'Check Review Status',
    'All Tests Done',
    'PR Review',
];

/** An empty string for a field the check has no value for, as `gh pr view --json` prints it. */
export const rawStatusCheckShape = defineShape(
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

/** A status check rollup entry: an Actions job's `CheckRun` or a third-party `StatusContext`. */
export const rawCheckContextShape = defineShape(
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

export const rawCheckContextPageShape = defineShape({
    totalCount: 0,
    pageInfo: {
        hasNextPage: false,
        endCursor: nullableShape(''),
    },
    nodes: [
        rawCheckContextShape,
    ],
});

/** The fields of {@link rawCheckContextPageShape}, inside a `contexts` connection. */
export const checkContextFields = [
    'totalCount',
    'pageInfo { hasNextPage endCursor }',
    'nodes {',
    '  ... on CheckRun { name conclusion status startedAt detailsUrl checkSuite { workflowRun { workflow { name } } } }',
    '  ... on StatusContext { context state createdAt }',
    '}',
].join('\n');

/** Sends one GraphQL query and resolves to its `data`. */
export type GraphqlQueryRunner = (
    query: string,
    variables: Readonly<Record<string, string>>,
) => Promise<unknown>;

const moreCheckContextsResponseShape = defineShape({
    repository: nullableShape({
        object: nullableShape({
            statusCheckRollup: nullableShape({
                contexts: rawCheckContextPageShape,
            }),
        }),
    }),
});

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
export async function fetchCheckContexts({
    owner,
    repoName,
    sha,
    page,
    runQuery,
}: Readonly<{
    owner: string;
    repoName: string;
    sha: string;
    page: Readonly<typeof rawCheckContextPageShape.runtimeType>;
    runQuery: GraphqlQueryRunner;
}>) {
    const seenCursors = new Set<string>();
    const nodes = [
        ...page.nodes,
    ];
    let pageInfo = page.pageInfo;
    while (pageInfo.hasNextPage) {
        const cursor = pageInfo.endCursor;
        if (!cursor || seenCursors.has(cursor)) {
            throw new Error(
                'The GitHub cursor for the next page of PR checks is missing or repeated.',
            );
        }
        const nextPage = assertWrapValidShape(
            await runQuery(moreCheckContextsQuery, {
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
        nodes.push(...nextPage.nodes);
    }
    return nodes;
}

export function toStatusCheck({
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

export function isStatusRunning(status: RawStatusCheck['status'] | null) {
    return !!status && runningCheckStatuses[status];
}

function isRunning(statusCheck: Readonly<RawStatusCheck>) {
    return (
        isStatusRunning(statusCheck.status) ||
        (statusCheck.conclusion || statusCheck.state) === RawCheckResult.Pending
    );
}

/** Counts the latest check attempts and uses running jobs to identify stale failures. */
export function summarizeCheckRollup(rollup: ReadonlyArray<Readonly<RawStatusCheck>>) {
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
    let hasGatingFailure = false;
    for (const {latestByName, runningChecks} of checksByWorkflow.values()) {
        let hasNewerRunningCheck: ReturnType<typeof indexRunningChecks> | undefined;
        for (const [
            name,
            statusCheck,
        ] of latestByName) {
            pendingCount += isRunning(statusCheck) ? 1 : 0;
            if (gatingCheckNames.includes(name)) {
                hasGatingFailure ||= isFailed(statusCheck);
                continue;
            }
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
        hasGatingFailure,
        failingChecks: [...failingCheckNames].toSorted(),
    };
}
