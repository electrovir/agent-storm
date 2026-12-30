import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {dedupeSpendLimitReports, spendBreachMessages} from './bot-reports.js';

describe(dedupeSpendLimitReports.name, () => {
    it('collapses repeated cost threshold reports across changing dollar amounts', () => {
        assert.deepEquals(
            dedupeSpendLimitReports([
                'Started checking PRs.',
                `${spendBreachMessages.overLimit({
                    costUsd: 500.24,
                    maxSpendPerDayUsd: 500,
                })} Agent Storm stopped the AI run.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 500.24,
                    maxSpendPerDayUsd: 500,
                })} Agent Storm stopped the AI run.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 500,
                    maxSpendPerDayUsd: 500,
                })} Agent Storm stopped the AI run.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 500.81,
                    maxSpendPerDayUsd: 500,
                })} The AI run didn't start.`,
                'Checked PR #2.',
                `${spendBreachMessages.overLimit({
                    costUsd: 501.53,
                    maxSpendPerDayUsd: 500,
                })} The AI run didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 504.75,
                    maxSpendPerDayUsd: 500,
                })} The AI run didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 504.75,
                    maxSpendPerDayUsd: 500,
                })} The thread didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 505.1,
                    maxSpendPerDayUsd: 500,
                })} The thread didn't start.`,
            ]),
            [
                'Started checking PRs.',
                `${spendBreachMessages.overLimit({
                    costUsd: 500,
                    maxSpendPerDayUsd: 500,
                })} Agent Storm stopped the AI run.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 504.75,
                    maxSpendPerDayUsd: 500,
                })} The AI run didn't start.`,
                'Checked PR #2.',
                `${spendBreachMessages.overLimit({
                    costUsd: 505.1,
                    maxSpendPerDayUsd: 500,
                })} The thread didn't start.`,
            ],
        );
    });

    it('collapses static spend-limit reports and leaves other reports untouched', () => {
        assert.deepEquals(
            dedupeSpendLimitReports([
                'Normal line.',
                'Normal line.',
                `${spendBreachMessages.usageOff} The AI run didn't start.`,
                `${spendBreachMessages.usageOff} The AI run didn't start.`,
                `${spendBreachMessages.unpriced} The AI run didn't start.`,
                `${spendBreachMessages.unpriced} The AI run didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 10,
                    maxSpendPerDayUsd: 10,
                })} The AI run didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 20,
                    maxSpendPerDayUsd: 20,
                })} The AI run didn't start.`,
            ]),
            [
                'Normal line.',
                'Normal line.',
                `${spendBreachMessages.usageOff} The AI run didn't start.`,
                `${spendBreachMessages.unpriced} The AI run didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 10,
                    maxSpendPerDayUsd: 10,
                })} The AI run didn't start.`,
                `${spendBreachMessages.overLimit({
                    costUsd: 20,
                    maxSpendPerDayUsd: 20,
                })} The AI run didn't start.`,
            ],
        );
    });
});
