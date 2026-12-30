import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseAntigravityPlanLimits} from './antigravity-plan-limits.js';

describe(parseAntigravityPlanLimits.name, () => {
    it('parses 5-hour and weekly buckets and orders 5-hour first', () => {
        assert.deepEquals(
            parseAntigravityPlanLimits({
                status: 'SUCCESS',
                command: {
                    name: 'usage',
                    data: {
                        groups: [
                            {
                                name: 'Gemini Models',
                                buckets: [
                                    {
                                        id: 'gemini-weekly',
                                        name: 'Weekly Limit Remaining',
                                        window: 'weekly',
                                        remaining_fraction: 0.75,
                                        reset_time: '2027-01-06T16:19:05Z',
                                    },
                                    {
                                        id: 'gemini-5h',
                                        name: 'Five Hour Limit Remaining',
                                        window: '5h',
                                        remaining_fraction: 0.4,
                                        reset_time: '2026-12-30T21:19:05Z',
                                    },
                                ],
                            },
                            {
                                name: 'Third-Party Models',
                                buckets: [],
                            },
                        ],
                    },
                },
            }),
            {
                planName: undefined,
                windows: [
                    {
                        windowId: 'gemini-5h',
                        label: '5-hour',
                        usedPercent: 60,
                        resetsAt: Date.parse('2026-12-30T21:19:05Z'),
                    },
                    {
                        windowId: 'gemini-weekly',
                        label: 'Weekly',
                        usedPercent: 25,
                        resetsAt: Date.parse('2027-01-06T16:19:05Z'),
                    },
                ],
            },
        );
    });

    it('prefixes group names when multiple groups have buckets and clamps fractions', () => {
        assert.deepEquals(
            parseAntigravityPlanLimits({
                status: 'SUCCESS',
                command: {
                    name: 'usage',
                    data: {
                        groups: [
                            {
                                name: 'Gemini Models',
                                buckets: [
                                    {
                                        id: 'gemini-5h',
                                        window: '5h',
                                        remaining_fraction: -0.2,
                                        reset_time: null,
                                    },
                                ],
                            },
                            {
                                name: 'Other Models',
                                buckets: [
                                    {
                                        id: 'other-weekly',
                                        window: 'weekly',
                                        remaining_fraction: 1.5,
                                        reset_time: 'not-a-date',
                                    },
                                ],
                            },
                        ],
                    },
                },
            }),
            {
                planName: undefined,
                windows: [
                    {
                        windowId: 'gemini-5h',
                        label: 'Gemini Models 5-hour',
                        usedPercent: 100,
                        resetsAt: undefined,
                    },
                    {
                        windowId: 'other-weekly',
                        label: 'Other Models Weekly',
                        usedPercent: 0,
                        resetsAt: undefined,
                    },
                ],
            },
        );
    });

    it('leaves out a bucket with no quota info', () => {
        assert.deepEquals(
            parseAntigravityPlanLimits({
                command: {
                    name: 'usage',
                    data: {
                        groups: [
                            {
                                name: 'Gemini Models',
                                buckets: [
                                    {
                                        id: 'gemini-5h',
                                        window: '5h',
                                        remaining_fraction: 1,
                                    },
                                ],
                            },
                            {
                                name: 'Other Models',
                                buckets: [
                                    {
                                        id: 'other-weekly',
                                        window: 'weekly',
                                        disabled: true,
                                    },
                                ],
                            },
                        ],
                    },
                },
            }).windows,
            [
                {
                    windowId: 'gemini-5h',
                    label: '5-hour',
                    usedPercent: 0,
                    resetsAt: undefined,
                },
            ],
        );
    });

    it('rejects error statuses and unknown formats', () => {
        assert.throws(() => {
            return parseAntigravityPlanLimits({
                status: 'ERROR',
                response: 'Not signed in.',
            });
        });
        assert.throws(() => parseAntigravityPlanLimits({}));
    });
});
