import {extractErrorMessage, log} from '@augment-vir/common';
import {defineShape, intersectShape, nullableShape} from 'object-shape-tester';
import {
    type LinearIssue,
    type LinearIssueSummary,
    type LinearPriorityIssue,
    type LinearView,
} from '../linear-api.js';
import {parseTicketId} from '../util/ticket-ids.js';
import {
    issueSummaryFields,
    queryLinear,
    rawIssueSummaryShape,
    type RawIssueSummary,
} from './linear-graphql.js';

const viewNameCollator = new Intl.Collator(undefined, {
    sensitivity: 'base',
});

function toIssueSummary(raw: Readonly<RawIssueSummary>): LinearIssueSummary {
    return {
        identifier: raw.identifier,
        title: raw.title,
        url: raw.url,
        priorityLabel: raw.priorityLabel,
        state: {
            name: raw.state.name,
            color: raw.state.color,
        },
        assigneeName: raw.assignee?.name,
    };
}

/** The user and workspace that own `apiKey`. Throws when Linear rejects the key. */
export async function readViewer(apiKey: string) {
    const data = await queryLinear({
        apiKey,
        query: 'query { viewer { name } organization { name } }',
        variables: {},
        dataShape: defineShape({
            viewer: {
                name: '',
            },
            organization: {
                name: '',
            },
        }),
    });
    return {
        userName: data.viewer.name,
        organizationName: data.organization.name,
    };
}

/** Starred views first, in the order Linear's sidebar shows them, then the rest by name. */
export async function listViews(apiKey: string) {
    const data = await queryLinear({
        apiKey,
        query: `query {
            customViews(first: 250) { nodes { id name color } }
            favorites(first: 250) { nodes { sortOrder customView { id } parent { sortOrder } } }
        }`,
        variables: {},
        dataShape: defineShape({
            customViews: {
                nodes: [
                    {
                        id: '',
                        name: '',
                        color: nullableShape(''),
                    },
                ],
            },
            favorites: {
                nodes: [
                    {
                        sortOrder: 0,
                        customView: nullableShape({
                            id: '',
                        }),
                        parent: nullableShape({
                            sortOrder: 0,
                        }),
                    },
                ],
            },
        }),
    });
    /**
     * A favorite in one of Linear's sidebar folders sorts within that folder, which sorts among the
     * top-level favorites.
     */
    const favoriteSortKeys = new Map(
        data.favorites.nodes.flatMap((favorite) => {
            return favorite.customView
                ? [
                      [
                          favorite.customView.id,
                          [
                              favorite.parent?.sortOrder ?? favorite.sortOrder,
                              favorite.parent ? favorite.sortOrder : -Infinity,
                          ],
                      ] as const,
                  ]
                : [];
        }),
    );
    return data.customViews.nodes
        .map((view): LinearView => {
            return {
                id: view.id,
                name: view.name,
                color: view.color || '',
                isFavorite: favoriteSortKeys.has(view.id),
            };
        })
        .toSorted((first, second) => {
            const firstKey = favoriteSortKeys.get(first.id);
            const secondKey = favoriteSortKeys.get(second.id);
            if (firstKey && secondKey) {
                return firstKey[0] - secondKey[0] || firstKey[1] - secondKey[1];
            } else if (firstKey || secondKey) {
                return firstKey ? -1 : 1;
            } else {
                return viewNameCollator.compare(first.name, second.name);
            }
        });
}

const issueListShape = defineShape({
    nodes: [
        rawIssueSummaryShape,
    ],
});

/** The issues a custom view shows, most recently updated first. */
export async function readViewIssues({
    apiKey,
    viewId,
}: Readonly<{
    apiKey: string;
    viewId: string;
}>) {
    const data = await queryLinear({
        apiKey,
        query: `query ($viewId: String!) {
            customView(id: $viewId) {
                issues(first: 100, orderBy: updatedAt) { nodes { ${issueSummaryFields} } }
            }
        }`,
        variables: {
            viewId,
        },
        dataShape: defineShape({
            customView: {
                issues: issueListShape,
            },
        }),
    });
    return data.customView.issues.nodes.map(toIssueSummary);
}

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
            searchIssues(term: $term, first: 25) { nodes { ${issueSummaryFields} } }
        }`,
        variables: {
            term,
        },
        dataShape: defineShape({
            searchIssues: issueListShape,
        }),
    });
    return data.searchIssues.nodes.map(toIssueSummary);
}

const rawIssueShape = intersectShape(
    rawIssueSummaryShape,
    defineShape({
        description: nullableShape(''),
        branchName: '',
        team: {
            name: '',
        },
        project: nullableShape({
            name: '',
        }),
        labels: {
            nodes: [
                {
                    name: '',
                    color: '',
                },
            ],
        },
        parent: nullableShape(rawIssueSummaryShape),
        children: issueListShape,
        relations: {
            nodes: [
                {
                    type: '',
                    relatedIssue: rawIssueSummaryShape,
                },
            ],
        },
        inverseRelations: {
            nodes: [
                {
                    type: '',
                    issue: rawIssueSummaryShape,
                },
            ],
        },
        comments: {
            nodes: [
                {
                    id: '',
                    body: '',
                    createdAt: '',
                    user: nullableShape({
                        name: '',
                    }),
                },
            ],
        },
    }),
);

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
     * with an error.
     */
    const data = await queryLinear({
        apiKey,
        query: `query ($teamKey: String!, $number: Float!) {
            issues(first: 1, filter: {team: {key: {eq: $teamKey}}, number: {eq: $number}}) {
                nodes {
                    ${issueSummaryFields}
                    description
                    branchName
                    team { name }
                    project { name }
                    labels(first: 50) { nodes { name color } }
                    parent { ${issueSummaryFields} }
                    children(first: 100) { nodes { ${issueSummaryFields} } }
                    relations(first: 50) { nodes { type relatedIssue { ${issueSummaryFields} } } }
                    inverseRelations(first: 50) { nodes { type issue { ${issueSummaryFields} } } }
                    comments(first: 100) { nodes { id body createdAt user { name } } }
                }
            }
        }`,
        variables: ticketId,
        dataShape: defineShape({
            issues: {
                nodes: [
                    rawIssueShape,
                ],
            },
        }),
    });
    const raw = data.issues.nodes[0];
    if (!raw) {
        return undefined;
    }
    return {
        ...toIssueSummary(raw),
        description: raw.description || '',
        branchName: raw.branchName,
        teamName: raw.team.name,
        projectName: raw.project?.name,
        labels: raw.labels.nodes,
        parent: raw.parent ? toIssueSummary(raw.parent) : undefined,
        children: raw.children.nodes.map(toIssueSummary),
        relations: [
            ...raw.relations.nodes.map((relation) => {
                return {
                    relationType: relation.type,
                    isInverse: false,
                    issue: toIssueSummary(relation.relatedIssue),
                };
            }),
            ...raw.inverseRelations.nodes.map((relation) => {
                return {
                    relationType: relation.type,
                    isInverse: true,
                    issue: toIssueSummary(relation.issue),
                };
            }),
        ],
        comments: raw.comments.nodes
            .map((comment) => {
                return {
                    id: comment.id,
                    body: comment.body,
                    /** Comments from integrations have no user. */
                    authorName: comment.user?.name || 'Integration',
                    createdAtMs: Date.parse(comment.createdAt),
                };
            })
            .toSorted((first, second) => first.createdAtMs - second.createdAtMs),
    };
}

/**
 * The team keys the key can see, and the issues in each of `viewIds`. A view that can't be read,
 * such as one deleted since it was picked, is skipped. Empty without an API key.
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
            teamKeys: [],
            issues: [],
        };
    }
    const [
        teams,
        ...views
    ] = await Promise.all([
        queryLinear({
            apiKey,
            query: 'query { teams(first: 250) { nodes { key } } }',
            variables: {},
            dataShape: defineShape({
                teams: {
                    nodes: [
                        {
                            key: '',
                        },
                    ],
                },
            }),
        }),
        ...viewIds.map(async (viewId) => {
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
    ]);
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
        teamKeys: teams.teams.nodes.map((team) => team.key),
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
