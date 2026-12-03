import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {defineShape} from 'object-shape-tester';
import {queryLinear} from './linear-graphql.js';

async function queryWithResponse(response: Response, apiKey = 'test-key') {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve(response);
    try {
        return await queryLinear({
            apiKey,
            query: 'query {viewer {name}}',
            variables: {},
            dataShape: defineShape({
                viewer: {
                    name: '',
                },
            }),
        });
    } finally {
        globalThis.fetch = originalFetch;
    }
}

describe(queryLinear.name, () => {
    it('returns the parsed data of a valid response', async () => {
        assert.deepEquals(
            await queryWithResponse(
                Response.json({
                    data: {
                        viewer: {
                            name: 'Test User',
                        },
                    },
                }),
            ),
            {
                viewer: {
                    name: 'Test User',
                },
            },
        );
    });
    it("throws Linear's message for a 400 with GraphQL errors", async () => {
        await assert.throws(
            queryWithResponse(
                Response.json(
                    {
                        errors: [
                            {
                                message: 'Invalid API key.',
                            },
                        ],
                    },
                    {
                        status: 400,
                    },
                ),
            ),
            {
                matchMessage: 'Linear rejected the request: Invalid API key.',
            },
        );
    });
    it('throws a status error for a failure with no body', async () => {
        await assert.throws(
            queryWithResponse(
                new Response(undefined, {
                    status: 500,
                }),
            ),
            {
                matchMessage: 'Linear answered with HTTP 500.',
            },
        );
    });
    it('stops calling Linear once a response says the hourly limit is used up', async () => {
        const resetAtMs = Date.now() + 60_000;
        await queryWithResponse(
            Response.json(
                {
                    data: {
                        viewer: {
                            name: 'Test User',
                        },
                    },
                },
                {
                    headers: {
                        'x-ratelimit-requests-remaining': '0',
                        'x-ratelimit-requests-reset': `${resetAtMs}`,
                    },
                },
            ),
        );
        await assert.throws(queryWithResponse(Response.json({})), {
            matchMessage: "Linear's hourly API limit for this key is used up.",
        });
        assert.deepEquals(
            await queryWithResponse(
                Response.json({
                    data: {
                        viewer: {
                            name: 'Other User',
                        },
                    },
                }),
                'other-key',
            ),
            {
                viewer: {
                    name: 'Other User',
                },
            },
        );
    });
});
