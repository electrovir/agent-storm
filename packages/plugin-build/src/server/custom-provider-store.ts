import {check} from '@augment-vir/assert';
import {createCuid2, extractErrorMessage, PromiseQueue} from '@augment-vir/common';
import {createSingleFlight, writeFileAtomically} from 'agent-storm-util';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
    checkValidShape,
    defineShape,
    parseJsonWithShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {customProviderShape, type CustomProvider} from '../build-api.js';

/** Any JSON object, with arrays and other JSON values rejected. */
export const jsonObjectShape = defineShape(
    recordShape({
        keys: '',
        values: unknownShape(),
    }),
);

const storedCustomProvidersShape = defineShape({
    customProviders: [
        customProviderShape,
    ],
});

/**
 * The fields the relay adds to a custom provider's request bodies. Empty for none.
 *
 * @throws When `extraBodyJson` isn't empty or a JSON object.
 */
export function parseExtraBody(extraBodyJson: string): Readonly<Record<string, unknown>> {
    if (!extraBodyJson.trim()) {
        return {};
    }
    const parsed: unknown = JSON.parse(extraBodyJson);
    if (!checkValidShape(parsed, jsonObjectShape)) {
        throw new TypeError('Extra body fields must be a JSON object.');
    }
    return parsed;
}

/** Caps what one logo adds to the custom providers' file and every picker's copy of it. */
const maxLogoDataUrlLength = 100_000;

/** Trims every field and throws an actionable error for any the relay or the picker couldn't use. */
function toValidCustomProvider(customProvider: Readonly<CustomProvider>) {
    const name = customProvider.name.trim();
    const baseUrl = customProvider.baseUrl.trim().replace(/(?<!\/)\/+$/, '');
    const modelIds = customProvider.modelIds.map((modelId) => modelId.trim()).filter(Boolean);
    if (!name) {
        throw new Error('Name the custom provider.');
    } else if (!URL.canParse(baseUrl) || !/^https?:/i.test(baseUrl)) {
        throw new Error('The base URL must be an http or https address.');
    } else if (!modelIds.length) {
        throw new Error('List at least one model.');
    } else if (
        customProvider.logoDataUrl &&
        (!customProvider.logoDataUrl.startsWith('data:image/png;base64,') ||
            customProvider.logoDataUrl.length > maxLogoDataUrlLength)
    ) {
        throw new Error('The logo must be a small PNG image.');
    }
    try {
        parseExtraBody(customProvider.extraBodyJson);
    } catch (error) {
        throw new Error(`Extra body fields aren't valid: ${extractErrorMessage(error)}`, {
            cause: error,
        });
    }
    return {
        id: customProvider.id,
        name,
        baseUrl,
        modelIds,
        extraBodyJson: customProvider.extraBodyJson.trim(),
        logoDataUrl: customProvider.logoDataUrl || undefined,
        color: customProvider.color || undefined,
    };
}

/**
 * The custom providers the user added, kept in `dataDir`. Their API keys are auth methods, kept
 * apart. Overlapping reads share the file read. The next read after it settles picks up hand
 * edits.
 */
export function openCustomProviderStore(dataDir: string) {
    const filePath = join(dataDir, 'custom-providers.json');
    const pendingChanges = new PromiseQueue();
    const fileRead = createSingleFlight(() => {
        return readFile(filePath, 'utf8').catch((error: unknown) => {
            if (check.hasKey(error, 'code') && error.code === 'ENOENT') {
                return undefined;
            }
            throw error;
        });
    });

    async function list() {
        const contents = await fileRead.run();
        if (contents == undefined) {
            return [];
        }
        try {
            return parseJsonWithShape(contents, storedCustomProvidersShape).customProviders;
        } catch (error) {
            /** Saving over a file that didn't parse would lose every provider in it. */
            throw new Error(
                `Fix or delete '${filePath}', which isn't valid: ${extractErrorMessage(error)}`,
                {
                    cause: error,
                },
            );
        }
    }

    async function change(
        update: (customProviders: ReadonlyArray<CustomProvider>) => CustomProvider[],
    ) {
        await pendingChanges.add(async () => {
            await writeFileAtomically({
                path: filePath,
                contents: JSON.stringify({
                    customProviders: update(await list()),
                } satisfies typeof storedCustomProvidersShape.runtimeType),
            });
            fileRead.discard();
        });
    }

    return {
        list,
        async find(id: string) {
            return (await list()).find((customProvider) => customProvider.id === id);
        },
        async add(customProvider: Readonly<Omit<CustomProvider, 'id'>>) {
            const added = toValidCustomProvider({
                ...customProvider,
                id: createCuid2(),
            });
            await change((customProviders) => {
                return [
                    ...customProviders,
                    added,
                ];
            });
            return added;
        },
        async update(customProvider: Readonly<CustomProvider>) {
            const updated = toValidCustomProvider(customProvider);
            await change((customProviders) => {
                if (!customProviders.some(({id}) => id === updated.id)) {
                    throw new Error('That custom provider no longer exists.');
                }
                return customProviders.map((existing) => {
                    return existing.id === updated.id ? updated : existing;
                });
            });
        },
        async remove(id: string) {
            await change((customProviders) => {
                return customProviders.filter((customProvider) => customProvider.id !== id);
            });
        },
    };
}

export type CustomProviderStore = ReturnType<typeof openCustomProviderStore>;
