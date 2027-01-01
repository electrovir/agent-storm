// cspell:word unstarted
import {assertWrap, check} from '@augment-vir/assert';
import {type PartialWithUndefined} from '@augment-vir/common';
import {
    type LinearDisplay,
    LinearGrouping,
    type LinearIssueRow,
    type LinearPriority,
    LinearStateType,
    type LinearUser,
    type LinearWorkflowState,
} from '../linear-api.js';
import {priorityDetails} from './linear-priority.js';

/** A group's heading, and what its icon shows. */
export type IssueGroupHeader = Readonly<
    {
        /** Unique within its level of grouping. */
        key: string;
        title: string;
        /** Compared item by item to order the groups. */
        sortKey: ReadonlyArray<number | string>;
    } & PartialWithUndefined<{
        state: LinearWorkflowState;
        priority: LinearPriority;
        user: LinearUser;
        /** A project's, label's, or team's color. */
        color: string;
        /** For the single group of an ungrouped list, which shows no heading. */
        isHidden: boolean;
    }>
>;

export enum IssueEntryKind {
    Issue = 'issue',
    /** A greyed row for the parent of the sub-issues below it, which isn't in the group itself. */
    ParentContext = 'parent-context',
}

export type IssueEntry = Readonly<
    | {
          kind: IssueEntryKind.Issue;
          issue: LinearIssueRow;
          /** How many levels the row is indented under its parent. */
          depth: number;
      }
    | {
          kind: IssueEntryKind.ParentContext;
          parent: NonNullable<LinearIssueRow['parent']>;
      }
>;

export type IssueSubGroup = Readonly<{
    header: IssueGroupHeader;
    /** The group's issues, not counting parent rows. */
    count: number;
    entries: ReadonlyArray<IssueEntry>;
}>;

export type IssueGroup = Readonly<{
    header: IssueGroupHeader;
    count: number;
    subGroups: ReadonlyArray<IssueSubGroup>;
}>;

/** A list with no grouping and no nesting, as search results and related issues show. */
export const flatIssueDisplay: LinearDisplay = {
    grouping: LinearGrouping.None,
    subGrouping: LinearGrouping.None,
    isNested: false,
    showsParents: false,
    fields: {
        id: true,
        priority: true,
        status: true,
        labels: true,
        project: true,
        pullRequests: true,
        estimate: true,
        assignee: true,
        cycle: false,
        dueDate: true,
        dateCreated: false,
        dateUpdated: false,
    },
};

/** Where each state category's groups go, as Linear orders them. */
const stateTypeRanks: Readonly<Record<LinearStateType, number>> = {
    [LinearStateType.Triage]: 0,
    [LinearStateType.Started]: 1,
    [LinearStateType.Unstarted]: 2,
    [LinearStateType.Backlog]: 3,
    [LinearStateType.Completed]: 4,
    [LinearStateType.Canceled]: 5,
    [LinearStateType.Duplicate]: 6,
};

/** Named groups sort by name, ahead of the group for issues without a value. */
function toNamedSortKey(name: string) {
    return [
        0,
        name.toLowerCase(),
    ];
}

const missingValueSortKey = [
    1,
];

const issueGroupHeaders: Readonly<
    Record<
        LinearGrouping,
        (
            params: Readonly<{
                issue: Readonly<LinearIssueRow>;
                labelGroup: Readonly<LinearDisplay['groupingLabelGroup']>;
            }>,
        ) => ReadonlyArray<IssueGroupHeader>
    >
> = {
    [LinearGrouping.WorkflowState]({issue}) {
        return [
            {
                key: issue.state.id,
                title: issue.state.name,
                state: issue.state,
                /**
                 * Linear lists a category's later states first, such as In Review above In
                 * Progress.
                 */
                sortKey: [
                    stateTypeRanks[issue.state.type],
                    -issue.state.position,
                ],
            },
        ];
    },
    [LinearGrouping.Priority]({issue}) {
        return [
            {
                key: `${issue.priority}`,
                title: priorityDetails[issue.priority].label,
                priority: issue.priority,
                sortKey: [
                    priorityDetails[issue.priority].rank,
                ],
            },
        ];
    },
    [LinearGrouping.Assignee]({issue}) {
        return [
            issue.assignee
                ? {
                      key: issue.assignee.id,
                      title: issue.assignee.name,
                      user: issue.assignee,
                      sortKey: toNamedSortKey(issue.assignee.name),
                  }
                : {
                      key: '',
                      title: 'No assignee',
                      sortKey: missingValueSortKey,
                  },
        ];
    },
    [LinearGrouping.Project]({issue}) {
        return [
            issue.project
                ? {
                      key: issue.project.id,
                      title: issue.project.name,
                      color: issue.project.color,
                      sortKey: toNamedSortKey(issue.project.name),
                  }
                : {
                      key: '',
                      title: 'No project',
                      sortKey: missingValueSortKey,
                  },
        ];
    },
    [LinearGrouping.Label]({issue}) {
        return issue.labels.length
            ? issue.labels.map((label) => {
                  return {
                      key: label.id,
                      title: label.name,
                      color: label.color,
                      sortKey: toNamedSortKey(label.name),
                  };
              })
            : [
                  {
                      key: '',
                      title: 'No labels',
                      sortKey: missingValueSortKey,
                  },
              ];
    },
    [LinearGrouping.LabelGroup]({issue, labelGroup}) {
        const label = issue.labels.find((issueLabel) => {
            return !!labelGroup && issueLabel.group?.id === labelGroup.id;
        });
        return [
            label
                ? {
                      key: label.id,
                      title: label.name,
                      color: label.color,
                      sortKey: toNamedSortKey(label.name),
                  }
                : {
                      key: '',
                      title: `No ${labelGroup?.name || 'label'}`,
                      sortKey: missingValueSortKey,
                  },
        ];
    },
    [LinearGrouping.Team]({issue}) {
        return [
            {
                key: issue.team.id,
                title: issue.team.name,
                sortKey: toNamedSortKey(issue.team.name),
            },
        ];
    },
    [LinearGrouping.Cycle]({issue}) {
        return [
            issue.cycle
                ? {
                      key: issue.cycle.id,
                      title: issue.cycle.name || `Cycle ${issue.cycle.number}`,
                      sortKey: [
                          0,
                          issue.cycle.number,
                      ],
                  }
                : {
                      key: '',
                      title: 'No cycle',
                      sortKey: missingValueSortKey,
                  },
        ];
    },
    [LinearGrouping.None]() {
        return [
            {
                key: '',
                title: '',
                sortKey: [],
                isHidden: true,
            },
        ];
    },
};

function compareSortKeys({
    first,
    second,
}: Readonly<{first: IssueGroupHeader['sortKey']; second: IssueGroupHeader['sortKey']}>): number {
    const [
        firstPart,
        ...firstRest
    ] = first;
    const [
        secondPart,
        ...secondRest
    ] = second;
    if (firstPart == undefined || secondPart == undefined) {
        return first.length - second.length;
    }
    const comparison =
        check.isNumber(firstPart) && check.isNumber(secondPart)
            ? firstPart - secondPart
            : `${firstPart}`.localeCompare(`${secondPart}`);
    /** Recursion is why the return type is annotated. */
    return (
        comparison ||
        compareSortKeys({
            first: firstRest,
            second: secondRest,
        })
    );
}

/** Splits `issues` into groups in Linear's group order, keeping their order within each group. */
function splitIssues({
    issues,
    grouping,
    labelGroup,
}: Readonly<{
    issues: ReadonlyArray<Readonly<LinearIssueRow>>;
    grouping: LinearGrouping;
    labelGroup: Readonly<LinearDisplay['groupingLabelGroup']>;
}>) {
    const placements = issues.flatMap((issue) => {
        return issueGroupHeaders[grouping]({
            issue,
            labelGroup,
        }).map((header) => {
            return {
                header,
                issue,
            };
        });
    });
    return [
        ...Map.groupBy(placements, (placement) => placement.header.key).values(),
    ]
        .map((groupPlacements) => {
            return {
                header: assertWrap.isLengthAtLeast(groupPlacements, 1)[0].header,
                issues: groupPlacements.map((placement) => placement.issue),
            };
        })
        .toSorted((first, second) => {
            return compareSortKeys({
                first: first.header.sortKey,
                second: second.header.sortKey,
            });
        });
}

/** Rows for `issue` and, when nesting, its sub-issues in `childrenByParentId` beneath it. */
function toNestedEntries({
    issue,
    depth,
    childrenByParentId,
}: Readonly<{
    issue: Readonly<LinearIssueRow>;
    depth: number;
    childrenByParentId: ReadonlyMap<string, ReadonlyArray<Readonly<LinearIssueRow>>>;
}>): ReadonlyArray<IssueEntry> {
    /** Recursion is why the return type is annotated. */
    return [
        {
            kind: IssueEntryKind.Issue,
            issue,
            depth,
        },
        ...(childrenByParentId.get(issue.id) || []).flatMap((child) => {
            return toNestedEntries({
                issue: child,
                depth: depth + 1,
                childrenByParentId,
            });
        }),
    ];
}

/** One group's rows, with sub-issues nested and parent rows added as the display asks. */
function toEntries({
    issues,
    display,
}: Readonly<{
    issues: ReadonlyArray<Readonly<LinearIssueRow>>;
    display: Readonly<LinearDisplay>;
}>) {
    if (!display.isNested && !display.showsParents) {
        return issues.map((issue) => {
            return {
                kind: IssueEntryKind.Issue,
                issue,
                depth: 0,
            } satisfies IssueEntry;
        });
    }
    const issueIds = new Set(issues.map((issue) => issue.id));
    function isNestedUnderParent(issue: Readonly<LinearIssueRow>) {
        return display.isNested && !!issue.parent && issueIds.has(issue.parent.id);
    }
    function findAbsentParent(issue: Readonly<LinearIssueRow>) {
        return display.showsParents && issue.parent && !issueIds.has(issue.parent.id)
            ? issue.parent
            : undefined;
    }
    const childrenByParentId = Map.groupBy(
        issues.filter(isNestedUnderParent),
        (issue) => issue.parent?.id || '',
    );
    const topIssues = issues.filter((issue) => !isNestedUnderParent(issue));
    const siblingsByAbsentParentId = Map.groupBy(
        topIssues.filter((issue) => findAbsentParent(issue)),
        (issue) => findAbsentParent(issue)?.id || '',
    );
    return topIssues.flatMap((issue): ReadonlyArray<IssueEntry> => {
        const absentParent = findAbsentParent(issue);
        if (!absentParent) {
            return toNestedEntries({
                issue,
                depth: 0,
                childrenByParentId,
            });
        }
        const siblings = siblingsByAbsentParentId.get(absentParent.id) || [];
        /** Siblings all show under the first one's parent row. */
        if (siblings[0] !== issue) {
            return [];
        }
        return [
            {
                kind: IssueEntryKind.ParentContext,
                parent: absentParent,
            },
            ...siblings.flatMap((sibling) => {
                return toNestedEntries({
                    issue: sibling,
                    depth: 1,
                    childrenByParentId,
                });
            }),
        ];
    });
}

/**
 * `issues` arranged as `display` asks: in groups and sub-groups, in Linear's group order, with
 * sub-issues nested and absent parents shown. An ungrouped list is one group with a hidden header,
 * and likewise for its sub-groups. An issue with several labels shows in each of their groups.
 */
export function groupIssues({
    issues,
    display,
}: Readonly<{
    /** In the list's order, which each group keeps. */
    issues: ReadonlyArray<Readonly<LinearIssueRow>>;
    display: Readonly<LinearDisplay>;
}>) {
    return splitIssues({
        issues,
        grouping: display.grouping,
        labelGroup: display.groupingLabelGroup,
    }).map((group) => {
        return {
            header: group.header,
            count: group.issues.length,
            subGroups: splitIssues({
                issues: group.issues,
                grouping: display.subGrouping,
                labelGroup: display.subGroupingLabelGroup,
            }).map((subGroup) => {
                return {
                    header: subGroup.header,
                    count: subGroup.issues.length,
                    entries: toEntries({
                        issues: subGroup.issues,
                        display,
                    }),
                };
            }),
        };
    });
}
