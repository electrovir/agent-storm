import {check} from '@augment-vir/assert';
import {extractErrorMessage} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {assertValidShape, defineShape, unionShape} from 'object-shape-tester';
import {type ProviderModel} from '../build-api.js';

const listedModelShape = defineShape({
    id: '',
});

/** OpenAI's list, and the bare array Together sends instead. */
const modelListShape = defineShape(
    unionShape(
        {
            data: [
                listedModelShape,
            ],
        },
        [
            listedModelShape,
        ],
    ),
);

/**
 * The fields providers put a readable model name in, tried in order. OpenAI's list has none, so a
 * model without any is shown by its id.
 */
const nameKeys = [
    'display_name',
    'displayName',
    'name',
    'title',
    'label',
];

/**
 * Same as `extractErrorMessage`, but for a failed `fetch` it gives the reason, such as a refused
 * connection, that Node keeps in `cause` behind its bare "fetch failed".
 */
export function extractFetchErrorMessage(error: unknown) {
    return extractErrorMessage(check.hasKey(error, 'cause') && error.cause ? error.cause : error);
}

function readString(model: Readonly<Record<string, unknown>>, key: string) {
    const value = model[key];
    return check.isString(value) ? value.trim() : '';
}

/** The readable name `{baseUrl}/models` gives each model id it has one for. */
export async function readCustomProviderModelNames({
    baseUrl,
    apiKey,
}: Readonly<{
    baseUrl: string;
    apiKey: string;
}>) {
    const url = `${baseUrl}/models`;
    const response = await fetch(url, {
        headers: {
            authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(
            convertDuration(
                {
                    seconds: 15,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        ),
    }).catch((error: unknown) => {
        throw new Error(`Couldn't reach ${url}: ${extractFetchErrorMessage(error)}`, {
            cause: error,
        });
    });
    if (!response.ok) {
        throw new Error(`Listing models at ${url} failed: HTTP ${response.status}.`);
    }
    const body: unknown = await response.json();
    assertValidShape(body, modelListShape, {}, `${url} didn't answer with a list of models.`);
    return new Map(
        (check.isArray(body) ? body : body.data).flatMap((model) => {
            const name = nameKeys.map((key) => readString(model, key)).find(Boolean);
            return name
                ? [
                      [
                          model.id,
                          name,
                      ] as const,
                  ]
                : [];
        }),
    );
}

/**
 * A custom provider's models, in the order the user listed them, the first being the default. An id
 * without a name is shown as itself.
 */
export function toCustomProviderModels({
    modelIds,
    names,
}: Readonly<{
    modelIds: ReadonlyArray<string>;
    names: ReadonlyMap<string, string> | undefined;
}>) {
    return modelIds.map((id, index): ProviderModel => {
        return {
            id,
            name: names?.get(id) || id,
            description: '',
            isDefault: !index,
            isLegacy: false,
            supportedEfforts: [],
            defaultEffort: undefined,
            speedTiers: [],
            supportsUltracode: false,
        };
    });
}
