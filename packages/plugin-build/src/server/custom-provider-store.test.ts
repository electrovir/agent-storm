// cspell:words kimi moonshotai
import {assert} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type CustomProvider} from '../build-api.js';
import {type CustomProviderStore, openCustomProviderStore} from './custom-provider-store.js';

const validProvider: Omit<CustomProvider, 'id'> = {
    name: 'Together',
    baseUrl: 'https://api.together.ai/v1',
    modelIds: [
        'moonshotai/Kimi-K3.1-Pro',
    ],
    extraBodyJson: '',
};

/** Runs `callback` with a store kept in a new temp directory, which it then deletes. */
async function withStore(
    callback: (params: Readonly<{store: CustomProviderStore; dir: string}>) => Promise<void>,
) {
    const dir = await mkdtemp(join(tmpdir(), 'custom-provider-store-test-'));
    try {
        await callback({
            store: openCustomProviderStore(dir),
            dir,
        });
    } finally {
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

describe(openCustomProviderStore.name, () => {
    it('trims what it saves and refuses to update a removed provider', async () => {
        await withStore(async ({store}) => {
            const added = await store.add({
                ...validProvider,
                name: ' Together ',
                baseUrl: ' https://api.together.ai/v1// ',
                modelIds: [
                    ' moonshotai/Kimi-K3.1-Pro ',
                    ' ',
                ],
                extraBodyJson: ' {"reasoning": {"enabled": true}} ',
            });

            assert.deepEquals(await store.list(), [
                {
                    id: added.id,
                    name: 'Together',
                    baseUrl: 'https://api.together.ai/v1',
                    modelIds: [
                        'moonshotai/Kimi-K3.1-Pro',
                    ],
                    extraBodyJson: '{"reasoning": {"enabled": true}}',
                },
            ]);
            await store.remove(added.id);
            await assert.throws(store.update(added), {
                matchMessage: 'That custom provider no longer exists.',
            });
        });
    });

    it('rejects a provider the relay or the model picker could not use', async () => {
        await withStore(async ({store}) => {
            const invalidProviders: ReadonlyArray<Partial<Omit<CustomProvider, 'id'>>> = [
                {
                    name: ' ',
                },
                {
                    baseUrl: 'ftp://example.com/v1',
                },
                {
                    modelIds: [
                        ' ',
                    ],
                },
                {
                    logoDataUrl: 'data:image/jpeg;base64,AAAA',
                },
                {
                    logoDataUrl: `data:image/png;base64,${'A'.repeat(100_000)}`,
                },
                {
                    extraBodyJson: '[1]',
                },
            ];
            const errorMessages = await Promise.all(
                invalidProviders.map(async (invalidFields) => {
                    try {
                        await store.add({
                            ...validProvider,
                            ...invalidFields,
                        });
                        return '';
                    } catch (error) {
                        return extractErrorMessage(error);
                    }
                }),
            );

            assert.deepEquals(errorMessages, [
                'Name the custom provider.',
                'The base URL must be an http or https address.',
                'List at least one model.',
                'The logo must be a small PNG image.',
                'The logo must be a small PNG image.',
                "Extra body fields aren't valid: Extra body fields must be a JSON object.",
            ]);
            assert.isEmpty(await store.list());
        });
    });

    it("throws instead of saving over a file that doesn't parse", async () => {
        await withStore(async ({store, dir}) => {
            const filePath = join(dir, 'custom-providers.json');
            await writeFile(filePath, '{"customProviders": [');

            await assert.throws(store.list(), {
                matchMessage: "which isn't valid",
            });
            await assert.throws(store.add(validProvider));
            assert.strictEquals(await readFile(filePath, 'utf8'), '{"customProviders": [');
        });
    });
});
