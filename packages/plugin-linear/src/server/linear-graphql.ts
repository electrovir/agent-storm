import {convertDuration} from 'date-vir';
import {
    assertWrapValidShape,
    checkValidShape,
    defineShape,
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

/** When Linear's hourly limit last ran out for each key, the time it resets. */
const resetAtMsByKey = new Map<string, number>();

/** The reset time of whichever of Linear's limits the response used up. Zero when none is. */
function findExhaustedReset(headers: Readonly<Headers>) {
    return Math.max(
        0,
        ...[
            'requests',
            'complexity',
        ].map((limit) => {
            return headers.get(`x-ratelimit-${limit}-remaining`) === '0'
                ? Number(headers.get(`x-ratelimit-${limit}-reset`)) || 0
                : 0;
        }),
    );
}

/**
 * Runs one query against Linear's GraphQL API with a personal API key, which Linear takes bare in
 * the `Authorization` header rather than as a bearer token. Once a response says the key's hourly
 * limit is used up, throws without calling Linear until the limit resets.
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
    const pausedMs = (resetAtMsByKey.get(apiKey) ?? 0) - Date.now();
    if (pausedMs > 0) {
        const minutes = Math.ceil(
            convertDuration(
                {
                    milliseconds: pausedMs,
                },
                {
                    minutes: true,
                },
            ).minutes,
        );
        throw new Error(
            `Linear's hourly API limit for this key is used up. Agent Storm calls Linear again in ${minutes} min.`,
        );
    }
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
    resetAtMsByKey.set(
        apiKey,
        Math.max(resetAtMsByKey.get(apiKey) ?? 0, findExhaustedReset(response.headers)),
    );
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
