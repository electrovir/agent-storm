// cspell:word ultrafast

import {assertWrap, check} from '@augment-vir/assert';
import {getObjectTypedEntries, mapObjectValues, typedObjectFromEntries} from '@augment-vir/common';
import {writeFileAtomically} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
    checkValidShape,
    defineShape,
    optionalShape,
    recordShape,
    unknownShape,
} from 'object-shape-tester';
import {UsageSpeed} from '../usage-api.js';

const priceListShape = defineShape(
    recordShape({
        keys: '',
        values: unknownShape(),
    }),
);

const priceListEntryShape = defineShape({
    input_cost_per_token: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    output_cost_per_token: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    cache_read_input_token_cost: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    cache_creation_input_token_cost: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

const cachedModelPricesShape = defineShape({
    fetchedAt: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    list: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

/** USD per token. */
export type ModelPrice = Readonly<{
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}>;

/** Each model's current price, as the price list has it. */
export type ModelPrices = Readonly<Record<string, ModelPrice>>;

/** A model's price from `effectiveAt` (epoch milliseconds) until its next change. */
export type ModelPriceChange = Readonly<{
    model: string;
    effectiveAt: number;
    price: ModelPrice;
}>;

/**
 * Each model's price changes, oldest first. A model's first price also covers its usage from before
 * it took effect.
 */
export type ModelPriceHistory = Readonly<
    Record<string, ReadonlyArray<Omit<ModelPriceChange, 'model'>>>
>;

/** The community-kept LiteLLM list of model prices, the same list T3 Code prices usage with. */
const pricesUrl =
    'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/** Picks each model's prices out of the LiteLLM list, skipping entries without token prices. */
export function parseModelPrices(list: unknown): ModelPrices {
    if (!checkValidShape(list, priceListShape)) {
        throw new TypeError('The model price list is not an object.');
    }
    return typedObjectFromEntries(
        getObjectTypedEntries(list).flatMap(
            ([
                model,
                entry,
            ]) => {
                if (
                    !checkValidShape(entry, priceListEntryShape) ||
                    !check.isNumber(entry.input_cost_per_token) ||
                    !check.isNumber(entry.output_cost_per_token)
                ) {
                    return [];
                }
                return [
                    [
                        model,
                        {
                            input: entry.input_cost_per_token,
                            output: entry.output_cost_per_token,
                            cacheRead: check.isNumber(entry.cache_read_input_token_cost)
                                ? entry.cache_read_input_token_cost
                                : entry.input_cost_per_token,
                            cacheWrite: check.isNumber(entry.cache_creation_input_token_cost)
                                ? entry.cache_creation_input_token_cost
                                : entry.input_cost_per_token,
                        },
                    ] as const,
                ];
            },
        ),
    );
}

/**
 * Finds `model`'s price changes under the names providers report it by, which can carry a
 * context-window suffix such as `[1m]` or a release date the list leaves off.
 */
function findModelPriceChanges(history: ModelPriceHistory, model: string) {
    const withoutSuffix =
        model.endsWith(']') && model.includes('[') ? model.slice(0, model.lastIndexOf('[')) : model;
    const withoutDate = withoutSuffix.replace(/-\d{8}$/, '');
    return [
        model,
        withoutSuffix,
        withoutDate,
    ]
        .map((name) => history[name])
        .find(check.isDefined);
}

/** The price change in effect for `model` at `occurredAt` (epoch milliseconds). */
export function findModelPriceChange({
    history,
    model,
    occurredAt,
}: Readonly<{
    history: ModelPriceHistory;
    model: string;
    occurredAt: number;
}>) {
    const changes = findModelPriceChanges(history, model);
    return changes?.findLast((change) => change.effectiveAt <= occurredAt) ?? changes?.[0];
}

/**
 * The prices in `prices` that differ from each model's latest price in `history`, taking effect at
 * `checkedAt`. A model seen for the first time takes effect from the start instead, so its earlier
 * usage gets priced too.
 */
export function findPriceChanges({
    history,
    prices,
    checkedAt,
}: Readonly<{
    history: ModelPriceHistory;
    prices: ModelPrices;
    /** Epoch milliseconds. */
    checkedAt: number;
}>): ModelPriceChange[] {
    return getObjectTypedEntries(prices).flatMap(
        ([
            model,
            price,
        ]) => {
            const latestChange = history[model]?.at(-1);
            return latestChange && check.deepEquals(latestChange.price, price)
                ? []
                : [
                      {
                          model,
                          effectiveAt: latestChange ? checkedAt : 0,
                          price,
                      },
                  ];
        },
    );
}

/**
 * Each speed's price as a multiple of the standard price, the only one the price list has. Both
 * Anthropic and OpenAI apply it to every kind of token, cache reads and writes included.
 */
const speedPriceMultipliers: Readonly<Record<UsageSpeed, number>> = {
    [UsageSpeed.Standard]: 1,
    [UsageSpeed.Fast]: 2,
    [UsageSpeed.Ultrafast]: 6,
};

/** OpenAI's launch price for Ultrafast on its GPT-6.2 models, per its API pricing page. */
const ultrafastLaunchPrice = {
    appliesTo({model, speed}: Readonly<{model: string; speed: UsageSpeed}>) {
        return speed === UsageSpeed.Ultrafast && model.startsWith('gpt-6.2-');
    },
    multiplier: 3,
    /** Epoch milliseconds: the start of March 1, 2027, Pacific time. */
    endsAt: Date.parse('2027-03-01T00:00:00-08:00'),
} as const;

/** What `speed` cost on `model` at `occurredAt` (epoch milliseconds), as a multiple of standard. */
export function findSpeedPriceMultiplier({
    model,
    speed,
    occurredAt,
}: Readonly<{
    model: string;
    speed: UsageSpeed;
    occurredAt: number;
}>) {
    return ultrafastLaunchPrice.appliesTo({
        model,
        speed,
    }) && occurredAt < ultrafastLaunchPrice.endsAt
        ? ultrafastLaunchPrice.multiplier
        : speedPriceMultipliers[speed];
}

/** When the Ultrafast launch price ends, so records on either side of it price differently. */
export const speedPriceChangesAt = ultrafastLaunchPrice.endsAt;

/**
 * Splits all time into spans in which `model`'s price and `speed`'s multiplier stay the same. Empty
 * while `model` has no known price.
 */
export function listPricePeriods({
    history,
    model,
    speed,
}: Readonly<{
    history: ModelPriceHistory;
    model: string;
    speed: UsageSpeed;
}>) {
    const changes = findModelPriceChanges(history, model);
    if (!changes) {
        return [];
    }
    const boundaries = [
        0,
        ...changes.map((change) => change.effectiveAt),
        ...(ultrafastLaunchPrice.appliesTo({
            model,
            speed,
        })
            ? [speedPriceChangesAt]
            : []),
        Number.MAX_VALUE,
    ]
        .toSorted((first, second) => first - second)
        .filter((boundary, index, sorted) => boundary !== sorted[index - 1]);
    return boundaries.slice(0, -1).map((startsAt, index) => {
        return {
            /** Epoch milliseconds, inclusive. */
            startsAt,
            /** Epoch milliseconds, exclusive. */
            endsAt: assertWrap.isDefined(boundaries[index + 1]),
            price: assertWrap.isDefined(
                findModelPriceChange({
                    history,
                    model,
                    occurredAt: startsAt,
                })?.price,
            ),
            speedMultiplier: findSpeedPriceMultiplier({
                model,
                speed,
                occurredAt: startsAt,
            }),
        };
    });
}

export function estimateCost({
    price,
    model,
    speed,
    occurredAt,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
}: Readonly<{
    price: ModelPrice;
    model: string;
    speed: UsageSpeed;
    /** Epoch milliseconds. */
    occurredAt: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
}>) {
    return (
        findSpeedPriceMultiplier({
            model,
            speed,
            occurredAt,
        }) *
        (inputTokens * price.input +
            outputTokens * price.output +
            cacheReadTokens * price.cacheRead +
            cacheWriteTokens * price.cacheWrite)
    );
}

/**
 * The model prices saved in `dataDir`, fetched again once they're a day old. Falls back to the
 * saved prices, however old, when the fetch fails, and to no prices without any saved.
 */
export async function loadModelPrices(dataDir: string): Promise<ModelPrices> {
    const cachePath = join(dataDir, 'model-prices.json');
    const cachedPrices = await readFile(cachePath, 'utf8')
        .then((contents) => {
            const cached: unknown = JSON.parse(contents);
            return checkValidShape(cached, cachedModelPricesShape) &&
                check.isNumber(cached.fetchedAt)
                ? {
                      fetchedAt: cached.fetchedAt,
                      prices: parseModelPrices(cached.list),
                  }
                : undefined;
        })
        .catch(() => undefined);
    const maxAge = convertDuration(
        {
            days: 1,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
    if (cachedPrices && Date.now() - cachedPrices.fetchedAt < maxAge) {
        return cachedPrices.prices;
    }
    try {
        const response = await fetch(pricesUrl, {
            headers: {
                'User-Agent': 'agent-storm-usage/0.1',
            },
            signal: AbortSignal.timeout(
                convertDuration(
                    {
                        seconds: 30,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
            ),
        });
        if (!response.ok) {
            throw new Error(`Fetching model prices failed with status ${response.status}.`);
        }
        const prices = parseModelPrices(await response.json());
        /** Saved in the LiteLLM list's own format, so a read parses it the same way as a fetch. */
        await writeFileAtomically({
            path: cachePath,
            contents: JSON.stringify({
                fetchedAt: Date.now(),
                list: mapObjectValues(prices, (model, price) => {
                    return {
                        input_cost_per_token: price.input,
                        output_cost_per_token: price.output,
                        cache_read_input_token_cost: price.cacheRead,
                        cache_creation_input_token_cost: price.cacheWrite,
                    };
                }),
            }),
        });
        return prices;
    } catch (error) {
        if (cachedPrices) {
            return cachedPrices.prices;
        }
        throw error;
    }
}
