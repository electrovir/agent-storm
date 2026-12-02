// cspell:word ultrafast

import {assertWrap} from '@augment-vir/assert';
import {createArray, getEnumValues} from '@augment-vir/common';
import {
    calculateRelativeDate,
    getNowInUserTimezone,
    toSimpleDatePartString,
    type FullDate,
} from 'date-vir';
import {viraColorPalette} from 'vira';
import {
    UsageProvider,
    UsageSpeed,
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
 * categorical slot, Codex the first, and Antigravity the third. Faster speeds take steps of that
 * hue further from the chart's surface: darker in light mode, lighter in dark mode.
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
    authMethod: Readonly<Pick<AuthMethodInfo, 'key' | 'color'>>;
    authMethods: ReadonlyArray<Readonly<Pick<AuthMethodInfo, 'key' | 'color'>>>;
    isDark: boolean;
}>) {
    const mode = isDark ? 'dark' : 'light';
    if (!authMethod.color) {
        return assertWrap.isDefined(
            authMethodColors[
                authMethods.findIndex((other) => other.key === authMethod.key) %
                    authMethodColors.length
            ],
        )[mode];
    }
    const shade = assertWrap.isDefined(
        sharedColorShades[mode][
            authMethods
                .filter((other) => other.color === authMethod.color)
                .findIndex((other) => other.key === authMethod.key) % sharedColorShades[mode].length
        ],
    );
    return viraColorPalette[`vira-${authMethod.color}-${shade}`].default;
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
    const firstDay = findFirstRecentDay(dayCount, today);
    return createArray(dayCount, (index) => {
        return toSimpleDatePartString(
            calculateRelativeDate(firstDay, {
                days: index,
            }),
        );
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
};

/**
 * Each provider and speed's value on each of `days`, zero on days it wasn't used. Every speed the
 * provider offers is listed, used or not, so each keeps its legend entry.
 */
export function toSpeedDailyValues({
    daily,
    days,
    measure,
}: Readonly<{
    daily: ReadonlyArray<Readonly<DailyUsage>>;
    days: ReadonlyArray<string>;
    measure: UsageMeasure;
}>) {
    return getEnumValues(UsageProvider).flatMap((provider) => {
        return providerSpeeds[provider].map((speed) => {
            return {
                provider,
                speed,
                values: sumDailyValues({
                    daily: daily.filter((entry) => {
                        return entry.provider === provider && entry.speed === speed;
                    }),
                    days,
                    measure,
                }),
            };
        });
    });
}

/** Each of `authMethodKeys`' value on each of `days`, zero on days it wasn't used. */
export function toAuthMethodDailyValues({
    daily,
    days,
    measure,
    authMethodKeys,
}: Readonly<{
    daily: ReadonlyArray<Readonly<DailyUsage>>;
    days: ReadonlyArray<string>;
    measure: UsageMeasure;
    authMethodKeys: ReadonlyArray<string>;
}>) {
    return authMethodKeys.map((authMethodKey) => {
        return {
            authMethodKey,
            values: sumDailyValues({
                daily: daily.filter((entry) => entry.authMethodKey === authMethodKey),
                days,
                measure,
            }),
        };
    });
}

function sumDailyValues({
    daily,
    days,
    measure,
}: Readonly<{
    daily: ReadonlyArray<Readonly<DailyUsage>>;
    days: ReadonlyArray<string>;
    measure: UsageMeasure;
}>) {
    if (!days.length) {
        return [];
    }
    const usageByDay = Map.groupBy(daily, ({day}) => day);
    return days.map((day) => {
        return (
            usageByDay
                .get(day)
                ?.reduce((sum, entry) => sum + usageMeasureReaders[measure](entry.totals), 0) ?? 0
        );
    });
}

export function sumTotals(daily: ReadonlyArray<Readonly<DailyUsage>>) {
    return daily.reduce(
        (sum, entry) => {
            return {
                inputTokens: sum.inputTokens + entry.totals.inputTokens,
                outputTokens: sum.outputTokens + entry.totals.outputTokens,
                cacheReadTokens: sum.cacheReadTokens + entry.totals.cacheReadTokens,
                cacheWriteTokens: sum.cacheWriteTokens + entry.totals.cacheWriteTokens,
                costUsd: sum.costUsd + entry.totals.costUsd,
                realCostUsd: sum.realCostUsd + entry.totals.realCostUsd,
                hasUnpricedTokens: sum.hasUnpricedTokens || entry.totals.hasUnpricedTokens,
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
}

export function formatUsd(value: number) {
    return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(value);
}

/** A price per token as USD per million tokens, the unit providers list prices in. */
export function formatPricePerMillionTokens(pricePerToken: number) {
    return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: 3,
    }).format(pricePerToken * 1_000_000);
}

/** A token count shortened the way the user's locale shortens big numbers, such as `1.2M`. */
export function formatTokenCount(value: number) {
    return new Intl.NumberFormat(undefined, {
        notation: 'compact',
        maximumFractionDigits: 1,
    }).format(value);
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

/** The last segment of `path`. */
export function findPathName(path: string) {
    return path.split('/').findLast(Boolean) || path;
}

/** A PR's `owner/repo#number` from its GitHub URL, or the URL itself when it isn't one. */
export function shortenPrUrl(prUrl: string) {
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(prUrl);
    return match ? `${match[1]}#${match[2]}` : prUrl;
}
