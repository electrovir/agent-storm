// cspell:word unstarted
import {definePluginApi} from '@agent-storm/common';
import {
    defineShape,
    enumShape,
    intersectShape,
    nullableShape,
    optionalShape,
    partialShape,
    unionShape,
} from 'object-shape-tester';

/** The Linear plugin's id, which is also its activity's and its pane's id. */
export const linearPluginId = 'linear';

/** Linear's workflow state categories. A category Linear adds later reads as `Unstarted`. */
export enum LinearStateType {
    Triage = 'triage',
    Backlog = 'backlog',
    Unstarted = 'unstarted',
    Started = 'started',
    Completed = 'completed',
    Canceled = 'canceled',
    Duplicate = 'duplicate',
}

/** Linear's issue priorities, by the number its API uses. */
export enum LinearPriority {
    None = 0,
    Urgent = 1,
    High = 2,
    Medium = 3,
    Low = 4,
}

/**
 * The ways a list groups its issues, by the name Linear's view settings use. Groupings Linear has
 * that this plugin can't show, such as by customer, read as `None`.
 */
export enum LinearGrouping {
    WorkflowState = 'workflowState',
    Assignee = 'assignee',
    Priority = 'priority',
    Project = 'project',
    Label = 'label',
    LabelGroup = 'labelGroup',
    Team = 'team',
    Cycle = 'cycle',
    None = 'none',
}

export enum LinearPullRequestStatus {
    Open = 'open',
    Draft = 'draft',
    Merged = 'merged',
    Closed = 'closed',
}

export const linearStateShape = defineShape({
    id: '',
    name: '',
    /** CSS hex color, as Linear shows the state. */
    color: '',
    type: enumShape(LinearStateType),
    /** Orders states of the same type, as Linear's workflow settings list them. */
    position: 0,
});

export type LinearWorkflowState = typeof linearStateShape.runtimeType;

export const linearUserShape = defineShape({
    id: '',
    /** The short name Linear shows, such as `sim`. */
    name: '',
    /** Empty when the user has no picture. */
    avatarUrl: '',
});

export type LinearUser = typeof linearUserShape.runtimeType;

export const linearLabelShape = defineShape({
    id: '',
    name: '',
    color: '',
    /**
     * The label group the label is in, such as `Focus` for `1. Today`. An issue holds at most one
     * label from each group.
     */
    group: nullableShape({
        id: '',
        name: '',
    }),
});

export type LinearLabel = typeof linearLabelShape.runtimeType;

export const linearProjectShape = defineShape({
    id: '',
    name: '',
    color: '',
});

export type LinearProject = typeof linearProjectShape.runtimeType;

/** Every field an issue's row in a list can show. */
export const linearIssueRowShape = defineShape({
    id: '',
    /** Such as `ENG-123`. */
    identifier: '',
    title: '',
    url: '',
    priority: enumShape(LinearPriority),
    estimate: nullableShape(0),
    /** A calendar date, such as `2026-12-31`. */
    dueDate: nullableShape(''),
    createdAtMs: 0,
    updatedAtMs: 0,
    state: linearStateShape,
    assignee: nullableShape(linearUserShape),
    labels: [
        linearLabelShape,
    ],
    project: nullableShape(linearProjectShape),
    team: {
        id: '',
        key: '',
        name: '',
    },
    cycle: nullableShape({
        id: '',
        number: 0,
        name: '',
    }),
    parent: nullableShape({
        id: '',
        identifier: '',
        title: '',
        state: linearStateShape,
    }),
    subIssueCount: 0,
    /** Sub-issues that are done or canceled. */
    closedSubIssueCount: 0,
    pullRequests: [
        {
            url: '',
            title: '',
            number: 0,
            status: enumShape(LinearPullRequestStatus),
        },
    ],
});

export type LinearIssueRow = typeof linearIssueRowShape.runtimeType;

/**
 * How a list shows its issues: a custom view's own display settings in Linear, or this plugin's
 * defaults for other lists.
 */
export const linearDisplayShape = defineShape({
    grouping: enumShape(LinearGrouping),
    subGrouping: enumShape(LinearGrouping),
    /** For `LabelGroup` grouping, the label group whose labels name the groups. */
    groupingLabelGroup: nullableShape({
        id: '',
        name: '',
    }),
    subGroupingLabelGroup: nullableShape({
        id: '',
        name: '',
    }),
    /** Shows sub-issues under their parent when both are in the same group. */
    isNested: false,
    /** Shows a sub-issue's parent above it, greyed, when the parent isn't in the list. */
    showsParents: false,
    fields: {
        id: false,
        priority: false,
        status: false,
        labels: false,
        project: false,
        pullRequests: false,
        estimate: false,
        assignee: false,
        cycle: false,
        dueDate: false,
        dateCreated: false,
        dateUpdated: false,
    },
});

export type LinearDisplay = typeof linearDisplayShape.runtimeType;

const linearRelatedIssueShape = defineShape({
    /** Linear's relation type, such as `blocks`, `duplicate`, or `related`. */
    relationType: '',
    /** Whether the relation points at this issue rather than from it, as in "blocked by". */
    isInverse: false,
    issue: linearIssueRowShape,
});

export type LinearRelatedIssue = typeof linearRelatedIssueShape.runtimeType;

const linearCommentShape = defineShape({
    id: '',
    /** Markdown. */
    body: '',
    /** Empty for a comment from an integration. */
    authorId: '',
    authorName: '',
    createdAtMs: 0,
    /** Only a top-level comment can be resolved, which resolves its whole thread. */
    isResolved: false,
});

export type LinearComment = typeof linearCommentShape.runtimeType;

/** Everything an issue's page shows. */
export const linearIssueShape = intersectShape(
    linearIssueRowShape,
    defineShape({
        /** Markdown. */
        description: '',
        /** The git branch name Linear suggests for the issue. */
        branchName: '',
        parentRow: nullableShape(linearIssueRowShape),
        children: [
            linearIssueRowShape,
        ],
        relations: [
            linearRelatedIssueShape,
        ],
        /** Top-level comments, oldest first, each with its replies. */
        comments: [
            intersectShape(
                linearCommentShape,
                defineShape({
                    /** Oldest first. */
                    replies: [
                        linearCommentShape,
                    ],
                }),
            ),
        ],
        /**
         * Only the first page of subscribers, so use `isViewerSubscribed` to tell if the user is
         * one.
         */
        subscribers: [
            linearUserShape,
        ],
        isViewerSubscribed: false,
    }),
);

export type LinearIssue = typeof linearIssueShape.runtimeType;

/** One of the workspace's saved custom views. */
export const linearViewShape = defineShape({
    id: '',
    name: '',
    /** CSS hex color, `''` when Linear has none for the view. */
    color: '',
    /** Whether the user starred the view in Linear's sidebar. */
    isFavorite: false,
    /** The team the view belongs to. Empty for a workspace view. */
    teamId: '',
});

export type LinearView = typeof linearViewShape.runtimeType;

export enum LinearFavoriteKind {
    View = 'view',
    Project = 'project',
    Issue = 'issue',
}

/** What the user can see in Linear's sidebar. */
export const linearWorkspaceShape = defineShape({
    viewerId: '',
    unreadNotificationCount: 0,
    /** The key of every team the API key can see, not just the user's memberships. */
    teamKeys: [
        '',
    ],
    /** The teams the user is a member of, in Linear's sidebar order. */
    teams: [
        {
            id: '',
            key: '',
            name: '',
            color: '',
            /** The team's projects that aren't done or canceled. */
            projects: [
                linearProjectShape,
            ],
        },
    ],
    /** Starred views first, in Linear's sidebar order, then the rest by name. */
    views: [
        linearViewShape,
    ],
    /** The user's starred views, projects, and issues, in Linear's sidebar order. */
    favorites: [
        {
            kind: enumShape(LinearFavoriteKind),
            /** The view's or project's id, or the issue's identifier. */
            id: '',
            name: '',
            color: '',
        },
    ],
});

export type LinearWorkspace = typeof linearWorkspaceShape.runtimeType;

/** The issue lists the Linear tab shows, besides the inbox. */
export enum LinearListKind {
    View = 'view',
    Team = 'team',
    Project = 'project',
    MyIssues = 'my-issues',
}

/** Per-workspace Linear preferences, kept by the server beside the workspace's API key. */
export const linearAccountPreferencesShape = defineShape({
    /** Views whose issues flag the Build threads that name them as a priority. */
    priorityViewIds: [
        '',
    ],
    /**
     * Agent Storm folder path used as the 1-click default when starting a Build thread from an
     * issue in this workspace. Empty when no default folder is assigned.
     */
    defaultFolderPath: '',
});

export type LinearAccountPreferences = typeof linearAccountPreferencesShape.runtimeType;

/** One connected Linear workspace (organization), without its secret API key. */
export const linearAccountShape = intersectShape(
    linearAccountPreferencesShape,
    defineShape({
        /** Linear's organization id. */
        id: '',
        /** Empty when Linear rejected the saved key. */
        userName: '',
        organizationName: '',
        /** Why Linear rejected the saved key or couldn't be reached. Empty when it answered. */
        errorMessage: '',
    }),
);

export type LinearAccount = typeof linearAccountShape.runtimeType;

/** What the user chose in the Linear settings that applies across all connected workspaces. */
export const linearPreferencesShape = defineShape({
    /** Lists only the starred views in the Linear tab's sidebar. */
    isFavoritesOnly: false,
    /** The Linear tab's sidebar teams and sections the user folded, by key. */
    collapsedSidebarKeys: [
        '',
    ],
});

export type LinearPreferences = typeof linearPreferencesShape.runtimeType;

const linearConnectionShape = intersectShape(
    linearPreferencesShape,
    defineShape({
        accounts: [
            linearAccountShape,
        ],
    }),
);

export type LinearConnection = typeof linearConnectionShape.runtimeType;

/** An issue in one or more of the priority views. */
const linearPriorityIssueShape = defineShape({
    identifier: '',
    viewNames: [
        '',
    ],
});

export type LinearPriorityIssue = typeof linearPriorityIssueShape.runtimeType;

const linearPriorityShape = defineShape({
    issues: [
        linearPriorityIssueShape,
    ],
});

export type LinearPriorityState = typeof linearPriorityShape.runtimeType;

/** What the priority state holds while nothing is loaded. */
export const emptyLinearPriority: LinearPriorityState = {
    issues: [],
};

export const linearNotificationShape = defineShape({
    id: '',
    /** What happened, such as `Commented` or `Status changed`. */
    summary: '',
    actor: nullableShape(linearUserShape),
    createdAtMs: 0,
    isRead: false,
    issue: nullableShape({
        identifier: '',
        title: '',
        state: linearStateShape,
    }),
    /** Markdown of the comment the notification is about. Empty for other notifications. */
    commentBody: '',
});

export type LinearNotification = typeof linearNotificationShape.runtimeType;

/** The choices for a team's issues' fields. */
export const linearTeamOptionsShape = defineShape({
    states: [
        linearStateShape,
    ],
    members: [
        linearUserShape,
    ],
    /** The team's labels and the workspace's, without the label groups themselves. */
    labels: [
        linearLabelShape,
    ],
    /** The team's projects that aren't done or canceled. */
    projects: [
        linearProjectShape,
    ],
});

export type LinearTeamOptions = typeof linearTeamOptionsShape.runtimeType;

const optionalIssueFieldsShape = defineShape({
    stateId: optionalShape('', {
        alsoUndefined: true,
    }),
    priority: optionalShape(enumShape(LinearPriority), {
        alsoUndefined: true,
    }),
    /** `''` clears the issue's assignee. */
    assigneeId: optionalShape('', {
        alsoUndefined: true,
    }),
    /** `''` takes the issue out of its project. */
    projectId: optionalShape('', {
        alsoUndefined: true,
    }),
    /** A calendar date, such as `2026-12-31`. `''` clears the due date. */
    dueDate: optionalShape('', {
        alsoUndefined: true,
    }),
    labelIds: optionalShape(
        [
            '',
        ],
        {
            alsoUndefined: true,
        },
    ),
});

/** The fields an issue update or creation sets. A field left out keeps its value. */
export type IssueFieldChanges = typeof optionalIssueFieldsShape.runtimeType;

const loadErrorShape = defineShape({
    loadError: '',
});

const linearWorkspaceOutcomeShape = defineShape({
    accountId: '',
    outcome: unionShape(
        {
            data: linearWorkspaceShape,
        },
        loadErrorShape,
    ),
});

/** Calls between the Linear plugin's browser part and its server part. */
export const linearApi = definePluginApi({
    pluginId: linearPluginId,
    calls: {
        readConnection: {
            requestShape: defineShape({}),
            responseShape: linearConnectionShape,
        },
        /** Adds (or updates by organization id) a Linear workspace once Linear accepts its key. */
        addAccount: {
            isAdminOnly: true,
            requestShape: defineShape({
                apiKey: '',
            }),
            responseShape: linearConnectionShape,
        },
        /** Disconnects a saved Linear workspace by its account id. */
        removeAccount: {
            isAdminOnly: true,
            requestShape: defineShape({
                accountId: '',
            }),
            responseShape: linearConnectionShape,
        },
        /** Saves only the account preferences sent, keeping the rest. */
        writeAccountPreferences: {
            requestShape: intersectShape(
                defineShape({
                    accountId: '',
                }),
                partialShape(linearAccountPreferencesShape),
            ),
            responseShape: linearConnectionShape,
        },
        /** Saves only the global preferences sent, keeping the rest. */
        writePreferences: {
            requestShape: partialShape(linearPreferencesShape),
            responseShape: linearConnectionShape,
        },
        readWorkspace: {
            requestShape: defineShape({
                accountId: '',
            }),
            responseShape: linearWorkspaceShape,
        },
        readWorkspaceAndPriority: {
            requestShape: defineShape({}),
            responseShape: defineShape({
                connection: linearConnectionShape,
                workspaces: [
                    linearWorkspaceOutcomeShape,
                ],
                priority: nullableShape(
                    unionShape(
                        {
                            data: linearPriorityShape,
                        },
                        loadErrorShape,
                    ),
                ),
            }),
        },
        /**
         * A list's issues in its display order, and how to show them. Completed issues the list's
         * settings hide are left out, and reading stops early when the list is too long (see
         * `isTruncated`).
         */
        readIssueList: {
            requestShape: defineShape({
                accountId: '',
                kind: enumShape(LinearListKind),
                /** The view's, team's, or project's id. Empty for `MyIssues`. */
                id: '',
            }),
            responseShape: defineShape({
                display: linearDisplayShape,
                issues: [
                    linearIssueRowShape,
                ],
                /** Whether the list had more issues than it read. */
                isTruncated: false,
            }),
        },
        readInbox: {
            requestShape: defineShape({
                accountId: '',
            }),
            responseShape: defineShape({
                notifications: [
                    linearNotificationShape,
                ],
            }),
        },
        markNotificationRead: {
            requestShape: defineShape({
                accountId: '',
                id: '',
            }),
            responseShape: defineShape({}),
        },
        /** Forgets every Linear answer the server cached, so the next reads ask Linear again. */
        clearCache: {
            requestShape: defineShape({}),
            responseShape: defineShape({}),
        },
        readIssue: {
            requestShape: defineShape({
                /** When omitted, searches connected workspaces until the issue is found. */
                accountId: optionalShape('', {
                    alsoUndefined: true,
                }),
                identifier: '',
            }),
            responseShape: defineShape({
                /** The workspace that owns the issue. Empty when no issue matched. */
                accountId: '',
                /** Null when no issue has the identifier, or no connected key can see it. */
                issue: nullableShape(linearIssueShape),
            }),
        },
        /** The issue Linear's GitHub integration links to the pull request at `url`. */
        readPullRequestIssue: {
            requestShape: defineShape({
                url: '',
            }),
            responseShape: defineShape({
                /** The workspace that owns the linked issue. Empty when none matched. */
                accountId: '',
                /** Empty when no issue links the pull request, or no connected key can see it. */
                identifier: '',
            }),
        },
        searchIssues: {
            requestShape: defineShape({
                accountId: '',
                term: '',
            }),
            responseShape: defineShape({
                issues: [
                    linearIssueRowShape,
                ],
            }),
        },
        readTeamOptions: {
            requestShape: defineShape({
                accountId: '',
                teamId: '',
            }),
            responseShape: linearTeamOptionsShape,
        },
        /** Changes only the fields the request has. */
        updateIssue: {
            requestShape: intersectShape(
                defineShape({
                    accountId: '',
                    issueId: '',
                    title: optionalShape('', {
                        alsoUndefined: true,
                    }),
                    /** Markdown. */
                    description: optionalShape('', {
                        alsoUndefined: true,
                    }),
                }),
                optionalIssueFieldsShape,
            ),
            responseShape: defineShape({
                issue: linearIssueRowShape,
            }),
        },
        createIssue: {
            requestShape: intersectShape(
                defineShape({
                    accountId: '',
                    teamId: '',
                    title: '',
                    /** Markdown. */
                    description: '',
                }),
                optionalIssueFieldsShape,
            ),
            responseShape: defineShape({
                identifier: '',
            }),
        },
        createComment: {
            requestShape: defineShape({
                accountId: '',
                issueId: '',
                /** Markdown. */
                body: '',
                /** The top-level comment a reply goes under. Empty for a new top-level comment. */
                parentId: '',
            }),
            responseShape: defineShape({}),
        },
        updateComment: {
            requestShape: defineShape({
                accountId: '',
                commentId: '',
                /** Markdown. */
                body: '',
            }),
            responseShape: defineShape({}),
        },
        deleteComment: {
            requestShape: defineShape({
                accountId: '',
                commentId: '',
            }),
            responseShape: defineShape({}),
        },
        /** Resolves or reopens the thread a top-level comment starts. */
        writeCommentResolved: {
            requestShape: defineShape({
                accountId: '',
                commentId: '',
                isResolved: false,
            }),
            responseShape: defineShape({}),
        },
        /** Subscribes or unsubscribes the API key's user. */
        writeIssueSubscription: {
            requestShape: defineShape({
                accountId: '',
                issueId: '',
                isSubscribed: false,
            }),
            responseShape: defineShape({}),
        },
    },
});
