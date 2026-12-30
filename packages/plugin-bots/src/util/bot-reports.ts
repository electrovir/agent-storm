const costReportStart = "The bot's AI cost $";

/** Why a bot can't run AI under its spend limit. Each can start one of a run's report lines. */
export const spendBreachMessages = {
    usageOff: 'Turn on Usage, which checks the spend limit, for this bot to run AI.',
    unpriced:
        "The bot's AI ran on a model Usage has no price for, so its spend limit can't be checked.",
    overLimit({
        costUsd,
        maxSpendPerDayUsd,
    }: Readonly<{costUsd: number; maxSpendPerDayUsd: number}>) {
        return `${costReportStart}${costUsd.toFixed(2)} in the last 24 hours, reaching its $${maxSpendPerDayUsd} limit.`;
    },
};

/**
 * A stable key for spend-limit report lines so repeated threshold messages in one run collapse even
 * when the 24-hour dollar amount shifts between checks.
 */
function readSpendLimitReportKey(line: string) {
    if (line.startsWith(costReportStart)) {
        /** Everything after the dollar amount. */
        return `cost:${line.slice(line.indexOf(' ', costReportStart.length))}`;
    }
    const isStaticBreach = [
        spendBreachMessages.usageOff,
        spendBreachMessages.unpriced,
    ].some((message) => line.startsWith(message));
    return isStaticBreach ? line : undefined;
}

/**
 * Collapses repeated spend-limit report lines in a run, keeping each kind at its first position
 * with the latest dollar amount.
 */
export function dedupeSpendLimitReports(reports: ReadonlyArray<string>) {
    const keys = reports.map(readSpendLimitReportKey);
    return reports.flatMap((line, index) => {
        const key = keys[index];
        if (!key) {
            return [line];
        }
        return keys.indexOf(key) === index ? reports[keys.lastIndexOf(key)] || [] : [];
    });
}
