import {assertWrap, check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    getObjectTypedKeys,
    log,
    type MaybePromise,
    omitObjectKeys,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {getNowInUtcTimezone, toUtcIsoString} from 'date-vir';
import {defineShape, intersectShape, nullableShape} from 'object-shape-tester';
import {
    type IssueFieldChanges,
    type LinearComment,
    type LinearDisplay,
    LinearFavoriteKind,
    LinearGrouping,
    type LinearIssue,
    type LinearIssueRow,
    LinearListKind,
    type LinearNotification,
    type LinearPriorityIssue,
    type LinearTeamOptions,
    type LinearView,
    type LinearWorkspace,
} from '../linear-api.js';
import {parseTicketId} from '../util/ticket-ids.js';
import {queryLinear} from './linear-graphql.js';
import {
    closedStateTypes,
    issueRowFields,
    labelFields,
    type RawIssueRow,
    rawIssueRowShape,
    rawLabelShape,
    rawStateShape,
    rawUserShape,
    stateFields,
    toIssueRow,
    toLabel,
    toUser,
    toWorkflowState,
    userFields,
} from './linear-issue-rows.js';

const nameCollator = new Intl.Collator(undefined, {
    sensitivity: 'base',
});

/** The user and workspace that own `apiKey`. Throws when Linear rejects the key. */
export async function readViewer(apiKey: string) {
    const data = await queryLinear({
        apiKey,
        query: 'query { viewer { name } organization { id name } }',
        variables: {},
        dataShape: defineShape({
            viewer: {
                name: '',
            },
            organization: {
                id: '',
                name: '',
            },
        }),
    });
    return {
        userName: data.viewer.name,
        organizationId: data.organization.id,
        organizationName: data.organization.name,
    };
}

const rawFavoriteShape = defineShape({
    sortOrder: 0,
    parent: nullableShape({
        sortOrder: 0,
    }),
    customView: nullableShape({
        id: '',
        name: '',
        color: nullableShape(''),
    }),
    project: nullableShape({
        id: '',
        name: '',
        color: '',
    }),
    issue: nullableShape({
        identifier: '',
        title: '',
    }),
});

/**
 * Orders favorites as Linear's sidebar does: a favorite in a sidebar folder sorts within that
 * folder, which sorts among the top-level favorites.
 */
function compareFavorites({
    first,
    second,
}: Readonly<{
    first: Readonly<typeof rawFavoriteShape.runtimeType>;
    second: Readonly<typeof rawFavoriteShape.runtimeType>;
}>) {
    return (
        (first.parent?.sortOrder ?? first.sortOrder) -
            (second.parent?.sortOrder ?? second.sortOrder) ||
        (first.parent ? first.sortOrder : -Infinity) -
            (second.parent ? second.sortOrder : -Infinity)
    );
}

function toFavorite(raw: Readonly<typeof rawFavoriteShape.runtimeType>) {
    if (raw.customView) {
        return [
            {
                kind: LinearFavoriteKind.View,
                id: raw.customView.id,
                name: raw.customView.name,
                color: raw.customView.color || '',
            },
        ];
    } else if (raw.project) {
        return [
            {
                kind: LinearFavoriteKind.Project,
                ...raw.project,
            },
        ];
    } else if (raw.issue) {
        return [
            {
                kind: LinearFavoriteKind.Issue,
                id: raw.issue.identifier,
                name: raw.issue.title,
                color: '',
            },
        ];
    } else {
        /** Favorites this plugin can't open, such as documents and folders. */
        return [];
    }
}

export async function readWorkspace(apiKey: string): Promise<LinearWorkspace> {
    const data = await queryLinear({
        apiKey,
        query: `query {
            viewer {
                id
                teamMemberships(first: 50) { nodes { sortOrder team {
                    id key name color
                    projects(first: 50, filter: {status: {type: {nin: ["completed", "canceled"]}}}) {
                        nodes { id name color }
                    }
                } } }
            }
            teams(first: 250) { nodes { key } }
            customViews(first: 250) { nodes { id name color team { id } } }
            favorites(first: 250) { nodes {
                sortOrder parent { sortOrder }
                customView { id name color } project { id name color } issue { identifier title }
            } }
            notificationsUnreadCount
        }`,
        variables: {},
        dataShape: defineShape({
            viewer: {
                id: '',
                teamMemberships: {
                    nodes: [
                        {
                            sortOrder: 0,
                            team: {
                                id: '',
                                key: '',
                                name: '',
                                color: nullableShape(''),
                                projects: {
                                    nodes: [
                                        {
                                            id: '',
                                            name: '',
                                            color: '',
                                        },
                                    ],
                                },
                            },
                        },
                    ],
                },
            },
            teams: {
                nodes: [
                    {
                        key: '',
                    },
                ],
            },
            customViews: {
                nodes: [
                    {
                        id: '',
                        name: '',
                        color: nullableShape(''),
                        team: nullableShape({
                            id: '',
                        }),
                    },
                ],
            },
            favorites: {
                nodes: [
                    rawFavoriteShape,
                ],
            },
            notificationsUnreadCount: 0,
        }),
    });
    const favorites = data.favorites.nodes.toSorted((first, second) => {
        return compareFavorites({
            first,
            second,
        });
    });
    const favoriteViewIds = favorites.flatMap((favorite) => {
        return favorite.customView
            ? [
                  favorite.customView.id,
              ]
            : [];
    });
    return {
        viewerId: data.viewer.id,
        unreadNotificationCount: data.notificationsUnreadCount,
        teamKeys: data.teams.nodes.map((team) => team.key),
        teams: data.viewer.teamMemberships.nodes
            .toSorted((first, second) => first.sortOrder - second.sortOrder)
            .map((membership) => {
                return {
                    ...membership.team,
                    color: membership.team.color || '',
                    projects: membership.team.projects.nodes.toSorted((first, second) => {
                        return nameCollator.compare(first.name, second.name);
                    }),
                };
            }),
        views: data.customViews.nodes
            .map((view): LinearView => {
                return {
                    id: view.id,
                    name: view.name,
                    color: view.color || '',
                    isFavorite: favoriteViewIds.includes(view.id),
                    teamId: view.team?.id || '',
                };
            })
            .toSorted((first, second) => {
                const firstIndex = favoriteViewIds.indexOf(first.id);
                const secondIndex = favoriteViewIds.indexOf(second.id);
                if (first.isFavorite && second.isFavorite) {
                    return firstIndex - secondIndex;
                } else if (first.isFavorite || second.isFavorite) {
                    return first.isFavorite ? -1 : 1;
                } else {
                    return nameCollator.compare(first.name, second.name);
                }
            }),
        favorites: favorites.flatMap(toFavorite),
    };
}

/** A custom view's display settings, as Linear stores them. Any of them may be unset. */
const rawViewPreferencesShape = defineShape({
    issueGrouping: nullableShape(''),
    issueSubGrouping: nullableShape(''),
    issueGroupingLabelGroupId: nullableShape(''),
    issueSubGroupingLabelGroupId: nullableShape(''),
    viewOrdering: nullableShape(''),
    viewOrderingDirection: nullableShape(''),
    issueNesting: nullableShape(''),
    showCompletedIssues: nullableShape(''),
    showParents: nullableShape(false),
    showSubIssues: nullableShape(false),
    fieldId: nullableShape(false),
    fieldPriority: nullableShape(false),
    fieldStatus: nullableShape(false),
    fieldLabels: nullableShape(false),
    fieldProject: nullableShape(false),
    fieldPullRequests: nullableShape(false),
    fieldEstimate: nullableShape(false),
    fieldAssignee: nullableShape(false),
    fieldCycle: nullableShape(false),
    fieldDueDate: nullableShape(false),
    fieldDateCreated: nullableShape(false),
    fieldDateUpdated: nullableShape(false),
});

type RawViewPreferences = typeof rawViewPreferencesShape.runtimeType;

/** How lists that aren't custom views show their issues, close to Linear's own defaults. */
const defaultViewPreferences = {
    issueGrouping: LinearGrouping.WorkflowState,
    issueSubGrouping: LinearGrouping.None,
    issueGroupingLabelGroupId: null,
    issueSubGroupingLabelGroupId: null,
    viewOrdering: 'priority',
    viewOrderingDirection: null,
    issueNesting: 'showAll',
    showCompletedIssues: 'week',
    showParents: true,
    showSubIssues: true,
    fieldId: true,
    fieldPriority: true,
    fieldStatus: true,
    fieldLabels: true,
    fieldProject: true,
    fieldPullRequests: true,
    fieldEstimate: true,
    fieldAssignee: true,
    fieldCycle: true,
    fieldDueDate: true,
    fieldDateCreated: true,
    fieldDateUpdated: false,
} satisfies Required<RawViewPreferences>;

const viewPreferencesFields = getObjectTypedKeys(defaultViewPreferences).join(' ');

/** The orderings a view's settings can pick, by the name Linear stores. */
enum ViewOrdering {
    Manual = 'manual',
    Priority = 'priority',
    DateUpdated = 'dateUpdated',
    DateCreated = 'dateCreated',
    DueDate = 'dueDate',
    Title = 'title',
    Estimate = 'estimate',
}

const viewOrderingSorts: Record<
    ViewOrdering,
    {
        /** The `IssueSortInput` key. */
        sortKey: string;
        isDescendingByDefault: boolean;
    }
> = {
    [ViewOrdering.Manual]: {
        sortKey: 'manual',
        isDescendingByDefault: false,
    },
    /** Descending puts urgent first and no priority last. */
    [ViewOrdering.Priority]: {
        sortKey: 'priority',
        isDescendingByDefault: true,
    },
    [ViewOrdering.DateUpdated]: {
        sortKey: 'updatedAt',
        isDescendingByDefault: true,
    },
    [ViewOrdering.DateCreated]: {
        sortKey: 'createdAt',
        isDescendingByDefault: true,
    },
    [ViewOrdering.DueDate]: {
        sortKey: 'dueDate',
        isDescendingByDefault: false,
    },
    [ViewOrdering.Title]: {
        sortKey: 'title',
        isDescendingByDefault: false,
    },
    [ViewOrdering.Estimate]: {
        sortKey: 'estimate',
        isDescendingByDefault: true,
    },
};

function toIssueSort({viewOrdering, viewOrderingDirection}: Readonly<RawViewPreferences>) {
    const sort =
        viewOrderingSorts[
            check.isEnumValue(viewOrdering, ViewOrdering) ? viewOrdering : ViewOrdering.Priority
        ];
    const isDescending = viewOrderingDirection
        ? viewOrderingDirection === 'desc'
        : sort.isDescendingByDefault;
    return [
        {
            [sort.sortKey]: {
                order: isDescending ? 'Descending' : 'Ascending',
            },
        },
    ];
}

type IssueFilter = Readonly<Record<string, unknown>>;

const openIssueFilter: IssueFilter = {
    state: {
        type: {
            nin: closedStateTypes,
        },
    },
};

function toClosedSinceFilter(duration: string): IssueFilter {
    return {
        or: [
            openIssueFilter,
            {
                completedAt: {
                    gt: duration,
                },
            },
            {
                canceledAt: {
                    gt: duration,
                },
            },
        ],
    };
}

/** Which closed issues a view's settings show, by the name Linear stores. */
enum ShownCompletedIssues {
    All = 'all',
    None = 'none',
    Day = 'day',
    Week = 'week',
    Month = 'month',
    CurrentCycle = 'currentCycle',
}

const shownCompletedIssueFilters: Record<ShownCompletedIssues, IssueFilter | undefined> = {
    [ShownCompletedIssues.All]: undefined,
    [ShownCompletedIssues.None]: openIssueFilter,
    /** Linear's filters take ISO 8601 durations as times relative to now. */
    [ShownCompletedIssues.Day]: toClosedSinceFilter('-P1D'),
    [ShownCompletedIssues.Week]: toClosedSinceFilter('-P1W'),
    [ShownCompletedIssues.Month]: toClosedSinceFilter('-P1M'),
    [ShownCompletedIssues.CurrentCycle]: {
        or: [
            openIssueFilter,
            {
                cycle: {
                    isActive: {
                        eq: true,
                    },
                },
            },
        ],
    },
};

function toIssueFilters({showCompletedIssues, showSubIssues}: Readonly<RawViewPreferences>) {
    const completedFilter = check.isEnumValue(showCompletedIssues, ShownCompletedIssues)
        ? shownCompletedIssueFilters[showCompletedIssues]
        : undefined;
    return [
        ...(completedFilter
            ? [
                  completedFilter,
              ]
            : []),
        ...(showSubIssues === false
            ? [
                  {
                      parent: {
                          null: true,
                      },
                  },
              ]
            : []),
    ];
}

function toGrouping(grouping: string | null | undefined) {
    return check.isEnumValue(grouping, LinearGrouping) ? grouping : LinearGrouping.None;
}

/** A label group's name. Undefined without an id, or when the group is gone. */
async function readLabelGroup({
    apiKey,
    id,
}: Readonly<{
    apiKey: string;
    id: string | null | undefined;
}>) {
    if (!id) {
        return undefined;
    }
    try {
        const data = await queryLinear({
            apiKey,
            query: 'query ($id: String!) { issueLabel(id: $id) { id name } }',
            variables: {
                id,
            },
            dataShape: defineShape({
                issueLabel: {
                    id: '',
                    name: '',
                },
            }),
        });
        return data.issueLabel;
    } catch (error) {
        log.warning(`Skipping Linear label group '${id}': ${extractErrorMessage(error)}`);
        return undefined;
    }
}

async function toDisplay({
    apiKey,
    preferences,
}: Readonly<{
    apiKey: string;
    preferences: Readonly<RawViewPreferences>;
}>): Promise<LinearDisplay> {
    const [
        groupingLabelGroup,
        subGroupingLabelGroup,
    ] = await Promise.all([
        readLabelGroup({
            apiKey,
            id: preferences.issueGroupingLabelGroupId,
        }),
        readLabelGroup({
            apiKey,
            id: preferences.issueSubGroupingLabelGroupId,
        }),
    ]);
    return {
        grouping: toGrouping(preferences.issueGrouping),
        subGrouping: toGrouping(preferences.issueSubGrouping),
        groupingLabelGroup,
        subGroupingLabelGroup,
        isNested: !!preferences.issueNesting && preferences.issueNesting !== 'none',
        showsParents: preferences.showParents ?? defaultViewPreferences.showParents,
        fields: {
            id: preferences.fieldId ?? defaultViewPreferences.fieldId,
            priority: preferences.fieldPriority ?? defaultViewPreferences.fieldPriority,
            status: preferences.fieldStatus ?? defaultViewPreferences.fieldStatus,
            labels: preferences.fieldLabels ?? defaultViewPreferences.fieldLabels,
            project: preferences.fieldProject ?? defaultViewPreferences.fieldProject,
            pullRequests: preferences.fieldPullRequests ?? defaultViewPreferences.fieldPullRequests,
            estimate: preferences.fieldEstimate ?? defaultViewPreferences.fieldEstimate,
            assignee: preferences.fieldAssignee ?? defaultViewPreferences.fieldAssignee,
            cycle: preferences.fieldCycle ?? defaultViewPreferences.fieldCycle,
            dueDate: preferences.fieldDueDate ?? defaultViewPreferences.fieldDueDate,
            dateCreated: preferences.fieldDateCreated ?? defaultViewPreferences.fieldDateCreated,
            dateUpdated: preferences.fieldDateUpdated ?? defaultViewPreferences.fieldDateUpdated,
        },
    };
}

const issuePageShape = defineShape({
    pageInfo: {
        hasNextPage: false,
        endCursor: nullableShape(''),
    },
    nodes: [
        rawIssueRowShape,
    ],
});

type IssuePage = typeof issuePageShape.runtimeType;

type IssuePageRequest = Readonly<{
    apiKey: string;
    /** The view's, team's, or project's id. */
    id: string;
    after: string | undefined;
    filters: ReadonlyArray<IssueFilter>;
    sort: ReadonlyArray<IssueFilter>;
}>;

/**
 * Each page multiplies the nested lists in {@link issueRowFields}, so a larger page can pass
 * Linear's per-query complexity limit.
 */
const issuePageFields = `(first: 100, after: $after, filter: $filter, sort: $sort) {
    pageInfo { hasNextPage endCursor }
    nodes { ${issueRowFields} }
}`;

async function readIssuesPage({apiKey, after, filters, sort}: Omit<IssuePageRequest, 'id'>) {
    const data = await queryLinear({
        apiKey,
        query: `query ($after: String, $filter: IssueFilter, $sort: [IssueSortInput!]) {
            issues${issuePageFields}
        }`,
        variables: {
            after,
            filter: {
                and: filters,
            },
            sort,
        },
        dataShape: defineShape({
            issues: issuePageShape,
        }),
    });
    return data.issues;
}

/** A list source for lists that aren't custom views: the default display, narrowed by `toFilter`. */
function filteredListSource(toFilter: (request: IssuePageRequest) => IssueFilter) {
    return {
        readPreferences() {
            return defaultViewPreferences;
        },
        async readPage(request: IssuePageRequest) {
            return await readIssuesPage({
                ...request,
                filters: [
                    toFilter(request),
                    ...request.filters,
                ],
            });
        },
    };
}

/** What each kind of list reads: its display settings, and a page of its issues. */
const issueListSources: Record<
    LinearListKind,
    {
        readPreferences(
            params: Readonly<{
                apiKey: string;
                id: string;
            }>,
        ): MaybePromise<RawViewPreferences>;
        readPage: (request: IssuePageRequest) => Promise<IssuePage>;
    }
> = {
    [LinearListKind.View]: {
        async readPreferences({apiKey, id}) {
            const data = await queryLinear({
                apiKey,
                query: `query ($id: String!) {
                    customView(id: $id) { viewPreferencesValues { ${viewPreferencesFields} } }
                }`,
                variables: {
                    id,
                },
                dataShape: defineShape({
                    customView: {
                        viewPreferencesValues: nullableShape(rawViewPreferencesShape),
                    },
                }),
            });
            return data.customView.viewPreferencesValues || defaultViewPreferences;
        },
        async readPage({apiKey, id, after, filters, sort}) {
            const data = await queryLinear({
                apiKey,
                query: `query ($id: String!, $after: String, $filter: IssueFilter, $sort: [IssueSortInput!]) {
                    customView(id: $id) { issues${issuePageFields} }
                }`,
                variables: {
                    id,
                    after,
                    filter: filters.length
                        ? {
                              and: filters,
                          }
                        : undefined,
                    sort,
                },
                dataShape: defineShape({
                    customView: {
                        issues: issuePageShape,
                    },
                }),
            });
            return data.customView.issues;
        },
    },
    [LinearListKind.Team]: filteredListSource(({id}) => {
        return {
            team: {
                id: {
                    eq: id,
                },
            },
        };
    }),
    [LinearListKind.Project]: filteredListSource(({id}) => {
        return {
            project: {
                id: {
                    eq: id,
                },
            },
        };
    }),
    [LinearListKind.MyIssues]: filteredListSource(() => {
        return {
            assignee: {
                isMe: {
                    eq: true,
                },
            },
        };
    }),
};

const maxIssuePages = 5;

/**
 * Reads pages until the list ends or {@link maxIssuePages} are read. The return type is written out
 * because the function is recursive.
 */
async function readIssuePages({
    readPage,
    request,
    pageIndex,
}: Readonly<{
    readPage: (request: IssuePageRequest) => Promise<IssuePage>;
    request: IssuePageRequest;
    pageIndex: number;
}>): Promise<{
    issues: RawIssueRow[];
    isTruncated: boolean;
}> {
    const page = await readPage(request);
    const isLastPage = !page.pageInfo.hasNextPage || !page.pageInfo.endCursor;
    if (isLastPage || pageIndex + 1 >= maxIssuePages) {
        return {
            issues: page.nodes,
            isTruncated: !isLastPage,
        };
    }
    const rest = await readIssuePages({
        readPage,
        request: {
            ...request,
            after: page.pageInfo.endCursor || undefined,
        },
        pageIndex: pageIndex + 1,
    });
    return {
        issues: [
            ...page.nodes,
            ...rest.issues,
        ],
        isTruncated: rest.isTruncated,
    };
}

export async function readIssueList({
    apiKey,
    kind,
    id,
}: Readonly<{
    apiKey: string;
    kind: LinearListKind;
    id: string;
}>) {
    const source = issueListSources[kind];
    const preferences = await source.readPreferences({
        apiKey,
        id,
    });
    const [
        display,
        pages,
    ] = await Promise.all([
        toDisplay({
            apiKey,
            preferences,
        }),
        readIssuePages({
            readPage: source.readPage,
            request: {
                apiKey,
                id,
                after: undefined,
                filters: toIssueFilters(preferences),
                sort: toIssueSort(preferences),
            },
            pageIndex: 0,
        }),
    ]);
    return {
        display,
        issues: pages.issues.map(toIssueRow),
        isTruncated: pages.isTruncated,
    };
}

/** A notification type, such as `issueStatusChanged`, as words, such as `Status changed`. */
function toNotificationSummary(type: string) {
    const words = type
        .replace(/^issue/, '')
        .replaceAll(/([A-Z])/g, ' $1')
        .trim()
        .toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

export async function readInbox(apiKey: string) {
    const data = await queryLinear({
        apiKey,
        query: `query {
            notifications(first: 50) { nodes {
                id type readAt createdAt
                actor { ${userFields} }
                ... on IssueNotification {
                    issue { identifier title state { ${stateFields} } }
                    comment { body }
                }
            } }
        }`,
        variables: {},
        dataShape: defineShape({
            notifications: {
                nodes: [
                    {
                        id: '',
                        type: '',
                        readAt: nullableShape(''),
                        createdAt: '',
                        actor: nullableShape(rawUserShape),
                        /** Absent on notifications that aren't about an issue. */
                        issue: nullableShape({
                            identifier: '',
                            title: '',
                            state: rawStateShape,
                        }),
                        comment: nullableShape({
                            body: '',
                        }),
                    },
                ],
            },
        }),
    });
    return data.notifications.nodes
        .map((notification): LinearNotification => {
            return {
                id: notification.id,
                summary: toNotificationSummary(notification.type),
                actor: notification.actor ? toUser(notification.actor) : undefined,
                createdAtMs: Date.parse(notification.createdAt),
                isRead: !!notification.readAt,
                issue: notification.issue
                    ? {
                          ...notification.issue,
                          state: toWorkflowState(notification.issue.state),
                      }
                    : undefined,
                commentBody: notification.comment?.body || '',
            };
        })
        .toSorted((first, second) => second.createdAtMs - first.createdAtMs);
}

export async function markNotificationRead({
    apiKey,
    id,
}: Readonly<{
    apiKey: string;
    id: string;
}>) {
    await queryLinearMutation({
        apiKey,
        mutation: 'notificationUpdate',
        query: `mutation ($id: String!, $readAt: DateTime!) {
            notificationUpdate(id: $id, input: {readAt: $readAt}) { success }
        }`,
        variables: {
            id,
            readAt: toUtcIsoString(getNowInUtcTimezone()),
        },
    });
}

const issueRowListShape = defineShape({
    nodes: [
        rawIssueRowShape,
    ],
});

/** Linear's best matches for `term`, as its search box finds them. */
export async function searchIssues({
    apiKey,
    term,
}: Readonly<{
    apiKey: string;
    term: string;
}>) {
    const data = await queryLinear({
        apiKey,
        query: `query ($term: String!) {
            searchIssues(term: $term, first: 25) { nodes { ${issueRowFields} } }
        }`,
        variables: {
            term,
        },
        dataShape: defineShape({
            searchIssues: issueRowListShape,
        }),
    });
    return data.searchIssues.nodes.map(toIssueRow);
}

/**
 * The issue with `identifier`, such as `ENG-123`. Undefined when no issue has it or the key can't
 * see it.
 */
export async function readIssue({
    apiKey,
    identifier,
}: Readonly<{
    apiKey: string;
    identifier: string;
}>): Promise<LinearIssue | undefined> {
    const ticketId = parseTicketId(identifier);
    if (!ticketId) {
        return undefined;
    }
    /**
     * Filtering by team and number finds nothing for an unknown id, where `issue(id:)` answers it
     * with an error. The sub-issue rows need an alias because the row fields already read
     * `children` with other arguments.
     */
    const data = await queryLinear({
        apiKey,
        query: `query ($teamKey: String!, $number: Float!) {
            issues(first: 1, filter: {team: {key: {eq: $teamKey}}, number: {eq: $number}}) {
                nodes {
                    ${issueRowFields}
                    description
                    branchName
                    parentRow: parent { ${issueRowFields} }
                    childRows: children(first: 25) { nodes { ${issueRowFields} } }
                    relations(first: 25) { nodes { type relatedIssue { ${issueRowFields} } } }
                    inverseRelations(first: 25) { nodes { type issue { ${issueRowFields} } } }
                    comments(first: 100) { nodes { id body createdAt resolvedAt parent { id } user { id displayName } } }
                    subscribers(first: 50) { nodes { ${userFields} } }
                    viewerSubscribers: subscribers(first: 1, filter: {isMe: {eq: true}}) { nodes { id } }
                }
            }
        }`,
        variables: ticketId,
        dataShape: defineShape({
            issues: {
                nodes: [
                    intersectShape(rawIssueRowShape, {
                        description: nullableShape(''),
                        branchName: '',
                        parentRow: nullableShape(rawIssueRowShape),
                        childRows: issueRowListShape,
                        relations: {
                            nodes: [
                                {
                                    type: '',
                                    relatedIssue: rawIssueRowShape,
                                },
                            ],
                        },
                        inverseRelations: {
                            nodes: [
                                {
                                    type: '',
                                    issue: rawIssueRowShape,
                                },
                            ],
                        },
                        comments: {
                            nodes: [
                                {
                                    id: '',
                                    body: '',
                                    createdAt: '',
                                    resolvedAt: nullableShape(''),
                                    parent: nullableShape({
                                        id: '',
                                    }),
                                    user: nullableShape({
                                        id: '',
                                        displayName: '',
                                    }),
                                },
                            ],
                        },
                        subscribers: {
                            nodes: [
                                rawUserShape,
                            ],
                        },
                        viewerSubscribers: {
                            nodes: [
                                {
                                    id: '',
                                },
                            ],
                        },
                    }),
                ],
            },
        }),
    });
    const raw = data.issues.nodes[0];
    if (!raw) {
        return undefined;
    }
    return {
        ...toIssueRow(raw),
        description: raw.description || '',
        branchName: raw.branchName,
        parentRow: raw.parentRow ? toIssueRow(raw.parentRow) : undefined,
        children: raw.childRows.nodes.map(toIssueRow),
        relations: [
            ...raw.relations.nodes.map((relation) => {
                return {
                    relationType: relation.type,
                    isInverse: false,
                    issue: toIssueRow(relation.relatedIssue),
                };
            }),
            ...raw.inverseRelations.nodes.map((relation) => {
                return {
                    relationType: relation.type,
                    isInverse: true,
                    issue: toIssueRow(relation.issue),
                };
            }),
        ],
        comments: toCommentThreads(
            raw.comments.nodes.map((comment) => {
                return {
                    id: comment.id,
                    body: comment.body,
                    /** Comments from integrations have no user. */
                    authorId: comment.user?.id || '',
                    authorName: comment.user?.displayName || 'Integration',
                    createdAtMs: Date.parse(comment.createdAt),
                    isResolved: !!comment.resolvedAt,
                    parentId: comment.parent?.id || '',
                };
            }),
        ),
        subscribers: raw.subscribers.nodes.map(toUser),
        isViewerSubscribed: !!raw.viewerSubscribers.nodes.length,
    };
}

/**
 * The identifier of the issue with an attachment at `url`, such as the pull request Linear's GitHub
 * integration links. Empty when no issue has one.
 */
export async function readPullRequestIssue({
    apiKey,
    url,
}: Readonly<{
    apiKey: string;
    url: string;
}>) {
    const data = await queryLinear({
        apiKey,
        query: `query ($url: String!) {
            attachmentsForURL(url: $url, first: 1) { nodes { issue { identifier } } }
        }`,
        variables: {
            url,
        },
        dataShape: defineShape({
            attachmentsForURL: {
                nodes: [
                    {
                        issue: {
                            identifier: '',
                        },
                    },
                ],
            },
        }),
    });
    return data.attachmentsForURL.nodes[0]?.issue.identifier || '';
}

/**
 * Groups an issue's comments into threads, oldest first. A reply whose top-level comment wasn't
 * read, because the issue has more comments than one read returns, shows as its own thread.
 */
export function toCommentThreads(
    comments: ReadonlyArray<
        Readonly<LinearComment> &
            Readonly<{
                /** Empty for a top-level comment. */
                parentId: string;
            }>
    >,
) {
    const sorted = comments.toSorted((first, second) => first.createdAtMs - second.createdAtMs);
    const readIds = sorted.map((comment) => comment.id);
    return sorted
        .filter((comment) => !readIds.includes(comment.parentId))
        .map((thread) => {
            return {
                ...omitObjectKeys(thread, [
                    'parentId',
                ]),
                replies: sorted
                    .filter((reply) => reply.parentId === thread.id)
                    .map((reply) => {
                        return omitObjectKeys(reply, [
                            'parentId',
                        ]);
                    }),
            };
        });
}

export async function readTeamOptions({
    apiKey,
    teamId,
}: Readonly<{
    apiKey: string;
    teamId: string;
}>): Promise<LinearTeamOptions> {
    /** The label filter needs its own variable because it compares ids as `ID`, not `String`. */
    const data = await queryLinear({
        apiKey,
        query: `query ($teamId: String!, $teamIdFilter: ID) {
            team(id: $teamId) {
                states(first: 100) { nodes { ${stateFields} } }
                members(first: 250) { nodes { ${userFields} active } }
                projects(first: 100, filter: {status: {type: {nin: ["completed", "canceled"]}}}) {
                    nodes { id name color }
                }
            }
            issueLabels(first: 250, filter: {or: [{team: {id: {eq: $teamIdFilter}}}, {team: {null: true}}]}) {
                nodes { ${labelFields} isGroup }
            }
        }`,
        variables: {
            teamId,
            teamIdFilter: teamId,
        },
        dataShape: defineShape({
            team: {
                states: {
                    nodes: [
                        rawStateShape,
                    ],
                },
                members: {
                    nodes: [
                        intersectShape(rawUserShape, {
                            active: false,
                        }),
                    ],
                },
                projects: {
                    nodes: [
                        {
                            id: '',
                            name: '',
                            color: '',
                        },
                    ],
                },
            },
            issueLabels: {
                nodes: [
                    intersectShape(rawLabelShape, {
                        isGroup: false,
                    }),
                ],
            },
        }),
    });
    return {
        states: data.team.states.nodes.map(toWorkflowState),
        members: data.team.members.nodes
            .filter((member) => member.active)
            .map(toUser)
            .toSorted((first, second) => nameCollator.compare(first.name, second.name)),
        labels: data.issueLabels.nodes
            .filter((label) => !label.isGroup)
            .map(toLabel)
            .toSorted((first, second) => nameCollator.compare(first.name, second.name)),
        projects: data.team.projects.nodes.toSorted((first, second) => {
            return nameCollator.compare(first.name, second.name);
        }),
    };
}

/** The fields a request changes. Linear leaves the fields the JSON omits as they are. */
function toIssueInput({
    stateId,
    priority,
    assigneeId,
    labelIds,
    projectId,
    dueDate,
}: Readonly<IssueFieldChanges>) {
    return {
        stateId,
        priority,
        assigneeId: assigneeId === '' ? null : assigneeId,
        labelIds,
        projectId: projectId === '' ? null : projectId,
        dueDate: dueDate === '' ? null : dueDate,
    };
}

export async function updateIssue({
    apiKey,
    issueId,
    title,
    description,
    ...changes
}: Readonly<IssueFieldChanges> &
    Readonly<
        PartialWithUndefined<{
            title: string;
            description: string;
        }>
    > &
    Readonly<{
        apiKey: string;
        issueId: string;
    }>): Promise<LinearIssueRow> {
    const data = await queryLinear({
        apiKey,
        query: `mutation ($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { issue { ${issueRowFields} } }
        }`,
        variables: {
            id: issueId,
            input: {
                ...toIssueInput(changes),
                title,
                description,
            },
        },
        dataShape: defineShape({
            issueUpdate: {
                issue: nullableShape(rawIssueRowShape),
            },
        }),
    });
    return toIssueRow(assertWrap.isDefined(data.issueUpdate.issue, 'Linear updated no issue.'));
}

/** Creates an issue and returns its identifier, such as `ENG-123`. */
export async function createIssue({
    apiKey,
    teamId,
    title,
    description,
    ...changes
}: Readonly<IssueFieldChanges> &
    Readonly<{
        apiKey: string;
        teamId: string;
        title: string;
        description: string;
    }>) {
    const data = await queryLinear({
        apiKey,
        query: `mutation ($input: IssueCreateInput!) {
            issueCreate(input: $input) { issue { identifier } }
        }`,
        variables: {
            input: {
                ...toIssueInput(changes),
                teamId,
                title,
                description,
            },
        },
        dataShape: defineShape({
            issueCreate: {
                issue: nullableShape({
                    identifier: '',
                }),
            },
        }),
    });
    return assertWrap.isDefined(data.issueCreate.issue, 'Linear created no issue.').identifier;
}

/** Runs a mutation that answers with only `success`, and throws when Linear reports it failed. */
async function queryLinearMutation({
    apiKey,
    mutation,
    query,
    variables,
}: Readonly<{
    apiKey: string;
    /** The mutation field the query calls, which holds the `success` flag in the response. */
    mutation: string;
    query: string;
    variables: Readonly<Record<string, unknown>>;
}>) {
    const data = await queryLinear({
        apiKey,
        query,
        variables,
        dataShape: defineShape({
            [mutation]: {
                success: false,
            },
        }),
    });
    if (!data[mutation]?.success) {
        throw new Error(`Linear did not complete ${mutation}.`);
    }
}

export async function createComment({
    apiKey,
    issueId,
    body,
    parentId,
}: Readonly<{
    apiKey: string;
    issueId: string;
    body: string;
    /** Empty for a top-level comment. */
    parentId: string;
}>) {
    await queryLinearMutation({
        apiKey,
        mutation: 'commentCreate',
        query: `mutation ($input: CommentCreateInput!) {
            commentCreate(input: $input) { success }
        }`,
        variables: {
            input: {
                issueId,
                body,
                parentId: parentId || undefined,
            },
        },
    });
}

export async function updateComment({
    apiKey,
    commentId,
    body,
}: Readonly<{
    apiKey: string;
    commentId: string;
    body: string;
}>) {
    await queryLinearMutation({
        apiKey,
        mutation: 'commentUpdate',
        query: `mutation ($id: String!, $input: CommentUpdateInput!) {
            commentUpdate(id: $id, input: $input) { success }
        }`,
        variables: {
            id: commentId,
            input: {
                body,
            },
        },
    });
}

export async function deleteComment({
    apiKey,
    commentId,
}: Readonly<{
    apiKey: string;
    commentId: string;
}>) {
    await queryLinearMutation({
        apiKey,
        mutation: 'commentDelete',
        query: `mutation ($id: String!) {
            commentDelete(id: $id) { success }
        }`,
        variables: {
            id: commentId,
        },
    });
}

// cspell:words unresolve
export async function writeCommentResolved({
    apiKey,
    commentId,
    isResolved,
}: Readonly<{
    apiKey: string;
    commentId: string;
    isResolved: boolean;
}>) {
    const mutation = isResolved ? 'commentResolve' : 'commentUnresolve';
    await queryLinearMutation({
        apiKey,
        mutation,
        query: `mutation ($id: String!) {
            ${mutation}(id: $id) { success }
        }`,
        variables: {
            id: commentId,
        },
    });
}

/** Subscribes or unsubscribes the user who owns `apiKey`. */
export async function writeIssueSubscription({
    apiKey,
    issueId,
    isSubscribed,
}: Readonly<{
    apiKey: string;
    issueId: string;
    isSubscribed: boolean;
}>) {
    const mutation = isSubscribed ? 'issueSubscribe' : 'issueUnsubscribe';
    await queryLinearMutation({
        apiKey,
        mutation,
        query: `mutation ($id: String!) {
            ${mutation}(id: $id) { success }
        }`,
        variables: {
            id: issueId,
        },
    });
}

/**
 * The issues in each of `viewIds`. A view that can't be read, such as one deleted since it was
 * picked, is skipped. Empty without an API key.
 */
export async function readPriorityIssues({
    apiKey,
    viewIds,
}: Readonly<{
    apiKey: string;
    viewIds: ReadonlyArray<string>;
}>) {
    if (!apiKey) {
        return {
            issues: [],
        };
    }
    const views = await Promise.all(
        viewIds.map(async (viewId) => {
            try {
                return await queryLinear({
                    apiKey,
                    query: `query ($viewId: String!) {
                        customView(id: $viewId) {
                            name
                            issues(first: 250) { nodes { identifier } }
                        }
                    }`,
                    variables: {
                        viewId,
                    },
                    dataShape: defineShape({
                        customView: {
                            name: '',
                            issues: {
                                nodes: [
                                    {
                                        identifier: '',
                                    },
                                ],
                            },
                        },
                    }),
                });
            } catch (error) {
                log.warning(
                    `Skipping Linear priority view '${viewId}': ${extractErrorMessage(error)}`,
                );
                return undefined;
            }
        }),
    );
    const viewNamesByIssue = Map.groupBy(
        views.flatMap((view) => {
            return (
                view?.customView.issues.nodes.map((issue) => {
                    return {
                        identifier: issue.identifier,
                        viewName: view.customView.name,
                    };
                }) || []
            );
        }),
        (entry) => entry.identifier,
    );
    return {
        issues: [
            ...viewNamesByIssue,
        ].map(
            ([
                identifier,
                entries,
            ]): LinearPriorityIssue => {
                return {
                    identifier,
                    viewNames: entries.map((entry) => entry.viewName),
                };
            },
        ),
    };
}
