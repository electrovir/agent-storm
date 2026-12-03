// cspell:word unstarted
import {check} from '@augment-vir/assert';
import {
    checkValidShape,
    defineShape,
    nullableShape,
    optionalShape,
    unknownShape,
} from 'object-shape-tester';
import {
    type LinearIssueRow,
    type LinearLabel,
    LinearPriority,
    LinearPullRequestStatus,
    LinearStateType,
    type LinearUser,
    type LinearWorkflowState,
} from '../linear-api.js';

/** The fields a workflow state is read with. */
export const stateFields = 'id name color type position';

export const rawStateShape = defineShape({
    id: '',
    name: '',
    color: '',
    type: '',
    position: 0,
});

/** The fields a user is read with. */
export const userFields = 'id displayName avatarUrl';

export const rawUserShape = defineShape({
    id: '',
    displayName: '',
    avatarUrl: nullableShape(''),
});

/** The fields a label is read with. */
export const labelFields = 'id name color parent { id name }';

export const rawLabelShape = defineShape({
    id: '',
    name: '',
    color: '',
    parent: nullableShape({
        id: '',
        name: '',
    }),
});

/**
 * The fields every listed issue is read with, for an `Issue` or an `IssueSearchResult`. The nested
 * lists are kept short because each multiplies the query's cost by the page size.
 */
export const issueRowFields = `
    id
    identifier
    title
    url
    priority
    estimate
    dueDate
    createdAt
    updatedAt
    state { ${stateFields} }
    assignee { ${userFields} }
    labels(first: 20) { nodes { ${labelFields} } }
    project { id name color }
    team { id key name }
    cycle { id number name }
    parent { id identifier title state { ${stateFields} } }
    children(first: 50) { nodes { state { type } } }
    attachments(first: 10) { nodes { url title sourceType metadata } }
`;

/** An issue as {@link issueRowFields} reads it. */
export const rawIssueRowShape = defineShape({
    id: '',
    identifier: '',
    title: '',
    url: '',
    priority: 0,
    estimate: nullableShape(0),
    dueDate: nullableShape(''),
    createdAt: '',
    updatedAt: '',
    state: rawStateShape,
    assignee: nullableShape(rawUserShape),
    labels: {
        nodes: [
            rawLabelShape,
        ],
    },
    project: nullableShape({
        id: '',
        name: '',
        color: '',
    }),
    team: {
        id: '',
        key: '',
        name: '',
    },
    cycle: nullableShape({
        id: '',
        number: 0,
        name: nullableShape(''),
    }),
    parent: nullableShape({
        id: '',
        identifier: '',
        title: '',
        state: rawStateShape,
    }),
    children: {
        nodes: [
            {
                state: {
                    type: '',
                },
            },
        ],
    },
    attachments: {
        nodes: [
            {
                url: '',
                title: '',
                sourceType: nullableShape(''),
                metadata: unknownShape(),
            },
        ],
    },
});

export type RawIssueRow = typeof rawIssueRowShape.runtimeType;

/** The part of a GitHub pull request attachment's metadata the rows show. */
const pullRequestMetadataShape = defineShape({
    number: 0,
    draft: optionalShape(false, {
        alsoUndefined: true,
    }),
    mergedAt: nullableShape(''),
    closedAt: nullableShape(''),
});

function toStateType(type: string) {
    return check.isEnumValue(type, LinearStateType) ? type : LinearStateType.Unstarted;
}

export function toWorkflowState({
    type,
    ...fields
}: Readonly<typeof rawStateShape.runtimeType>): LinearWorkflowState {
    return {
        ...fields,
        type: toStateType(type),
    };
}

export function toUser(raw: Readonly<typeof rawUserShape.runtimeType>): LinearUser {
    return {
        id: raw.id,
        name: raw.displayName,
        avatarUrl: raw.avatarUrl || '',
    };
}

export function toLabel(raw: Readonly<typeof rawLabelShape.runtimeType>): LinearLabel {
    return {
        id: raw.id,
        name: raw.name,
        color: raw.color,
        group: raw.parent,
    };
}

export const closedStateTypes: ReadonlyArray<LinearStateType> = [
    LinearStateType.Completed,
    LinearStateType.Canceled,
    LinearStateType.Duplicate,
];

/** Whether an issue in a state of `type` is done with, either finished or dropped. */
export function isClosedStateType(type: LinearStateType) {
    return closedStateTypes.includes(type);
}

function findPullRequests(attachments: RawIssueRow['attachments']['nodes']) {
    return attachments.flatMap((attachment) => {
        const metadata = attachment.metadata;
        if (
            attachment.sourceType !== 'github' ||
            !attachment.url.includes('/pull/') ||
            !checkValidShape(metadata, pullRequestMetadataShape)
        ) {
            return [];
        }
        const status = metadata.mergedAt
            ? LinearPullRequestStatus.Merged
            : metadata.closedAt
              ? LinearPullRequestStatus.Closed
              : metadata.draft
                ? LinearPullRequestStatus.Draft
                : LinearPullRequestStatus.Open;
        return [
            {
                url: attachment.url,
                title: attachment.title,
                number: metadata.number,
                status,
            },
        ];
    });
}

export function toIssueRow(raw: Readonly<RawIssueRow>): LinearIssueRow {
    return {
        id: raw.id,
        identifier: raw.identifier,
        title: raw.title,
        url: raw.url,
        priority: check.isEnumValue(raw.priority, LinearPriority)
            ? raw.priority
            : LinearPriority.None,
        estimate: raw.estimate,
        dueDate: raw.dueDate,
        createdAtMs: Date.parse(raw.createdAt),
        updatedAtMs: Date.parse(raw.updatedAt),
        state: toWorkflowState(raw.state),
        assignee: raw.assignee ? toUser(raw.assignee) : undefined,
        labels: raw.labels.nodes.map(toLabel),
        project: raw.project,
        team: raw.team,
        cycle: raw.cycle
            ? {
                  ...raw.cycle,
                  name: raw.cycle.name || '',
              }
            : undefined,
        parent: raw.parent
            ? {
                  ...raw.parent,
                  state: toWorkflowState(raw.parent.state),
              }
            : undefined,
        subIssueCount: raw.children.nodes.length,
        closedSubIssueCount: raw.children.nodes.filter((child) => {
            return isClosedStateType(toStateType(child.state.type));
        }).length,
        pullRequests: findPullRequests(raw.attachments.nodes),
    };
}
