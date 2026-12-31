import {type BotLimits} from '@agent-storm/bot/src/bot-limits.js';
import {BotAiRunStatus, type EndedBotAiRunStatus} from '@agent-storm/bot/src/protocol.js';
import {type AnyDuration, convertDuration} from 'date-vir';
import {spendBreachMessages} from '../util/bot-reports.js';
import {readMaxSpendPerDayUsd} from '../util/bot-spend-limit.js';

/** Each of the bot's own limits, unless its settings override it. A spend override of 0 wins. */
export function readBotLimits({
    overrides,
    defaults,
}: Readonly<{
    overrides: Readonly<BotLimits> | null | undefined;
    defaults: Readonly<BotLimits> | null | undefined;
}>) {
    return {
        maxSpendPerDayUsd: readMaxSpendPerDayUsd({
            overrides,
            defaults,
        }),
        maxAiRunDuration: overrides?.maxAiRunDuration || defaults?.maxAiRunDuration,
    };
}

/**
 * Why a bot that spent `cost` in the last 24 hours can't run more AI, if it can't. `cost` is
 * undefined without the Usage plugin.
 */
export function findSpendBreach({
    maxSpendPerDayUsd,
    cost,
}: Readonly<{
    maxSpendPerDayUsd: number;
    cost: Readonly<{costUsd: number; hasUnpricedTokens: boolean}> | undefined;
}>) {
    if (!cost) {
        return spendBreachMessages.usageOff;
    } else if (cost.hasUnpricedTokens) {
        return spendBreachMessages.unpriced;
    } else if (cost.costUsd >= maxSpendPerDayUsd) {
        return spendBreachMessages.overLimit({
            costUsd: cost.costUsd,
            maxSpendPerDayUsd,
        });
    } else {
        return undefined;
    }
}

/** Whether an AI run that started at `startedAt` went past `maxAiRunDuration`. */
export function isAiRunTimedOut({
    maxAiRunDuration,
    startedAt,
    now,
}: Readonly<{
    maxAiRunDuration: Readonly<AnyDuration> | null | undefined;
    /** Epoch milliseconds. */
    startedAt: number | undefined;
    /** Epoch milliseconds. */
    now: number;
}>) {
    return (
        !!maxAiRunDuration &&
        startedAt != undefined &&
        now - startedAt >=
            convertDuration(maxAiRunDuration, {
                milliseconds: true,
            }).milliseconds
    );
}

/**
 * How Agent Storm stops an AI run that hit one of its bot's limits, if it did. The time limit wins
 * over the spend limit.
 *
 * Annotated because the statuses would otherwise widen to every {@link BotAiRunStatus}.
 */
export function findAiRunStop({
    isTimedOut,
    spendBreach,
}: Readonly<{
    isTimedOut: boolean;
    spendBreach: string | undefined;
}>): Readonly<{status: EndedBotAiRunStatus; reason: string}> | undefined {
    if (isTimedOut) {
        return {
            status: BotAiRunStatus.TimedOut,
            reason: 'The AI run went past its time limit, so Agent Storm stopped it.',
        };
    } else if (spendBreach) {
        return {
            status: BotAiRunStatus.OverSpendLimit,
            reason: `${spendBreach} Agent Storm stopped the AI run.`,
        };
    } else {
        return undefined;
    }
}
