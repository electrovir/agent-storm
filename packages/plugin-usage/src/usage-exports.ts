import {definePluginServerExportsKey, type ThreadOrigin} from '@agent-storm/common';
import {type PartialWithUndefined} from '@augment-vir/common';
import {
    usagePluginId,
    type AuthMethodColor,
    type PlanLimitPoint,
    type PlanLimits,
    type UsageAuthMethod,
    type UsageProvider,
    type UsageSpeed,
} from './usage-api.js';

/** Tokens one model spent on one AI run. */
export type UsageRecordInput = Readonly<
    {
        /** Recording the same key again replaces the earlier record instead of adding to it. */
        dedupeKey: string;
        origin: ThreadOrigin;
        provider: UsageProvider;
        model: string;
        speed: UsageSpeed;
        authMethod: UsageAuthMethod;
        /** Input tokens that weren't read from or written to the prompt cache. */
        inputTokens: number;
        /** Includes `reasoningTokens`. */
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        repoPath: string;
        folder: string;
    } & PartialWithUndefined<{
        reasoningTokens: number;
        /** What the provider says the run cost. Estimated from list prices when unset. */
        costUsd: number;
        /**
         * A subscription plan paid for the tokens. Unset counts them as really spent, as is usage a
         * plan login bills once the plan's limits are used up.
         */
        isPlanCovered: boolean;
        /** Epoch milliseconds. Now when unset. */
        occurredAt: number;
        /** The Agent Storm auth method that spent the tokens. Unset for the provider's own login. */
        savedAuthMethodId: string;
        threadId: string;
        prUrl: string;
        /** A name for the thread or PR, shown in the breakdowns. */
        label: string;
    }>
>;

/** What the Usage plugin's server part gives the plugins that log usage into it. */
export type UsageServerExports = Readonly<{
    recordUsage(record: UsageRecordInput): Promise<void>;
    /**
     * Reads the provider's plan limits again soon, for a provider run that reported its rate limits
     * changed. Calls close together share one reading.
     */
    notifyRateLimitsChanged(provider: UsageProvider): void;
    /**
     * Gives Agent Storm's auth methods their names, colors, and logos. A method missing from
     * `authMethods` keeps its name for the usage it already spent, and its plan limits stop
     * showing.
     */
    syncSavedAuthMethods(
        authMethods: ReadonlyArray<
            Readonly<{
                id: string;
                name: string;
                provider: UsageProvider;
                authMethod: UsageAuthMethod;
                color?: AuthMethodColor | undefined;
                /** The custom provider a `UsageProvider.Custom` auth method logs in to. */
                customProviderName?: string | undefined;
                /** The base URL of that custom provider's API. */
                customProviderBaseUrl?: string | undefined;
                customProviderColor?: AuthMethodColor | undefined;
                /** That custom provider's logo, as a PNG data URL. */
                customProviderLogoDataUrl?: string | undefined;
            }>
        >,
    ): Promise<void>;
    /** Records a reading of an Agent Storm plan login's plan limits. */
    recordSavedPlanLimits(
        params: Readonly<{
            savedAuthMethodId: string;
            planLimits: Readonly<Omit<PlanLimits, 'authMethodKey'>>;
            /**
             * What the plan billed beyond its limits this billing period. Unset when the reading
             * doesn't say.
             */
            overageSpentUsd?: number | undefined;
        }>,
    ): Promise<void>;
    /**
     * Sets the origin of the recorded usage that has none, for each thread `readThreads` returns.
     * `readThreads` isn't called when no usage lacks an origin.
     */
    fillThreadOrigins(
        readThreads: () => Promise<ReadonlyArray<Readonly<{id: string; origin: ThreadOrigin}>>>,
    ): Promise<void>;
    /**
     * What the threads' AI runs since `since` (epoch milliseconds) cost together. With
     * `hasUnpricedTokens`, some ran on a model with no known price, so the real cost is higher.
     */
    readThreadsCost(
        params: Readonly<{threadIds: ReadonlyArray<string>; since: number}>,
    ): Promise<{costUsd: number; hasUnpricedTokens: boolean}>;
    /**
     * The auth method that spent the thread's newest tokens: a saved auth method's id, or a key of
     * the provider's own login. Undefined for a thread without recorded usage.
     */
    findLastAuthMethodKey(threadId: string): Promise<string | undefined>;
    /** Every plan's latest limits, including the ones last read before a restart. */
    listLatestPlanLimits(): PlanLimits[];
    /** One plan's limit readings since `since` (epoch milliseconds), oldest first. */
    readPlanLimitHistory(
        params: Readonly<{authMethodKey: string; since: number}>,
    ): Promise<PlanLimitPoint[]>;
}>;

/**
 * Lives apart from the server part, so a plugin that logs usage imports this without bundling the
 * Usage plugin's server.
 */
export const usageExportsKey = definePluginServerExportsKey<UsageServerExports>(usagePluginId);
