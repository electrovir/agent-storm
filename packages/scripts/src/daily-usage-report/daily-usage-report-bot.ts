import {BotAiEffort, BotAiProvider, defineBot} from '@agent-storm/bot';
import {userDataDir, writeFileAtomically} from 'agent-storm-util';
import {join} from 'node:path';
import {
    formatDailyUsageReport,
    formatUsageHeadline,
    readDailyReportState,
    readDailyUsageReportData,
    saveDailyReportState,
    shouldGenerateDailyReport,
} from './daily-usage-report.js';

const stateDir = join(userDataDir, 'daily-usage-report');
const statePath = join(stateDir, 'state.json');
const reportsDir = join(stateDir, 'reports');
const usageDatabasePath = join(userDataDir, 'plugin-data', 'usage', 'usage.db');

export default defineBot({
    description:
        'Writes a daily report on your first app interaction each calendar day showing what used the most AI tokens and actual dollars the previous day, and opens it in a Viewer tab.',
    interval: {
        minutes: 1,
    },
    models: {
        main: {
            ai: {
                provider: BotAiProvider.Claude,
                model: 'claude-haiku-4-5',
                effort: BotAiEffort.Low,
            },
        },
    },
    async execute({agentStorm, run}) {
        const lastUserInputAt = await agentStorm.readLastUserInputAt();
        const storedState = await readDailyReportState(statePath);
        const {shouldRun, today, previousDay} = shouldGenerateDailyReport({
            now: Date.now(),
            lastUserInputAt,
            lastTriggeredDay: storedState?.lastTriggeredDay,
        });
        if (!shouldRun) {
            return undefined;
        }

        const reportData = readDailyUsageReportData({
            databasePath: usageDatabasePath,
            day: previousDay,
        });
        const reportMarkdown = formatDailyUsageReport(reportData);
        const reportPath = join(reportsDir, `${previousDay}.md`);
        await writeFileAtomically({
            path: reportPath,
            contents: reportMarkdown,
        });

        await agentStorm.showFile({
            path: reportPath,
            closePaths: storedState?.openReportPath
                ? [
                      storedState.openReportPath,
                  ]
                : [],
        });

        await saveDailyReportState(statePath, {
            lastTriggeredDay: today,
            openReportPath: reportPath,
        });

        const headline = formatUsageHeadline(reportData);
        await run.report(`Daily usage report for ${previousDay}: ${headline}`);
        await run.report(`Saved to ${reportPath}`);
        await agentStorm.notify({
            title: `Daily AI usage report (${previousDay})`,
            body: headline,
        });

        return undefined;
    },
});
