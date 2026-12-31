import {type BotLimits} from '@agent-storm/bot/src/bot-limits.js';
import {
    calculateRelativeDate,
    clearTime,
    getNowInUserTimezone,
    toTimestamp,
    type FullDate,
} from 'date-vir';

/**
 * Epoch milliseconds of midnight at the start of the current calendar day in `now`'s timezone.
 * Defaults to the user's current timezone.
 */
export function findStartOfDayTimestamp(now: Readonly<FullDate> = getNowInUserTimezone()) {
    return toTimestamp(clearTime(now));
}

/**
 * Epoch milliseconds of midnight at the start of the next calendar day in `now`'s timezone.
 * Defaults to the user's current timezone.
 */
export function findEndOfDayTimestamp(now: Readonly<FullDate> = getNowInUserTimezone()) {
    return toTimestamp(
        calculateRelativeDate(clearTime(now), {
            days: 1,
        }),
    );
}

/** Whether a spend-limit bypass timestamp is still active at `now`. */
export function isSpendLimitBypassed({
    bypassUntil,
    now,
}: Readonly<{
    /** Epoch milliseconds. */
    bypassUntil: number | null | undefined;
    /** Epoch milliseconds. */
    now: number;
}>) {
    return bypassUntil != undefined && now < bypassUntil;
}

/** The bot's effective daily spend limit in USD, with a settings override of 0 winning. */
export function readMaxSpendPerDayUsd({
    overrides,
    defaults,
}: Readonly<{
    overrides: Readonly<BotLimits> | null | undefined;
    defaults: Readonly<BotLimits> | null | undefined;
}>) {
    return overrides?.maxSpendPerDayUsd ?? defaults?.maxSpendPerDayUsd ?? undefined;
}
