// cspell:word unstarted
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    LinearGrouping,
    type LinearIssueRow,
    LinearPriority,
    LinearStateType,
    type LinearWorkflowState,
} from '../linear-api.js';
import {flatIssueDisplay, groupIssues, IssueEntryKind} from './issue-groups.js';

function createState(type: LinearStateType, position: number): LinearWorkflowState {
    return {
        id: `${type}-${position}`,
        name: `${type} ${position}`,
        color: '#888888',
        type,
        position,
    };
}

const todo = createState(LinearStateType.Unstarted, 1);
const inProgress = createState(LinearStateType.Started, 1);
const inReview = createState(LinearStateType.Started, 2);

function createIssue(
    identifier: string,
    overrides: Readonly<Partial<LinearIssueRow>> = {},
): LinearIssueRow {
    return {
        id: identifier,
        identifier,
        title: `Title of ${identifier}`,
        url: `https://linear.app/example/issue/${identifier}`,
        priority: LinearPriority.None,
        createdAtMs: 0,
        updatedAtMs: 0,
        state: todo,
        labels: [],
        team: {
            id: 'team',
            key: 'ENG',
            name: 'Engineering',
        },
        subIssueCount: 0,
        closedSubIssueCount: 0,
        pullRequests: [],
        ...overrides,
    };
}

function toParent(issue: Readonly<LinearIssueRow>): NonNullable<LinearIssueRow['parent']> {
    return {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        state: issue.state,
    };
}

function summarize(groups: ReturnType<typeof groupIssues>) {
    return groups.map((group) => {
        return {
            title: group.header.title,
            count: group.count,
            subGroups: group.subGroups.map((subGroup) => {
                return {
                    title: subGroup.header.title,
                    rows: subGroup.entries.map((entry) => {
                        return entry.kind === IssueEntryKind.Issue
                            ? `${'  '.repeat(entry.depth)}${entry.issue.identifier}`
                            : `(${entry.parent.identifier})`;
                    }),
                };
            }),
        };
    });
}

describe(groupIssues.name, () => {
    it('keeps flat rows in list order without indexing issue IDs', () => {
        const parent = createIssue('ENG-1');
        const child = createIssue('ENG-2', {
            parent: toParent(parent),
        });
        let parentIdReads = 0;
        const groups = groupIssues({
            issues: [
                child,
                {
                    ...parent,
                    get id() {
                        parentIdReads++;
                        return parent.id;
                    },
                },
            ],
            display: flatIssueDisplay,
        });
        assert.deepEquals(summarize(groups), [
            {
                title: '',
                count: 2,
                subGroups: [
                    {
                        title: '',
                        rows: [
                            child.identifier,
                            parent.identifier,
                        ],
                    },
                ],
            },
        ]);
        assert.strictEquals(parentIdReads, 0);
    });

    it('orders state groups like Linear and keeps list order within a group', () => {
        assert.deepEquals(
            summarize(
                groupIssues({
                    issues: [
                        createIssue('ENG-1'),
                        createIssue('ENG-2', {
                            state: inProgress,
                        }),
                        createIssue('ENG-3', {
                            state: inReview,
                        }),
                        createIssue('ENG-4', {
                            state: inProgress,
                        }),
                    ],
                    display: {
                        ...flatIssueDisplay,
                        grouping: LinearGrouping.WorkflowState,
                    },
                }),
            ),
            [
                {
                    title: inReview.name,
                    count: 1,
                    subGroups: [
                        {
                            title: '',
                            rows: [
                                'ENG-3',
                            ],
                        },
                    ],
                },
                {
                    title: inProgress.name,
                    count: 2,
                    subGroups: [
                        {
                            title: '',
                            rows: [
                                'ENG-2',
                                'ENG-4',
                            ],
                        },
                    ],
                },
                {
                    title: todo.name,
                    count: 1,
                    subGroups: [
                        {
                            title: '',
                            rows: [
                                'ENG-1',
                            ],
                        },
                    ],
                },
            ],
        );
    });
    it('sub-groups by a label group, with the issues missing it last', () => {
        const focus = {
            id: 'focus',
            name: 'Focus',
        };
        assert.deepEquals(
            summarize(
                groupIssues({
                    issues: [
                        createIssue('ENG-1', {
                            priority: LinearPriority.High,
                        }),
                        createIssue('ENG-2', {
                            priority: LinearPriority.High,
                            labels: [
                                {
                                    id: 'today',
                                    name: '1. Today',
                                    color: '#ff0000',
                                    group: focus,
                                },
                            ],
                        }),
                        createIssue('ENG-3'),
                    ],
                    display: {
                        ...flatIssueDisplay,
                        grouping: LinearGrouping.Priority,
                        subGrouping: LinearGrouping.LabelGroup,
                        subGroupingLabelGroup: focus,
                    },
                }),
            ),
            [
                {
                    title: 'High',
                    count: 2,
                    subGroups: [
                        {
                            title: '1. Today',
                            rows: [
                                'ENG-2',
                            ],
                        },
                        {
                            title: 'No Focus',
                            rows: [
                                'ENG-1',
                            ],
                        },
                    ],
                },
                {
                    title: 'No priority',
                    count: 1,
                    subGroups: [
                        {
                            title: 'No Focus',
                            rows: [
                                'ENG-3',
                            ],
                        },
                    ],
                },
            ],
        );
    });
    it('nests sub-issues under a listed parent and adds a row for an absent one', () => {
        const listedParent = createIssue('ENG-1');
        const absentParent = createIssue('ENG-9');
        assert.deepEquals(
            summarize(
                groupIssues({
                    issues: [
                        createIssue('ENG-2', {
                            parent: toParent(listedParent),
                        }),
                        listedParent,
                        createIssue('ENG-3', {
                            parent: toParent(absentParent),
                        }),
                        createIssue('ENG-4'),
                        createIssue('ENG-5', {
                            parent: toParent(absentParent),
                        }),
                    ],
                    display: {
                        ...flatIssueDisplay,
                        isNested: true,
                        showsParents: true,
                    },
                }),
            ),
            [
                {
                    title: '',
                    count: 5,
                    subGroups: [
                        {
                            title: '',
                            rows: [
                                'ENG-1',
                                '  ENG-2',
                                '(ENG-9)',
                                '  ENG-3',
                                '  ENG-5',
                                'ENG-4',
                            ],
                        },
                    ],
                },
            ],
        );
    });
});
