import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {PlanResetCreditStatus} from '../usage-api.js';
import {parseCodexRateLimits} from './codex-plan-limits.js';

describe(parseCodexRateLimits.name, () => {
    it('prefers the codex limit and labels windows by length', () => {
        assert.deepEquals(
            parseCodexRateLimits({
                rateLimits: {
                    planType: 'other',
                    primary: null,
                    secondary: null,
                },
                rateLimitResetCredits: {
                    availableCount: 2,
                    credits: null,
                },
                rateLimitsByLimitId: {
                    codex: {
                        limitId: 'codex',
                        planType: 'plus',
                        primary: {
                            usedPercent: 12,
                            resetsAt: 1_795_000_000,
                            windowDurationMins: 300,
                        },
                        secondary: {
                            usedPercent: 40,
                            resetsAt: null,
                            windowDurationMins: 10_080,
                        },
                    },
                },
            }),
            {
                planName: 'plus',
                resetCreditCount: 2,
                resetCredits: undefined,
                windows: [
                    {
                        windowId: 'primary',
                        label: '5-hour',
                        usedPercent: 12,
                        resetsAt: 1_795_000_000_000,
                    },
                    {
                        windowId: 'secondary',
                        label: 'Weekly',
                        usedPercent: 40,
                        resetsAt: undefined,
                    },
                ],
            },
        );
    });

    it('lists the free resets in epoch milliseconds', () => {
        assert.deepEquals(
            parseCodexRateLimits({
                rateLimits: {
                    planType: 'team',
                    primary: null,
                    secondary: null,
                },
                rateLimitResetCredits: {
                    availableCount: 2,
                    credits: [
                        {
                            id: 'credit-1',
                            resetType: 'codexRateLimits',
                            status: 'available',
                            grantedAt: 1_795_000_000,
                            expiresAt: 1_797_000_000,
                            title: 'Full reset',
                            description: 'One free reset.',
                        },
                        {
                            id: 'credit-2',
                            resetType: 'codexRateLimits',
                            status: 'somethingNew',
                            grantedAt: 1_796_000_000,
                            expiresAt: null,
                            title: null,
                            description: null,
                        },
                    ],
                },
            }).resetCredits,
            [
                {
                    id: 'credit-1',
                    title: 'Full reset',
                    description: 'One free reset.',
                    status: PlanResetCreditStatus.Available,
                    grantedAt: 1_795_000_000_000,
                    expiresAt: 1_797_000_000_000,
                },
                {
                    id: 'credit-2',
                    title: null,
                    description: null,
                    status: PlanResetCreditStatus.Unknown,
                    grantedAt: 1_796_000_000_000,
                    expiresAt: undefined,
                },
            ],
        );
    });

    it('rejects an unknown format', () => {
        assert.throws(() => parseCodexRateLimits({}));
    });
});
