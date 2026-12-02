import {definePluginApi} from '@agent-storm/common';
import {defineShape, intersectShape, nullableShape} from 'object-shape-tester';

/** The Linear plugin's id, which is also its activity's and its pane's id. */
export const linearPluginId = 'linear';

const linearIssueStateShape = defineShape({
    name: '',
    /** CSS hex color, as Linear shows the state. */
    color: '',
});

/** What a list of issues shows for each one. */
export const linearIssueSummaryShape = defineShape({
    /** Such as `ENG-123`. */
    identifier: '',
    title: '',
    url: '',
    /** Linear's own label for the issue's priority, such as `Urgent` or `No priority`. */
    priorityLabel: '',
    state: linearIssueStateShape,
    assigneeName: nullableShape(''),
});

export type LinearIssueSummary = typeof linearIssueSummaryShape.runtimeType;

const linearRelatedIssueShape = defineShape({
    /** Linear's relation type, such as `blocks`, `duplicate`, or `related`. */
    relationType: '',
    /** Whether the relation points at this issue rather than from it, as in "blocked by". */
    isInverse: false,
    issue: linearIssueSummaryShape,
});

export type LinearRelatedIssue = typeof linearRelatedIssueShape.runtimeType;

/** Everything an issue's page shows. */
export const linearIssueShape = intersectShape(
    linearIssueSummaryShape,
    defineShape({
        /** Markdown. */
        description: '',
        branchName: '',
        teamName: '',
        projectName: nullableShape(''),
        labels: [
            {
                name: '',
                color: '',
            },
        ],
        parent: nullableShape(linearIssueSummaryShape),
        children: [
            linearIssueSummaryShape,
        ],
        relations: [
            linearRelatedIssueShape,
        ],
        comments: [
            {
                id: '',
                /** Markdown. */
                body: '',
                authorName: '',
                createdAtMs: 0,
            },
        ],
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
});

export type LinearView = typeof linearViewShape.runtimeType;

/** What the user chose in the Linear settings, kept by the server part beside the API key. */
export const linearPreferencesShape = defineShape({
    /** Views whose issues flag the Build threads that name them as a priority. */
    priorityViewIds: [
        '',
    ],
    /** Lists only the starred views in the Linear tab's sidebar. */
    isFavoritesOnly: false,
});

export type LinearPreferences = typeof linearPreferencesShape.runtimeType;

const linearConnectionShape = intersectShape(
    linearPreferencesShape,
    defineShape({
        /** Empty without a saved API key, or when Linear rejected it. */
        userName: '',
        organizationName: '',
        hasApiKey: false,
        /** Why Linear rejected the saved key or couldn't be reached. Empty when it answered. */
        errorMessage: '',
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

const issueListResponseShape = defineShape({
    issues: [
        linearIssueSummaryShape,
    ],
});

/** Calls between the Linear plugin's browser part and its server part. */
export const linearApi = definePluginApi({
    pluginId: linearPluginId,
    calls: {
        readConnection: {
            requestShape: defineShape({}),
            responseShape: linearConnectionShape,
        },
        /** Saves the key once Linear accepts it. An empty key disconnects. */
        writeApiKey: {
            requestShape: defineShape({
                apiKey: '',
            }),
            responseShape: linearConnectionShape,
        },
        writePreferences: {
            requestShape: linearPreferencesShape,
            responseShape: linearConnectionShape,
        },
        /** Starred views first, in Linear's sidebar order, then the rest by name. */
        listViews: {
            requestShape: defineShape({}),
            responseShape: defineShape({
                views: [
                    linearViewShape,
                ],
            }),
        },
        readViewIssues: {
            requestShape: defineShape({
                viewId: '',
            }),
            responseShape: issueListResponseShape,
        },
        readIssue: {
            requestShape: defineShape({
                identifier: '',
            }),
            responseShape: defineShape({
                /** Null when no issue has the identifier, or the key can't see it. */
                issue: nullableShape(linearIssueShape),
            }),
        },
        searchIssues: {
            requestShape: defineShape({
                term: '',
            }),
            responseShape: issueListResponseShape,
        },
        /**
         * The issues in the priority views, and the team keys that tell a ticket id apart from
         * other text in a name.
         */
        readPriorityIssues: {
            requestShape: defineShape({}),
            responseShape: defineShape({
                teamKeys: [
                    '',
                ],
                issues: [
                    linearPriorityIssueShape,
                ],
            }),
        },
    },
});
