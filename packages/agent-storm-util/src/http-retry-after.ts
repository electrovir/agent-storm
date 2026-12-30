import {convertDuration, isValidHttpDateString} from 'date-vir';

/**
 * The earliest retry time in epoch milliseconds from an HTTP `Retry-After` header. Invalid values
 * have no deadline.
 *
 * @category Util
 */
export function readRetryAfterResumeAtMs(header: string | null | undefined) {
    const retryAfter = header?.trim();
    if (!retryAfter) {
        return undefined;
    }
    const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : NaN;
    if (!Number.isSafeInteger(seconds)) {
        return isValidHttpDateString(retryAfter) ? Date.parse(retryAfter) : undefined;
    }
    const retryAtMs =
        Date.now() +
        convertDuration(
            {
                seconds,
            },
            {
                milliseconds: true,
            },
        ).milliseconds;
    return Number.isSafeInteger(retryAtMs) ? retryAtMs : undefined;
}
