// cspell:words deepseek kimi moonshotai
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createServer} from 'node:http';
import {readCustomProviderModelNames, toCustomProviderModels} from './custom-provider-models.js';

/** Reads the names from what a provider would send, and the API key the read sent. */
async function readNamesFrom({status, body}: Readonly<{status: number; body: unknown}>) {
    const authorizations: (string | undefined)[] = [];
    const httpServer = createServer((request, response) => {
        authorizations.push(request.headers.authorization);
        response.writeHead(status, {
            'content-type': 'application/json',
        });
        response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => {
        httpServer.listen(0, '127.0.0.1', resolve);
    });
    try {
        const address = httpServer.address();
        assert.isDefined(address);
        assert.isNotString(address);
        const names = await readCustomProviderModelNames({
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            apiKey: 'test-key',
        });
        return {
            names: [
                ...names,
            ],
            authorizations,
        };
    } finally {
        httpServer.close();
    }
}

describe(readCustomProviderModelNames.name, () => {
    it('reads the display names in the bare array Together sends', async () => {
        assert.deepEquals(
            await readNamesFrom({
                status: 200,
                body: [
                    {
                        id: 'moonshotai/Kimi-K3.1-Pro',
                        display_name: 'Kimi K3.1 Pro',
                        type: 'chat',
                    },
                ],
            }),
            {
                names: [
                    [
                        'moonshotai/Kimi-K3.1-Pro',
                        'Kimi K3.1 Pro',
                    ],
                ],
                authorizations: [
                    'Bearer test-key',
                ],
            },
        );
    });
    it('reads an OpenAI list, falling back to other name fields and skipping unnamed ids', async () => {
        assert.deepEquals(
            (
                await readNamesFrom({
                    status: 200,
                    body: {
                        object: 'list',
                        data: [
                            {
                                id: 'z-ai/glm-5',
                                name: 'Z.ai: GLM 5',
                            },
                            {
                                id: 'gpt-oss-120b',
                                owned_by: 'openai',
                            },
                        ],
                    },
                })
            ).names,
            [
                [
                    'z-ai/glm-5',
                    'Z.ai: GLM 5',
                ],
            ],
        );
    });
    it('rejects an error status', async () => {
        await assert.throws(
            readNamesFrom({
                status: 401,
                body: {
                    error: 'Invalid API key.',
                },
            }),
            {
                matchMessage: 'failed: HTTP 401.',
            },
        );
    });
    it('rejects a body that is not a list of models', async () => {
        await assert.throws(
            readNamesFrom({
                status: 200,
                body: {
                    error: 'Invalid API key.',
                },
            }),
            {
                matchMessage: "didn't answer with a list of models",
            },
        );
    });
});

describe(toCustomProviderModels.name, () => {
    it('keeps the listed order, defaults to the first, and shows unnamed ids as themselves', () => {
        assert.deepEquals(
            toCustomProviderModels({
                modelIds: [
                    'moonshotai/Kimi-K3.1-Pro',
                    'deepseek-ai/DeepSeek-V4.1-Flash-1017',
                ],
                names: new Map([
                    [
                        'moonshotai/Kimi-K3.1-Pro',
                        'Kimi K3.1 Pro',
                    ],
                ]),
            }).map(({id, name, isDefault}) => {
                return [
                    id,
                    name,
                    isDefault,
                ];
            }),
            [
                [
                    'moonshotai/Kimi-K3.1-Pro',
                    'Kimi K3.1 Pro',
                    true,
                ],
                [
                    'deepseek-ai/DeepSeek-V4.1-Flash-1017',
                    'deepseek-ai/DeepSeek-V4.1-Flash-1017',
                    false,
                ],
            ],
        );
    });
});
