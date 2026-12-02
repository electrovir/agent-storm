import {convertDuration} from 'date-vir';
import {
    assertWrapValidShape,
    checkValidShape,
    defineShape,
    nullableShape,
    optionalShape,
    type Shape,
    unknownShape,
} from 'object-shape-tester';

const graphqlBodyShape = defineShape({
    data: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

const graphqlErrorsShape = defineShape({
    errors: [
        {
            message: '',
        },
    ],
});

/**
 * Runs one query against Linear's GraphQL API with a personal API key, which Linear takes bare in
 * the `Authorization` header rather than as a bearer token.
 */
export async function queryLinear<const DataShape extends Shape>({
    apiKey,
    query,
    variables,
    dataShape,
}: Readonly<{
    apiKey: string;
    query: string;
    variables: Readonly<Record<string, unknown>>;
    dataShape: DataShape;
}>) {
    const response = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: apiKey,
        },
        body: JSON.stringify({
            query,
            variables,
        }),
        signal: AbortSignal.timeout(
            convertDuration(
                {
                    seconds: 20,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        ),
    });
    const body: unknown = await response.json().catch(() => undefined);
    /** Linear answers a rejected key or a bad query with a 400 whose body says why. */
    if (checkValidShape(body, graphqlErrorsShape) && body.errors.length) {
        throw new Error(
            `Linear rejected the request: ${body.errors.map((error) => error.message).join(' ')}`,
        );
    } else if (response.ok) {
        return assertWrapValidShape(
            checkValidShape(body, graphqlBodyShape) ? body.data : undefined,
            dataShape,
        );
    } else {
        throw new Error(`Linear answered with HTTP ${response.status}.`);
    }
}

/** The fields every listed issue is read with, for an `Issue` or an `IssueSearchResult`. */
export const issueSummaryFields = `
    identifier
    title
    url
    priorityLabel
    state {
        name
        color
    }
    assignee {
        name
    }
`;

/** An issue as {@link issueSummaryFields} reads it. */
export const rawIssueSummaryShape = defineShape({
    identifier: '',
    title: '',
    url: '',
    priorityLabel: '',
    state: {
        name: '',
        color: '',
    },
    assignee: nullableShape({
        name: '',
    }),
});

export type RawIssueSummary = typeof rawIssueSummaryShape.runtimeType;
