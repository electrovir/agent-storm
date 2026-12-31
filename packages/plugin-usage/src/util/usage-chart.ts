// cspell:word ultrafast

import {assertWrap} from '@augment-vir/assert';
import {createArray, getEnumValues, getOrSetFromMap, type SelectFrom} from '@augment-vir/common';
import {
    assertWrapDayOfMonth,
    assertWrapMonthNumber,
    calculateRelativeDate,
    diffDates,
    getNowInUserTimezone,
    toLuxonDateTime,
    toSimpleDatePartString,
    type FullDate,
} from 'date-vir';
import {viraColorPalette} from 'vira';
import {
    isSplitByCustomProvider,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
    type AuthMethodColor,
    type AuthMethodInfo,
    type DailyUsage,
    type UsageTotals,
} from '../usage-api.js';

/** What a daily chart measures. */
export enum UsageMeasure {
    /** What the tokens cost at their price, whether or not a plan paid for them. */
    Cost = 'cost',
    /** The part of the cost no subscription plan covered. */
    RealCost = 'real-cost',
    PlanCoveredCost = 'plan-covered-cost',
    Tokens = 'tokens',
}

export const usageMeasureReaders: Readonly<
    Record<UsageMeasure, (totals: Readonly<UsageTotals>) => number>
> = {
    [UsageMeasure.Cost](totals) {
        return totals.costUsd;
    },
    [UsageMeasure.RealCost](totals) {
        return totals.realCostUsd;
    },
    [UsageMeasure.PlanCoveredCost](totals) {
        return totals.costUsd - totals.realCostUsd;
    },
    [UsageMeasure.Tokens](totals) {
        return (
            totals.inputTokens +
            totals.outputTokens +
            totals.cacheReadTokens +
            totals.cacheWriteTokens
        );
    },
};

/**
 * Series colors. Each provider keeps one hue whichever providers a chart shows: Claude the second
 * categorical slot, Codex the first, Antigravity the third, and Custom the fourth. Faster speeds
 * take steps of that hue further from the chart's surface: darker in light mode, lighter in dark
 * mode. Custom providers run only at standard speed, so each takes the next of those steps in turn
 * instead, unless the user picked a color for it.
 */
export const providerColors: Readonly<
    Record<
        UsageProvider,
        Readonly<
            Record<
                UsageSpeed,
                Readonly<{
                    light: string;
                    dark: string;
                }>
            >
        >
    >
> = {
    [UsageProvider.Claude]: {
        [UsageSpeed.Standard]: {
            light: '#eb6834',
            dark: '#d95926',
        },
        [UsageSpeed.Fast]: {
            light: '#a93f0f',
            dark: '#f79b79',
        },
        [UsageSpeed.Ultrafast]: {
            light: '#692100',
            dark: '#ffd8c8',
        },
    },
    [UsageProvider.Codex]: {
        [UsageSpeed.Standard]: {
            light: '#2a78d6',
            dark: '#3987e5',
        },
        [UsageSpeed.Fast]: {
            light: '#134c8f',
            dark: '#83b5f8',
        },
        [UsageSpeed.Ultrafast]: {
            light: '#0d366b',
            dark: '#cde2fb',
        },
    },
    [UsageProvider.Antigravity]: {
        [UsageSpeed.Standard]: {
            light: '#0e8aa8',
            dark: '#22a6c6',
        },
        [UsageSpeed.Fast]: {
            light: '#0a5f75',
            dark: '#7fd0e6',
        },
        [UsageSpeed.Ultrafast]: {
            light: '#063f4f',
            dark: '#c6ecf6',
        },
    },
    [UsageProvider.Custom]: {
        [UsageSpeed.Standard]: {
            light: '#5f8a12',
            dark: '#7fae24',
        },
        [UsageSpeed.Fast]: {
            light: '#3d5c08',
            dark: '#b4d977',
        },
        [UsageSpeed.Ultrafast]: {
            light: '#283d04',
            dark: '#dcefbd',
        },
    },
};

/**
 * Auth method series colors, taken in turn and repeating when they run out. Their hues stay apart
 * from the providers' so the two kinds of chart don't read alike.
 */
export const authMethodColors: ReadonlyArray<
    Readonly<{
        light: string;
        dark: string;
    }>
> = [
    {
        light: '#7a52cc',
        dark: '#9d7cf0',
    },
    {
        light: '#1b8f6e',
        dark: '#2fb38c',
    },
    {
        light: '#b8407f',
        dark: '#e070a8',
    },
    {
        light: '#a87600',
        dark: '#d9a21b',
    },
    {
        light: '#8a5a3c',
        dark: '#c08a66',
    },
];

/**
 * The shades an auth method's own color takes, in turn among the auth methods sharing that color.
 * Each step moves further from the chart's surface first: darker in light mode, lighter in dark
 * mode.
 */
const sharedColorShades = {
    light: [
        500,
        700,
        300,
    ],
    dark: [
        500,
        300,
        700,
    ],
} as const;

type ChartAuthMethod = Readonly<SelectFrom<AuthMethodInfo, {key: true; color: true}>>;

/**
 * This and the other `WeakMap`s here are keyed on the identity of the list they were computed from,
 * so they spare each render from grouping and summing again a response that hasn't changed. A
 * freshly built list misses the cache.
 */
const authMethodPositionsByList = new WeakMap<
    ReadonlyArray<ChartAuthMethod>,
    Map<AuthMethodColor | undefined, ReadonlyMap<string, number>>
>();

/**
 * An auth method's series color: the color the user picked for it in Agent Storm, in a different
 * shade for each auth method sharing that color, or else one of `authMethodColors`. Indexed among
 * all of `authMethods`, hidden ones included, so hiding one recolors no other.
 */
export function findAuthMethodChartColor({
    authMethod,
    authMethods,
    isDark,
}: Readonly<{
    authMethod: ChartAuthMethod;
    authMethods: ReadonlyArray<ChartAuthMethod>;
    isDark: boolean;
}>) {
    const mode = isDark ? 'dark' : 'light';
    const color = authMethod.color || undefined;
    const positionsByColor = getOrSetFromMap(
        authMethodPositionsByList,
        authMethods,
        () => new Map(),
    );
    const positions = getOrSetFromMap(positionsByColor, color, () => {
        const methods = color ? authMethods.filter((other) => other.color === color) : authMethods;
        const indexByKey = new Map<string, number>();
        methods.forEach(({key}, index) => {
            getOrSetFromMap(indexByKey, key, () => index);
        });
        return indexByKey;
    });
    const position = assertWrap.isDefined(positions.get(authMethod.key));
    if (!color) {
        return assertWrap.isDefined(authMethodColors[position % authMethodColors.length])[mode];
    }
    const shade = assertWrap.isDefined(
        sharedColorShades[mode][position % sharedColorShades[mode].length],
    );
    return viraColorPalette[`vira-${color}-${shade}`].default;
}

/** How far back the usage view looks. */
export enum UsageRange {
    Week = 'week',
    Month = 'month',
    SixMonths = 'six-months',
    YearToDate = 'year-to-date',
    Year = 'year',
    ThreeYears = 'three-years',
}

/**
 * Each range's dropdown label and first day. A range ending `today` and spanning a duration starts
 * the day after `today` minus that duration.
 */
export const usageRanges: Readonly<
    Record<
        UsageRange,
        Readonly<{
            label: string;
            findFirstDay: (today: Readonly<FullDate>) => FullDate;
        }>
    >
> = {
    [UsageRange.Week]: {
        label: '1 week',
        findFirstDay(today) {
            return calculateRelativeDate(today, {
                weeks: -1,
                days: 1,
            });
        },
    },
    [UsageRange.Month]: {
        label: '1 month',
        findFirstDay(today) {
            return calculateRelativeDate(today, {
                months: -1,
                days: 1,
            });
        },
    },
    [UsageRange.SixMonths]: {
        label: '6 months',
        findFirstDay(today) {
            return calculateRelativeDate(today, {
                months: -6,
                days: 1,
            });
        },
    },
    [UsageRange.YearToDate]: {
        label: 'YTD',
        findFirstDay(today) {
            return {
                ...today,
                month: 1,
                day: 1,
            };
        },
    },
    [UsageRange.Year]: {
        label: '1 year',
        findFirstDay(today) {
            return calculateRelativeDate(today, {
                years: -1,
                days: 1,
            });
        },
    },
    [UsageRange.ThreeYears]: {
        label: '3 years',
        findFirstDay(today) {
            return calculateRelativeDate(today, {
                years: -3,
                days: 1,
            });
        },
    },
};

/** How many local days `range` holds when it ends with `today`, today included. */
export function countRangeDays(
    range: UsageRange,
    today: Readonly<FullDate> = getNowInUserTimezone(),
) {
    return (
        diffDates(
            {
                start: usageRanges[range].findFirstDay(today),
                end: today,
            },
            {
                days: true,
            },
        ).days + 1
    );
}

export function findFirstRecentDay(
    dayCount: number,
    today: Readonly<FullDate> = getNowInUserTimezone(),
) {
    return calculateRelativeDate(today, {
        days: 1 - dayCount,
    });
}

/** The `dayCount` local days ending with `today`, oldest first, as YYYY-MM-DD. */
export function listRecentDays(dayCount: number, today?: Readonly<FullDate> | undefined) {
    /** Finds the first day once and steps from it, instead of calculating a relative date per day. */
    const firstDay = toLuxonDateTime(findFirstRecentDay(dayCount, today));
    return createArray(dayCount, (index) => {
        const day = firstDay.plus({
            days: index,
        });
        return toSimpleDatePartString({
            year: day.year,
            month: assertWrapMonthNumber(day.month),
            day: assertWrapDayOfMonth(day.day),
        });
    });
}

/** The speeds each provider offers, slowest first. */
export const providerSpeeds: Readonly<Record<UsageProvider, ReadonlyArray<UsageSpeed>>> = {
    [UsageProvider.Claude]: [
        UsageSpeed.Standard,
        UsageSpeed.Fast,
    ],
    [UsageProvider.Codex]: [
        UsageSpeed.Standard,
        UsageSpeed.Fast,
        UsageSpeed.Ultrafast,
    ],
    [UsageProvider.Antigravity]: [
        UsageSpeed.Standard,
    ],
    [UsageProvider.Custom]: [
        UsageSpeed.Standard,
    ],
};

type DailyUsageEntries = ReadonlyArray<Readonly<DailyUsage>>;

type UsageAuthMethods = ReadonlyArray<Readonly<AuthMethodInfo>>;

function toUsageSourceKey({
    provider,
    customProviderName,
}: Readonly<{
    provider: UsageProvider;
    customProviderName: string | undefined;
}>) {
    return isSplitByCustomProvider[provider] ? `${provider}:${customProviderName || ''}` : provider;
}

/** The steps of a provider's hue, which custom providers take in turn. */
const customProviderShades = getEnumValues(UsageSpeed);

/**
 * What the Usage page shows usage apart by: each provider, with those `isSplitByCustomProvider`
 * split into one source per custom provider name, in `UsageProvider` order. Lists a source with no
 * usage too, so it keeps its legend entry and its color.
 */
export function listUsageSources(authMethods: UsageAuthMethods) {
    return getEnumValues(UsageProvider).flatMap((provider) => {
        if (!isSplitByCustomProvider[provider]) {
            return [
                {
                    key: toUsageSourceKey({
                        provider,
                        customProviderName: undefined,
                    }),
                    label: usageProviderLabels[provider],
                    speeds: providerSpeeds[provider].map((speed) => {
                        return {
                            speed,
                            color: providerColors[provider][speed],
                        };
                    }),
                },
            ];
        }
        const authMethodsByCustomProvider = Map.groupBy(
            authMethods.filter((authMethod) => authMethod.provider === provider),
            ({customProviderName}) => customProviderName || undefined,
        );
        return [
            ...authMethodsByCustomProvider,
        ].map(
            (
                [
                    customProviderName,
                    customProviderAuthMethods,
                ],
                index,
            ) => {
                const shade = assertWrap.isDefined(
                    customProviderShades[index % customProviderShades.length],
                );
                const pickedColor = customProviderAuthMethods.find(
                    ({customProviderColor}) => customProviderColor,
                )?.customProviderColor;
                const pickedValue =
                    pickedColor && viraColorPalette[`vira-${pickedColor}-500`].default;
                return {
                    key: toUsageSourceKey({
                        provider,
                        customProviderName,
                    }),
                    label: customProviderName || usageProviderLabels[provider],
                    speeds: providerSpeeds[provider].map((speed) => {
                        return {
                            speed,
                            color: pickedValue
                                ? {
                                      light: pickedValue,
                                      dark: pickedValue,
                                  }
                                : providerColors[provider][shade],
                        };
                    }),
                };
            },
        );
    });
}

export type UsageSource = ReturnType<typeof listUsageSources>[number];

const sourceGroupsByAuthMethods = new WeakMap<
    UsageAuthMethods,
    WeakMap<DailyUsageEntries, ReadonlyMap<UsageSource['key'], DailyUsageEntries>>
>();

/** `daily` grouped by the key of the `listUsageSources` entry that spent it. */
export function groupDailyBySource({
    daily,
    authMethods,
}: Readonly<{
    daily: DailyUsageEntries;
    authMethods: UsageAuthMethods;
}>) {
    const groupsByDaily = getOrSetFromMap(
        sourceGroupsByAuthMethods,
        authMethods,
        () => new WeakMap(),
    );
    return getOrSetFromMap(groupsByDaily, daily, () => {
        const authMethodsByKey = new Map(
            authMethods.map((authMethod) => {
                return [
                    authMethod.key,
                    authMethod,
                ];
            }),
        );
        return Map.groupBy(daily, ({provider, authMethodKey}) => {
            return toUsageSourceKey({
                provider,
                customProviderName:
                    authMethodsByKey.get(authMethodKey)?.customProviderName || undefined,
            });
        });
    });
}

/**
 * Each of `sources`' speeds' value on each of `days`, zero on days it wasn't used. Every speed a
 * source offers is listed, used or not, so each keeps its legend entry.
 */
export function toSpeedDailyValues({
    daily,
    days,
    measure,
    sources,
    authMethods,
}: Readonly<{
    daily: DailyUsageEntries;
    days: ReadonlyArray<string>;
    measure: UsageMeasure;
    sources: ReadonlyArray<UsageSource>;
    authMethods: UsageAuthMethods;
}>) {
    const dailyBySource = groupDailyBySource({
        daily,
        authMethods,
    });
    return sources.flatMap((source) => {
        const sourceDaily = dailyBySource.get(source.key);
        const dailyBySpeed = sourceDaily && groupDailyBySpeed(sourceDaily);
        return source.speeds.map(({speed, color}) => {
            return {
                label: source.label,
                speed,
                color,
                values: sumDailyValues({
                    daily: dailyBySpeed?.get(speed) || [],
                    days,
                    measure,
                }),
            };
        });
    });
}

const speedGroupsByDaily = new WeakMap<
    DailyUsageEntries,
    ReadonlyMap<DailyUsage['speed'], DailyUsageEntries>
>();

function groupDailyBySpeed(daily: DailyUsageEntries) {
    return getOrSetFromMap(speedGroupsByDaily, daily, () => {
        return Map.groupBy(daily, ({speed}) => speed);
    });
}

const authMethodGroupsByDaily = new WeakMap<
    DailyUsageEntries,
    ReadonlyMap<DailyUsage['authMethodKey'], DailyUsageEntries>
>();

export function groupDailyByAuthMethod(daily: DailyUsageEntries) {
    return getOrSetFromMap(authMethodGroupsByDaily, daily, () => {
        return Map.groupBy(daily, ({authMethodKey}) => authMethodKey);
    });
}

/** Each of `authMethodKeys`' value on each of `days`, zero on days it wasn't used. */
export function toAuthMethodDailyValues({
    daily,
    days,
    measure,
    authMethodKeys,
}: Readonly<{
    daily: DailyUsageEntries;
    days: ReadonlyArray<string>;
    measure: UsageMeasure;
    authMethodKeys: ReadonlyArray<string>;
}>) {
    if (!authMethodKeys.length) {
        return [];
    }
    const dailyByAuthMethod = groupDailyByAuthMethod(daily);
    return authMethodKeys.map((authMethodKey) => {
        return {
            authMethodKey,
            values: sumDailyValues({
                daily: dailyByAuthMethod.get(authMethodKey) || [],
                days,
                measure,
            }),
        };
    });
}

const dayGroupsByDaily = new WeakMap<
    DailyUsageEntries,
    ReadonlyMap<DailyUsage['day'], DailyUsageEntries>
>();

export function groupDailyByDay(daily: DailyUsageEntries) {
    return getOrSetFromMap(dayGroupsByDaily, daily, () => {
        return Map.groupBy(daily, ({day}) => day);
    });
}

const dailyValuesByEntries = new WeakMap<
    DailyUsageEntries,
    Map<UsageMeasure, Map<DailyUsage['day'], number>>
>();

function sumDailyValues({
    daily,
    days,
    measure,
}: Readonly<{
    daily: DailyUsageEntries;
    days: ReadonlyArray<string>;
    measure: UsageMeasure;
}>) {
    if (!days.length) {
        return [];
    } else if (!daily.length) {
        return days.map(() => 0);
    }
    const usageByDay = groupDailyByDay(daily);
    const valuesByMeasure = getOrSetFromMap(dailyValuesByEntries, daily, () => new Map());
    const valuesByDay = getOrSetFromMap(valuesByMeasure, measure, () => new Map());
    return days.map((day) => {
        const cached = valuesByDay.get(day);
        if (cached != undefined) {
            return cached;
        }
        const entries = usageByDay.get(day);
        if (!entries) {
            return 0;
        }
        const value = entries.reduce(
            (sum, entry) => sum + usageMeasureReaders[measure](entry.totals),
            0,
        );
        valuesByDay.set(day, value);
        return value;
    });
}

type TotaledEntries = ReadonlyArray<Readonly<SelectFrom<DailyUsage, {totals: true}>>>;

const totalsByEntries = new WeakMap<TotaledEntries, Readonly<UsageTotals>>();

export function sumTotals(entries: TotaledEntries) {
    const cachedTotals = getOrSetFromMap(totalsByEntries, entries, () => {
        return entries.reduce<UsageTotals>(
            (sum, {totals}) => {
                return {
                    inputTokens: sum.inputTokens + totals.inputTokens,
                    outputTokens: sum.outputTokens + totals.outputTokens,
                    cacheReadTokens: sum.cacheReadTokens + totals.cacheReadTokens,
                    cacheWriteTokens: sum.cacheWriteTokens + totals.cacheWriteTokens,
                    costUsd: sum.costUsd + totals.costUsd,
                    realCostUsd: sum.realCostUsd + totals.realCostUsd,
                    hasUnpricedTokens: sum.hasUnpricedTokens || totals.hasUnpricedTokens,
                };
            },
            {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0,
                realCostUsd: 0,
                hasUnpricedTokens: false,
            },
        );
    });
    /** A copy keeps a caller that edits the result from changing the cached totals. */
    return {
        ...cachedTotals,
    };
}

const usdFormatter = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
});

export function formatUsd(value: number) {
    return usdFormatter.format(value);
}

const pricePerMillionTokensFormatter = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 3,
});

/** A price per token as USD per million tokens, the unit providers list prices in. */
export function formatPricePerMillionTokens(pricePerToken: number) {
    return pricePerMillionTokensFormatter.format(pricePerToken * 1_000_000);
}

const tokenCountFormatter = new Intl.NumberFormat(undefined, {
    notation: 'compact',
    maximumFractionDigits: 1,
});

/** A token count shortened the way the user's locale shortens big numbers, such as `1.2M`. */
export function formatTokenCount(value: number) {
    return tokenCountFormatter.format(value);
}

const dayFormatter = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    /** `Date.parse` reads a bare date as UTC midnight, so formatting in UTC keeps its day. */
    timeZone: 'UTC',
});

/** A YYYY-MM-DD day as the user's locale writes a short date, such as `Nov 19`. */
export function formatDay(day: string) {
    return dayFormatter.format(Date.parse(day));
}

const labelsByDays = new WeakMap<ReadonlyArray<string>, ReadonlyArray<string>>();
const lastFormattedRange: {
    current: Readonly<{days: ReadonlyArray<string>; labels: ReadonlyArray<string>}> | undefined;
} = {
    current: undefined,
};

export function formatDays(days: ReadonlyArray<string>) {
    return getOrSetFromMap(labelsByDays, days, () => {
        const previous = lastFormattedRange.current;
        if (
            previous?.days.length === days.length &&
            previous.days.every((day, index) => day === days[index])
        ) {
            return previous.labels;
        }
        const labels = days.map(formatDay);
        lastFormattedRange.current = {
            days: [...days],
            labels,
        };
        return labels;
    });
}

/** The last segment of `path`. */
export function findPathName(path: string) {
    return path.split('/').findLast(Boolean) || path;
}

/** A PR's `owner/repo#number` from its GitHub URL, or the URL itself when it isn't one. */
export function shortenPrUrl(prUrl: string) {
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(prUrl);
    return match ? `${match[1]}#${match[2]}` : prUrl;
}
