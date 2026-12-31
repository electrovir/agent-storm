// cspell:word ultrafast

import {definePluginApi, ThreadOrigin} from '@agent-storm/common';
import {createFullDateInUserTimezone, toSimpleDatePartString} from 'date-vir';
import {defineShape, enumShape, nullableShape} from 'object-shape-tester';

export const usagePluginId = 'usage';

/** The plugin whose AI run spent the tokens, by who started the thread that ran it. */
export const threadOriginPluginLabels: Readonly<Record<ThreadOrigin, string>> = {
    [ThreadOrigin.User]: 'Build',
    [ThreadOrigin.SideChat]: 'Build',
    [ThreadOrigin.PaneChat]: 'Build',
    [ThreadOrigin.Review]: 'Review',
    [ThreadOrigin.Watch]: 'Review',
    [ThreadOrigin.SelfImprove]: 'Build',
    [ThreadOrigin.Bot]: 'Build',
};

export enum UsageProvider {
    Claude = 'claude',
    Codex = 'codex',
    Antigravity = 'antigravity',
    /** A custom provider the user added. Its `AuthMethodInfo` names which. */
    Custom = 'custom',
}

export const usageProviderLabels: Readonly<Record<UsageProvider, string>> = {
    [UsageProvider.Claude]: 'Claude',
    [UsageProvider.Codex]: 'Codex',
    [UsageProvider.Antigravity]: 'Antigravity',
    [UsageProvider.Custom]: 'Custom',
};

/**
 * Whether the Usage page shows the provider's usage split by its auth methods'
 * `customProviderName`, and shows nothing for it until it has an auth method.
 */
export const isSplitByCustomProvider: Readonly<Record<UsageProvider, boolean>> = {
    [UsageProvider.Claude]: false,
    [UsageProvider.Codex]: false,
    [UsageProvider.Antigravity]: false,
    [UsageProvider.Custom]: true,
};

/** How the provider was signed in when it spent the tokens. */
export enum UsageAuthMethod {
    /** A subscription plan's login, such as claude.ai or ChatGPT. */
    Plan = 'plan',
    ApiKey = 'apiKey',
}

export const loginAuthMethodSuffixes: Readonly<Record<UsageAuthMethod, string>> = {
    [UsageAuthMethod.Plan]: '(plan)',
    [UsageAuthMethod.ApiKey]: '(API key)',
};

/** The label of an auth method the user hasn't named, such as `Claude login (plan)`. */
export function formatLoginLabel({
    providerName,
    authMethod,
}: Readonly<{providerName: string; authMethod: UsageAuthMethod}>) {
    return `${providerName} login ${loginAuthMethodSuffixes[authMethod]}`;
}

/** The server's local day, as YYYY-MM-DD. */
export function toLocalDay(epochMilliseconds: number) {
    return toSimpleDatePartString(createFullDateInUserTimezone(epochMilliseconds));
}

/** A color an auth method or custom provider shows in, named as Vira's theme colors are. */
export enum AuthMethodColor {
    Red = 'red',
    Yellow = 'yellow',
    Green = 'green',
    Teal = 'teal',
    Blue = 'blue',
    Purple = 'purple',
    Pink = 'pink',
    Tan = 'tan',
}

/** Starts every `AuthMethodInfo` key that stands for a provider's own login. */
export const loginAuthMethodKeyPrefix = 'login:';

/** Whether `key` stands for a provider's own login rather than an Agent Storm auth method. */
export function isLoginAuthMethodKey(key: string) {
    return key.startsWith(loginAuthMethodKeyPrefix);
}

/** A login that spent tokens or has plan limits. */
export const authMethodInfoShape = defineShape({
    /** An Agent Storm auth method's id, or a key standing for a provider's own login. */
    key: '',
    label: '',
    provider: enumShape(UsageProvider),
    authMethod: enumShape(UsageAuthMethod),
    /** Unset when the user picked none, and for a provider's own login. */
    color: nullableShape(enumShape(AuthMethodColor)),
    /** The custom provider a `UsageProvider.Custom` auth method logs in to. */
    customProviderName: nullableShape(''),
    /** The color the user picked for that custom provider. */
    customProviderColor: nullableShape(enumShape(AuthMethodColor)),
    /** That custom provider's logo, as a PNG data URL. */
    customProviderLogoDataUrl: nullableShape(''),
    /** The user left it out of the Usage page. */
    isHidden: false,
});

export type AuthMethodInfo = typeof authMethodInfoShape.runtimeType;

/** The service tier a model response ran on, slowest first. */
export enum UsageSpeed {
    Standard = 'standard',
    Fast = 'fast',
    Ultrafast = 'ultrafast',
}

/** Appended to a provider's label. Empty for standard speed, which the provider's label alone means. */
export const usageSpeedSuffixes: Readonly<Record<UsageSpeed, string>> = {
    [UsageSpeed.Standard]: '',
    [UsageSpeed.Fast]: 'fast',
    [UsageSpeed.Ultrafast]: 'ultrafast',
};

export const planLimitWindowShape = defineShape({
    /** The provider's own name for the window, such as `five_hour`, stable across readings. */
    windowId: '',
    label: '',
    /** 0 to 100. */
    usedPercent: 0,
    /** Epoch milliseconds. */
    resetsAt: nullableShape(0),
});

export type PlanLimitWindow = typeof planLimitWindowShape.runtimeType;

/** How far along a free reset of a plan's limits is. */
export enum PlanResetCreditStatus {
    Available = 'available',
    /** Being used right now. */
    Redeeming = 'redeeming',
    Redeemed = 'redeemed',
    /** A status Agent Storm doesn't know. */
    Unknown = 'unknown',
}

/** A free reset of a plan's limits. */
export const planResetCreditShape = defineShape({
    /** The provider's id for it, which using it takes. */
    id: '',
    /** The provider's name for it, such as `Full reset (Weekly + 5 hr)`. */
    title: nullableShape(''),
    description: nullableShape(''),
    status: enumShape(PlanResetCreditStatus),
    /** Epoch milliseconds. */
    grantedAt: 0,
    /** Epoch milliseconds. Unset when it never expires. */
    expiresAt: nullableShape(0),
});

export type PlanResetCredit = typeof planResetCreditShape.runtimeType;

export const planLimitsShape = defineShape({
    provider: enumShape(UsageProvider),
    /** The `AuthMethodInfo` whose plan this is. */
    authMethodKey: '',
    /** The subscription, such as `max` or `plus`, when the provider names it. */
    planName: nullableShape(''),
    windows: [
        planLimitWindowShape,
    ],
    /** Free resets of the plan's limits it has left. Unset when the provider doesn't say. */
    resetCreditCount: nullableShape(0),
    /**
     * The plan's free resets, which may be fewer than `resetCreditCount` since the provider can cap
     * the list. Unset when the provider doesn't list them.
     */
    resetCredits: nullableShape([
        planResetCreditShape,
    ]),
    /** Why the latest reading failed. The windows are then the last successful reading's. */
    problem: nullableShape(''),
    /** Epoch milliseconds of the latest reading attempt. Zero before the first. */
    checkedAt: 0,
});

export type PlanLimits = typeof planLimitsShape.runtimeType;

export const usageTotalsShape = defineShape({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    /** The part of `costUsd` no subscription plan covered, so it was really spent. */
    realCostUsd: 0,
    /** Some tokens used a model without a known price, so `costUsd` leaves them out. */
    hasUnpricedTokens: false,
});

export type UsageTotals = typeof usageTotalsShape.runtimeType;

export const dailyUsageShape = defineShape({
    /** The server's local day, as YYYY-MM-DD. */
    day: '',
    provider: enumShape(UsageProvider),
    speed: enumShape(UsageSpeed),
    authMethodKey: '',
    totals: usageTotalsShape,
});

export type DailyUsage = typeof dailyUsageShape.runtimeType;

/** Usage for one place a plugin ran AI: a folder, a thread, or a PR. */
export const usageGroupShape = defineShape({
    origin: nullableShape(enumShape(ThreadOrigin)),
    provider: enumShape(UsageProvider),
    repoPath: '',
    folder: '',
    threadId: nullableShape(''),
    prUrl: nullableShape(''),
    label: nullableShape(''),
    totals: usageTotalsShape,
    /** The part of `totals` spent at a faster speed. Unset when none was. */
    fastTotals: nullableShape(usageTotalsShape),
});

export type UsageGroup = typeof usageGroupShape.runtimeType;

/** Usage of one model, with the price it costs now. */
export const modelUsageShape = defineShape({
    provider: enumShape(UsageProvider),
    model: '',
    totals: usageTotalsShape,
    /** USD per token at standard speed. Unset while the model has no known price. */
    price: nullableShape({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        /**
         * The server's local day the price took effect, as YYYY-MM-DD. Unset for the first price
         * known for the model.
         */
        sinceDay: nullableShape(''),
    }),
});

export type ModelUsage = typeof modelUsageShape.runtimeType;

export const planLimitPointShape = defineShape({
    provider: enumShape(UsageProvider),
    authMethodKey: '',
    windowId: '',
    label: '',
    usedPercent: 0,
    /** Epoch milliseconds. */
    recordedAt: 0,
});

export type PlanLimitPoint = typeof planLimitPointShape.runtimeType;

const usagePlansRequestFields = {
    /** Epoch milliseconds of the first plan-limit reading to include. */
    planHistorySince: 0,
    /** Revision of the history already loaded for this range or a wider one. */
    knownPlanHistoryRevision: nullableShape(''),
};

const usagePlansResponseFields = {
    /** Each plan's latest limits, without reading them again. */
    planLimits: [
        planLimitsShape,
    ],
    /** Omitted when the caller already has this revision's readings. */
    planHistory: nullableShape([
        planLimitPointShape,
    ]),
    planHistoryRevision: '',
};

export const usageApi = definePluginApi({
    pluginId: usagePluginId,
    calls: {
        /** Everything the Usage page shows. Leaves out the usage of the hidden auth methods. */
        readUsage: {
            requestShape: defineShape({
                /** The first local day to include, as YYYY-MM-DD. */
                sinceDay: '',
                ...usagePlansRequestFields,
            }),
            responseShape: defineShape({
                /** Every auth method, hidden or not. */
                authMethods: [
                    authMethodInfoShape,
                ],
                ...usagePlansResponseFields,
                daily: [
                    dailyUsageShape,
                ],
                /** Ordered by real cost, then by cost, highest first. */
                groups: [
                    usageGroupShape,
                ],
                /** Ordered by real cost, then by cost, highest first. */
                models: [
                    modelUsageShape,
                ],
            }),
        },
        readUsagePlans: {
            requestShape: defineShape(usagePlansRequestFields),
            responseShape: defineShape(usagePlansResponseFields),
        },
        /** Hides these auth methods from the Usage page and shows every other one. */
        setHiddenAuthMethods: {
            requestShape: defineShape({
                authMethodKeys: [
                    '',
                ],
            }),
            responseShape: defineShape({}),
        },
    },
    events: {
        planLimitsChanged: defineShape({}),
        /** An auth method was hidden, shown, renamed, or added. */
        authMethodsChanged: defineShape({}),
        /** New usage was recorded. Sent at most every few seconds. */
        usageRecorded: defineShape({}),
    },
});
