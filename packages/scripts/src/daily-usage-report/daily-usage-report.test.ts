import {toLocalDay} from '@agent-storm/plugin-usage/src/usage-api.js';
import {assert} from '@augment-vir/assert';
import {selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {applySqliteMigrations} from 'agent-storm-util';
import {toTimestamp, userTimezone} from 'date-vir';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {
    formatDailyUsageReport,
    formatUsageHeadline,
    readDailyUsageReportData,
    shouldGenerateDailyReport,
} from './daily-usage-report.js';

/** An empty usage database with the Usage plugin's own schema. */
async function createTestUsageDatabase(databasePath: string) {
    await applySqliteMigrations({
        databasePath,
        migrationsDir: resolve(
            import.meta.dirname,
            '..',
            '..',
            '..',
            'plugin-usage',
            'prisma',
            'migrations',
        ),
    });
    return new DatabaseSync(databasePath);
}

describe(shouldGenerateDailyReport.name, () => {
    it('triggers once per calendar day on or after the first interaction of that day', () => {
        const morning = toTimestamp({
            year: 2026,
            month: 12,
            day: 31,
            hour: 9,
            minute: 0,
            second: 0,
            millisecond: 0,
            timezone: userTimezone,
        });
        const yesterdayEvening = toTimestamp({
            year: 2026,
            month: 12,
            day: 30,
            hour: 22,
            minute: 30,
            second: 0,
            millisecond: 0,
            timezone: userTimezone,
        });
        const todayMorning = toTimestamp({
            year: 2026,
            month: 12,
            day: 31,
            hour: 8,
            minute: 55,
            second: 0,
            millisecond: 0,
            timezone: userTimezone,
        });

        assert.isFalse(
            shouldGenerateDailyReport({
                now: morning,
                lastUserInputAt: undefined,
                lastTriggeredDay: undefined,
            }).shouldRun,
        );
        assert.isFalse(
            shouldGenerateDailyReport({
                now: morning,
                lastUserInputAt: yesterdayEvening,
                lastTriggeredDay: undefined,
            }).shouldRun,
        );

        const firstInteraction = shouldGenerateDailyReport({
            now: morning,
            lastUserInputAt: todayMorning,
            lastTriggeredDay: '2026-12-30',
        });
        assert.deepEquals(firstInteraction, {
            shouldRun: true,
            today: '2026-12-31',
            previousDay: '2026-12-30',
        });

        assert.isFalse(
            shouldGenerateDailyReport({
                now: morning,
                lastUserInputAt: todayMorning,
                lastTriggeredDay: toLocalDay(morning),
            }).shouldRun,
        );
    });
});

describe(readDailyUsageReportData.name, () => {
    it('splits token spend from actual dollar spend, excludes hidden auth methods, and ranks each section', async () => {
        const tempDir = await mkdtemp(join(tmpdir(), 'daily-usage-report-test-'));
        const databasePath = join(tempDir, 'usage.db');
        try {
            const db = await createTestUsageDatabase(databasePath);
            db.exec(`
                INSERT INTO KnownAuthMethod (id, key, name, provider, authMethod, customProviderName, isHidden) VALUES
                    ('am1', 'plan-claude', 'Claude Max', 'claude', 'plan', NULL, 0),
                    ('am2', 'api-codex', 'OpenAI API', 'codex', 'apiKey', NULL, 0),
                    ('am3', 'hidden-key', 'Hidden', 'claude', 'apiKey', NULL, 1);

                INSERT INTO UsageRecord (
                    id, dedupeKey, occurredAt, day, origin, provider, model,
                    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
                    costUsd, isPlanCovered, authMethod, authMethodKey, reasoningTokens,
                    repoPath, folder, threadId, prUrl, label
                ) VALUES
                    -- Huge token usage, but plan-covered ($0 actual spend)
                    ('r1', 'k1', 1000, '2026-12-30', 'user', 'claude', 'claude-opus-4-6',
                     100000, 50000, 2000000, 50000,
                     15.0, 1, 'plan', 'plan-claude', 0,
                     '/repos/agent-storm', '/repos/agent-storm', 'thread-1', NULL, 'Huge plan thread'),
                    -- Smaller token usage, but real API dollar spend
                    ('r2', 'k2', 2000, '2026-12-30', 'review', 'codex', 'gpt-5.4',
                     50000, 20000, 100000, 0,
                     8.5, 0, 'apiKey', 'api-codex', 0,
                     '/repos/other-app', '/repos/other-app', 'thread-2', 'https://github.com/org/other-app/pull/42', 'Expensive API review'),
                    -- Hidden auth method should be excluded
                    ('r3', 'k3', 3000, '2026-12-30', 'user', 'claude', 'claude-opus-4-6',
                     9999999, 0, 0, 0,
                     999.0, 0, 'apiKey', 'hidden-key', 0,
                     '/repos/hidden', '/repos/hidden', 'thread-3', NULL, 'Hidden thread'),
                    -- Different day should be excluded
                    ('r4', 'k4', 4000, '2026-12-29', 'user', 'codex', 'gpt-5.4',
                     500000, 0, 0, 0,
                     25.0, 0, 'apiKey', 'api-codex', 0,
                     '/repos/other-app', '/repos/other-app', 'thread-4', NULL, 'Earlier day');
            `);
            db.close();

            const data = readDailyUsageReportData({
                databasePath,
                day: '2026-12-30',
            });
            assert.deepEquals(
                selectFrom(data.totals, {
                    inputTokens: true,
                    outputTokens: true,
                    cacheReadTokens: true,
                    cacheWriteTokens: true,
                    costUsd: true,
                    realCostUsd: true,
                }),
                {
                    inputTokens: 150_000,
                    outputTokens: 70_000,
                    cacheReadTokens: 2_100_000,
                    cacheWriteTokens: 50_000,
                    costUsd: 23.5,
                    realCostUsd: 8.5,
                },
            );

            const markdown = formatDailyUsageReport(data);
            assert.isTrue(markdown.includes('## Token Spend'));
            assert.isTrue(markdown.includes('## Actual Dollar Spend'));
            assert.isTrue(markdown.includes('Huge plan thread'));
            assert.isTrue(markdown.includes('Expensive API review'));
            assert.isFalse(markdown.includes('Hidden thread'));
            assert.isFalse(markdown.includes('Earlier day'));

            const tokenSectionIndex = markdown.indexOf('## Token Spend');
            const dollarSectionIndex = markdown.indexOf('## Actual Dollar Spend');
            assert.isBelow(tokenSectionIndex, dollarSectionIndex);

            const dollarSection = markdown.slice(dollarSectionIndex);
            assert.isTrue(dollarSection.includes('Expensive API review'));
            assert.isFalse(dollarSection.includes('Huge plan thread'));

            const headline = formatUsageHeadline(data);
            assert.isTrue(headline.includes('Huge plan thread'));
            assert.isTrue(headline.includes('Expensive API review'));
            assert.isTrue(headline.includes('$8.50'));
        } finally {
            await rm(tempDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('marks dollar totals that leave out unpriced usage', async () => {
        const tempDir = await mkdtemp(join(tmpdir(), 'daily-usage-report-unpriced-'));
        try {
            const databasePath = join(tempDir, 'usage.db');
            const db = await createTestUsageDatabase(databasePath);
            db.exec(`
                INSERT INTO UsageRecord (
                    id, dedupeKey, occurredAt, day, origin, provider, model,
                    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
                    costUsd, isPlanCovered, authMethod, authMethodKey, reasoningTokens,
                    repoPath, folder, threadId, prUrl, label
                ) VALUES (
                    'r1', 'k1', 1000, '2026-12-30', 'user', 'codex', 'unknown-model',
                    1000, 500, 0, 0,
                    NULL, 0, 'apiKey', 'login:codex:apiKey', 0,
                    '/repos/app', '/repos/app', 't1', NULL, '[link](https://e.example)'
                );
            `);
            db.close();

            const data = readDailyUsageReportData({
                databasePath,
                day: '2026-12-30',
            });
            const report = formatDailyUsageReport(data);
            assert.isTrue(report.includes('**Actual dollar spend:** $0.00*'));
            assert.isTrue(report.includes('without a known price'));
            assert.isTrue(report.includes('**$0.00**\\*'));
            assert.isTrue(report.includes('\\[link\\]\\(https\\:\\/\\/e\\.example\\)'));
            assert.isTrue(formatUsageHeadline(data).includes('some usage unpriced'));
        } finally {
            await rm(tempDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('handles missing database and plan-only spend cleanly', async () => {
        const tempDir = await mkdtemp(join(tmpdir(), 'daily-usage-report-empty-'));
        try {
            const missingData = readDailyUsageReportData({
                databasePath: join(tempDir, 'does-not-exist.db'),
                day: '2026-12-30',
            });
            assert.isLengthExactly(missingData.byWork, 0);
            assert.isTrue(
                formatDailyUsageReport(missingData).includes(
                    'No AI usage was recorded on **2026-12-30**.',
                ),
            );

            const planOnlyDbPath = join(tempDir, 'plan-only.db');
            const db = await createTestUsageDatabase(planOnlyDbPath);
            db.exec(`
                INSERT INTO UsageRecord (
                    id, dedupeKey, occurredAt, day, origin, provider, model,
                    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
                    costUsd, isPlanCovered, authMethod, authMethodKey, reasoningTokens,
                    repoPath, folder, threadId, prUrl, label
                ) VALUES (
                    'r1', 'k1', 1000, '2026-12-30', 'user', 'claude', 'claude-sonnet-4-6',
                    1000, 500, 0, 0,
                    0.5, 1, 'plan', 'login:claude:plan', 0,
                    '/repos/app', '/repos/app', 't1', NULL, 'Plan work'
                );
            `);
            db.close();

            const planOnlyData = readDailyUsageReportData({
                databasePath: planOnlyDbPath,
                day: '2026-12-30',
            });
            const report = formatDailyUsageReport(planOnlyData);
            assert.isTrue(report.includes('## Token Spend'));
            assert.isTrue(report.includes('## Actual Dollar Spend'));
            assert.isTrue(report.includes('**$0.00**'));
        } finally {
            await rm(tempDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
