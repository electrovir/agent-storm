import {ThreadOrigin} from '@agent-storm/common';
import {
    formatLoginLabel,
    loginAuthMethodSuffixes,
    toLocalDay,
    UsageAuthMethod,
    UsageProvider,
    usageProviderLabels,
    type UsageTotals,
} from '@agent-storm/plugin-usage/src/usage-api.js';
import {
    findPathName,
    formatTokenCount,
    formatUsd,
    shortenPrUrl,
    sumTotals,
    UsageMeasure,
    usageMeasureReaders,
} from '@agent-storm/plugin-usage/src/util/usage-chart.js';
import {assertWrap} from '@augment-vir/assert';
import {arrayToObject, getObjectTypedValues, groupArrayBy, wrapInTry} from '@augment-vir/common';
import {readFileIfExists} from '@augment-vir/node';
import {writeFileAtomically} from 'agent-storm-util';
import {
    calculateRelativeDate,
    createFullDateInUserTimezone,
    toSimpleDatePartString,
} from 'date-vir';
import {existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {
    assertWrapValidShape,
    defineShape,
    enumShape,
    nullableShape,
    parseJsonWithShape,
} from 'object-shape-tester';

const maxBreakdownRows = 10;

const threadOriginLabels: Readonly<Record<ThreadOrigin, string>> = {
    [ThreadOrigin.User]: 'Build',
    [ThreadOrigin.SideChat]: 'Build',
    [ThreadOrigin.PaneChat]: 'Build',
    [ThreadOrigin.Review]: 'Review',
    [ThreadOrigin.Watch]: 'Review',
    [ThreadOrigin.SelfImprove]: 'Self-improve',
    [ThreadOrigin.Bot]: 'Bot',
};

const authMethodRowShape = defineShape({
    key: '',
    name: nullableShape(''),
    provider: enumShape(UsageProvider),
    authMethod: enumShape(UsageAuthMethod),
    customProviderName: nullableShape(''),
    isHidden: 0,
});

const usageRowShape = defineShape({
    origin: nullableShape(enumShape(ThreadOrigin)),
    provider: enumShape(UsageProvider),
    model: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: nullableShape(0),
    isPlanCovered: 0,
    authMethod: enumShape(UsageAuthMethod),
    authMethodKey: '',
    repoPath: '',
    folder: '',
    threadId: nullableShape(''),
    prUrl: nullableShape(''),
    label: nullableShape(''),
});

export type WorkUsageEntry = Readonly<{
    name: string;
    location: string;
    provider: string;
    origin: string | undefined;
    totals: UsageTotals;
}>;

export type NamedUsageEntry = Readonly<{
    name: string;
    detail: string;
    totals: UsageTotals;
}>;

export type DailyUsageReportData = Readonly<{
    day: string;
    totals: UsageTotals;
    byWork: ReadonlyArray<WorkUsageEntry>;
    byRepo: ReadonlyArray<NamedUsageEntry>;
    byModel: ReadonlyArray<NamedUsageEntry>;
    byAuthMethod: ReadonlyArray<NamedUsageEntry>;
}>;

const dailyReportStateShape = defineShape({
    /** Local calendar day (YYYY-MM-DD) on which the last report was generated. */
    lastTriggeredDay: '',
    /** The report last opened in a Viewer tab, so the next one can close it. */
    openReportPath: '',
});

export type DailyReportState = typeof dailyReportStateShape.runtimeType;

function sumRows(rows: ReadonlyArray<Readonly<typeof usageRowShape.runtimeType>>) {
    return sumTotals(
        rows.map((row) => {
            const costUsd = row.costUsd ?? 0;
            return {
                totals: {
                    inputTokens: row.inputTokens,
                    outputTokens: row.outputTokens,
                    cacheReadTokens: row.cacheReadTokens,
                    cacheWriteTokens: row.cacheWriteTokens,
                    costUsd,
                    realCostUsd: row.isPlanCovered ? 0 : costUsd,
                    hasUnpricedTokens: row.costUsd == undefined,
                },
            };
        }),
    );
}

function findPreviousLocalDay(epochMilliseconds: number) {
    return toSimpleDatePartString(
        calculateRelativeDate(createFullDateInUserTimezone(epochMilliseconds), {
            days: -1,
        }),
    );
}

export function shouldGenerateDailyReport({
    now,
    lastUserInputAt,
    lastTriggeredDay,
}: Readonly<{
    now: number;
    lastUserInputAt: number | undefined;
    lastTriggeredDay: string | undefined;
}>) {
    const today = toLocalDay(now);
    const previousDay = findPreviousLocalDay(now);
    const shouldRun =
        lastUserInputAt != undefined &&
        toLocalDay(lastUserInputAt) === today &&
        lastTriggeredDay !== today;
    return {
        shouldRun,
        today,
        previousDay,
    };
}

export async function readDailyReportState(statePath: string) {
    const contents = await readFileIfExists(statePath);
    return contents
        ? wrapInTry(() => parseJsonWithShape(contents, dailyReportStateShape), {
              fallbackValue: undefined,
          })
        : undefined;
}

export async function saveDailyReportState(statePath: string, state: Readonly<DailyReportState>) {
    await writeFileAtomically({
        path: statePath,
        contents: JSON.stringify(state, undefined, 4),
    });
}

function escapeMarkdownCell(text: string) {
    /**
     * GFM turns bare URLs and email addresses into links, so escaping only link and image syntax
     * leaves those live. Every ASCII punctuation character can be backslash-escaped.
     */
    return text
        .replaceAll(/[!-/:-@[-`{-~]/g, '\\$&')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatShare({part, total}: Readonly<{part: number; total: number}>) {
    if (total <= 0) {
        return '0%';
    }
    const percent = (part / total) * 100;
    return percent >= 10 ? `${percent.toFixed(0)}%` : `${percent.toFixed(1)}%`;
}

export function readDailyUsageReportData({
    databasePath,
    day,
}: Readonly<{
    databasePath: string;
    day: string;
}>): DailyUsageReportData {
    if (!existsSync(databasePath)) {
        return {
            day,
            totals: sumRows([]),
            byWork: [],
            byRepo: [],
            byModel: [],
            byAuthMethod: [],
        };
    }

    const database = new DatabaseSync(databasePath, {
        readOnly: true,
    });
    try {
        const authMethodRows = database
            .prepare(
                `SELECT key, name, provider, authMethod, customProviderName, isHidden
                 FROM KnownAuthMethod`,
            )
            .all()
            .map((row) => assertWrapValidShape(row, authMethodRowShape));
        const hiddenKeys = authMethodRows.filter((row) => row.isHidden).map((row) => row.key);
        const authMethodLabels = arrayToObject(authMethodRows, (row) => {
            const providerName = row.customProviderName || usageProviderLabels[row.provider];
            return {
                key: row.key,
                value: {
                    label:
                        row.name ||
                        formatLoginLabel({
                            providerName,
                            authMethod: row.authMethod,
                        }),
                    detail: `${providerName} ${loginAuthMethodSuffixes[row.authMethod]}`,
                },
            };
        });

        /** Oldest first, so the last label found for a piece of work is its newest one. */
        const rows = database
            .prepare(
                `SELECT
                    origin,
                    provider,
                    model,
                    inputTokens,
                    outputTokens,
                    cacheReadTokens,
                    cacheWriteTokens,
                    costUsd,
                    isPlanCovered,
                    authMethod,
                    authMethodKey,
                    repoPath,
                    folder,
                    threadId,
                    prUrl,
                    label
                 FROM UsageRecord
                 WHERE day = ?
                 ORDER BY occurredAt ASC`,
            )
            .all(day)
            .map((row) => assertWrapValidShape(row, usageRowShape))
            .filter((row) => !hiddenKeys.includes(row.authMethodKey));

        function groupRows(toKey: (row: (typeof rows)[number]) => string) {
            return getObjectTypedValues(groupArrayBy(rows, toKey)).map((group) => {
                return {
                    first: assertWrap.isDefined(group[0]),
                    group,
                    totals: sumRows(group),
                };
            });
        }

        const byWork: WorkUsageEntry[] = groupRows((row) => {
            return JSON.stringify([
                row.origin || '',
                row.provider,
                row.repoPath,
                row.folder,
                row.threadId || '',
                row.prUrl || '',
            ]);
        }).map(({first, group, totals}) => {
            const repoName = findPathName(first.repoPath);
            const location =
                first.folder === first.repoPath || !first.folder
                    ? repoName
                    : `${repoName} / ${findPathName(first.folder)}`;
            const label = group.findLast((row) => row.label)?.label;
            return {
                name:
                    label || (first.prUrl ? shortenPrUrl(first.prUrl) : findPathName(first.folder)),
                location,
                provider: usageProviderLabels[first.provider],
                origin: first.origin ? threadOriginLabels[first.origin] : undefined,
                totals,
            };
        });

        const byRepo: NamedUsageEntry[] = groupRows((row) => row.repoPath || row.folder).map(
            ({first, totals}) => {
                const repoPath = first.repoPath || first.folder;
                return {
                    name: findPathName(repoPath),
                    detail: repoPath,
                    totals,
                };
            },
        );

        const byModel: NamedUsageEntry[] = groupRows((row) => `${row.provider}/${row.model}`).map(
            ({first, totals}) => {
                return {
                    name: first.model,
                    detail: usageProviderLabels[first.provider],
                    totals,
                };
            },
        );

        const byAuthMethod: NamedUsageEntry[] = groupRows((row) => row.authMethodKey).map(
            ({first, totals}) => {
                const fallback = `${usageProviderLabels[first.provider]} ${loginAuthMethodSuffixes[first.authMethod]}`;
                const known = authMethodLabels[first.authMethodKey];
                return {
                    name: known?.label || fallback,
                    detail: known?.detail || fallback,
                    totals,
                };
            },
        );

        return {
            day,
            totals: sumRows(rows),
            byWork,
            byRepo,
            byModel,
            byAuthMethod,
        };
    } finally {
        database.close();
    }
}

function sortByTokens<Entry extends Readonly<{totals: UsageTotals}>>(
    entries: ReadonlyArray<Entry>,
) {
    return entries.toSorted((first, second) => {
        return (
            usageMeasureReaders[UsageMeasure.Tokens](second.totals) -
                usageMeasureReaders[UsageMeasure.Tokens](first.totals) ||
            second.totals.realCostUsd - first.totals.realCostUsd
        );
    });
}

function rankBilledByRealCost<Entry extends Readonly<{totals: UsageTotals}>>(
    entries: ReadonlyArray<Entry>,
) {
    return entries
        .filter((entry) => entry.totals.realCostUsd > 0)
        .toSorted((first, second) => {
            return (
                second.totals.realCostUsd - first.totals.realCostUsd ||
                usageMeasureReaders[UsageMeasure.Tokens](second.totals) -
                    usageMeasureReaders[UsageMeasure.Tokens](first.totals)
            );
        });
}

function renderTokenTable(
    entries: ReadonlyArray<
        Readonly<{
            primary: string;
            secondary: string;
            totals: UsageTotals;
        }>
    >,
    {
        primaryHeader,
        secondaryHeader,
        totalTokens,
    }: Readonly<{
        primaryHeader: string;
        secondaryHeader: string;
        totalTokens: number;
    }>,
) {
    const shown = entries.slice(0, maxBreakdownRows);
    const remainingCount = entries.length - shown.length;
    const lines = [
        `| ${primaryHeader} | ${secondaryHeader} | Total Tokens | Share | Input | Output | Cache Read | Cache Write |`,
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
        ...shown.map((entry) => {
            return `| ${escapeMarkdownCell(entry.primary)} | ${escapeMarkdownCell(entry.secondary)} | ${formatTokenCount(usageMeasureReaders[UsageMeasure.Tokens](entry.totals))} | ${formatShare(
                {
                    part: usageMeasureReaders[UsageMeasure.Tokens](entry.totals),
                    total: totalTokens,
                },
            )} | ${formatTokenCount(entry.totals.inputTokens)} | ${formatTokenCount(entry.totals.outputTokens)} | ${formatTokenCount(entry.totals.cacheReadTokens)} | ${formatTokenCount(entry.totals.cacheWriteTokens)} |`;
        }),
    ];
    if (remainingCount > 0) {
        lines.push('', `_…and ${remainingCount} more._`);
    }
    return lines.join('\n');
}

function renderDollarTable(
    entries: ReadonlyArray<
        Readonly<{
            primary: string;
            secondary: string;
            totals: UsageTotals;
        }>
    >,
    {
        primaryHeader,
        secondaryHeader,
        totalRealCostUsd,
    }: Readonly<{
        primaryHeader: string;
        secondaryHeader: string;
        totalRealCostUsd: number;
    }>,
) {
    const shown = entries.slice(0, maxBreakdownRows);
    const remainingCount = entries.length - shown.length;
    const lines = [
        `| ${primaryHeader} | ${secondaryHeader} | Actual Spend | Share | Tokens |`,
        '| --- | --- | ---: | ---: | ---: |',
        ...shown.map((entry) => {
            const unpricedMarker = entry.totals.hasUnpricedTokens ? '*' : '';
            return `| ${escapeMarkdownCell(entry.primary)} | ${escapeMarkdownCell(entry.secondary)} | ${formatUsd(entry.totals.realCostUsd)}${unpricedMarker} | ${formatShare(
                {
                    part: entry.totals.realCostUsd,
                    total: totalRealCostUsd,
                },
            )} | ${formatTokenCount(usageMeasureReaders[UsageMeasure.Tokens](entry.totals))} |`;
        }),
    ];
    if (remainingCount > 0) {
        lines.push('', `_…and ${remainingCount} more._`);
    }
    return lines.join('\n');
}

export function formatDailyUsageReport(data: DailyUsageReportData) {
    if (!data.byWork.length) {
        return [
            `# Daily AI Usage Report — ${data.day}`,
            '',
            `No AI usage was recorded on **${data.day}**.`,
            '',
        ].join('\n');
    }

    const totalTokens = usageMeasureReaders[UsageMeasure.Tokens](data.totals);
    const planCoveredCostUsd = usageMeasureReaders[UsageMeasure.PlanCoveredCost](data.totals);
    const breakdowns = [
        {
            title: 'Top Threads & Work',
            primaryHeader: 'Thread / Work',
            secondaryHeader: 'Repo · Provider · Source',
            entries: data.byWork.map((entry) => {
                return {
                    primary: entry.name,
                    secondary: [
                        entry.location,
                        entry.provider,
                        entry.origin,
                    ]
                        .filter(Boolean)
                        .join(' · '),
                    totals: entry.totals,
                };
            }),
        },
        ...[
            {
                title: 'By Repository',
                primaryHeader: 'Repository',
                secondaryHeader: 'Path',
                entries: data.byRepo,
            },
            {
                title: 'By Model',
                primaryHeader: 'Model',
                secondaryHeader: 'Provider',
                entries: data.byModel,
            },
            {
                title: 'By Auth Method',
                primaryHeader: 'Auth Method',
                secondaryHeader: 'Type',
                entries: data.byAuthMethod,
            },
        ].map((breakdown) => {
            return {
                ...breakdown,
                entries: breakdown.entries.map((entry) => {
                    return {
                        primary: entry.name,
                        secondary: entry.detail,
                        totals: entry.totals,
                    };
                }),
            };
        }),
    ];

    const summaryBullets = [
        `- **Total tokens:** ${formatTokenCount(totalTokens)} (${formatTokenCount(data.totals.inputTokens)} input · ${formatTokenCount(data.totals.outputTokens)} output · ${formatTokenCount(data.totals.cacheReadTokens)} cache read · ${formatTokenCount(data.totals.cacheWriteTokens)} cache write)`,
        `- **Actual dollar spend:** ${formatUsd(data.totals.realCostUsd)}${data.totals.hasUnpricedTokens ? '*' : ''}`,
        ...(planCoveredCostUsd > 0
            ? [
                  `- **Plan-covered list-price value:** ${formatUsd(planCoveredCostUsd)} (not billed out of pocket)`,
              ]
            : []),
        ...(data.totals.hasUnpricedTokens
            ? [
                  '- _\\* Some tokens used a model without a known price, so dollar totals exclude them._',
              ]
            : []),
    ];

    const planCoveredNote =
        planCoveredCostUsd > 0
            ? ` (${formatUsd(planCoveredCostUsd)} in list-price usage was covered by subscription plans)`
            : '';
    const dollarSectionLines =
        data.totals.realCostUsd <= 0
            ? [
                  '## Actual Dollar Spend',
                  '',
                  `Out-of-pocket spend on **${data.day}** was **$0.00**${data.totals.hasUnpricedTokens ? '\\*' : ''}${planCoveredNote}.`,
              ]
            : [
                  '## Actual Dollar Spend',
                  '',
                  'Out-of-pocket spend not covered by a subscription plan (API keys and plan overage), ranked highest first.',
                  ...breakdowns.flatMap(({title, entries, ...headers}) => {
                      return [
                          '',
                          `### ${title}`,
                          '',
                          renderDollarTable(rankBilledByRealCost(entries), {
                              ...headers,
                              totalRealCostUsd: data.totals.realCostUsd,
                          }),
                      ];
                  }),
              ];

    return [
        `# Daily AI Usage Report — ${data.day}`,
        '',
        '## Summary',
        '',
        ...summaryBullets,
        '',
        '## Token Spend',
        '',
        'All recorded tokens (input, output, cache read, and cache write), ranked highest first.',
        ...breakdowns.flatMap(({title, entries, ...headers}) => {
            return [
                '',
                `### ${title}`,
                '',
                renderTokenTable(sortByTokens(entries), {
                    ...headers,
                    totalTokens,
                }),
            ];
        }),
        '',
        ...dollarSectionLines,
        '',
    ].join('\n');
}

export function formatUsageHeadline(data: DailyUsageReportData) {
    if (!data.byWork.length) {
        return `No AI usage recorded on ${data.day}.`;
    }
    const totalTokens = formatTokenCount(usageMeasureReaders[UsageMeasure.Tokens](data.totals));
    const topTokenWork = sortByTokens(data.byWork)[0];
    const topDollarWork = rankBilledByRealCost(data.byWork)[0];
    const tokenPart = topTokenWork
        ? `${totalTokens} tokens (top: ${topTokenWork.name} — ${formatTokenCount(usageMeasureReaders[UsageMeasure.Tokens](topTokenWork.totals))})`
        : `${totalTokens} tokens`;
    const dollarTotal = `${formatUsd(data.totals.realCostUsd)} actual spend${data.totals.hasUnpricedTokens ? ' (some usage unpriced)' : ''}`;
    const dollarPart = topDollarWork
        ? `${dollarTotal} (top: ${topDollarWork.name} — ${formatUsd(topDollarWork.totals.realCostUsd)})`
        : dollarTotal;
    return `${tokenPart}; ${dollarPart}.`;
}
