// cspell:word ultrafast

import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createFullDateInUserTimezone} from 'date-vir';
import {viraColorPalette} from 'vira';
import {
    AuthMethodColor,
    UsageAuthMethod,
    UsageProvider,
    usageProviderLabels,
    UsageSpeed,
} from '../usage-api.js';
import {
    authMethodColors,
    countRangeDays,
    findAuthMethodChartColor,
    formatDays,
    listRecentDays,
    listUsageSources,
    shortenPrUrl,
    toAuthMethodDailyValues,
    toSpeedDailyValues,
    UsageMeasure,
    UsageRange,
} from './usage-chart.js';

const totals = {
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheWriteTokens: 40,
    costUsd: 1.5,
    realCostUsd: 1.5,
    hasUnpricedTokens: false,
};

const dailyEntry = {
    day: '2026-11-19',
    provider: UsageProvider.Codex,
    speed: UsageSpeed.Ultrafast,
    authMethodKey: 'api-key',
    totals,
};

const daily = [
    dailyEntry,
    {
        ...dailyEntry,
        authMethodKey: 'plan',
    },
];

const days = [
    '2026-11-18',
    '2026-11-19',
];

describe(listRecentDays.name, () => {
    it('ends with today and crosses month ends', () => {
        assert.deepEquals(
            listRecentDays(
                3,
                createFullDateInUserTimezone({
                    year: 2026,
                    month: 3,
                    day: 1,
                    hour: 12,
                    minute: 0,
                    second: 0,
                    millisecond: 0,
                    timezone: 'UTC',
                }),
            ),
            [
                '2026-02-27',
                '2026-02-28',
                '2026-03-01',
            ],
        );
    });
});

describe(countRangeDays.name, () => {
    it('counts each range by the calendar, today included', () => {
        const today = createFullDateInUserTimezone({
            year: 2026,
            month: 3,
            day: 31,
            hour: 12,
            minute: 0,
            second: 0,
            millisecond: 0,
            timezone: 'America/Denver',
        });
        assert.deepEquals(
            [
                UsageRange.Week,
                UsageRange.Month,
                UsageRange.SixMonths,
                UsageRange.YearToDate,
                UsageRange.Year,
                UsageRange.ThreeYears,
            ].map((range) => countRangeDays(range, today)),
            [
                7,
                31,
                182,
                90,
                365,
                1096,
            ],
        );
    });
});

describe(formatDays.name, () => {
    it('reuses labels for equal ranges and formats reordered dates', () => {
        const firstRange = days.slice();
        const labels = formatDays(firstRange);
        assert.strictEquals(formatDays(days.slice()), labels);

        firstRange.reverse();
        assert.strictEquals(formatDays(days.slice()), labels);
        assert.deepEquals(formatDays(days.toReversed()), labels.toReversed());
    });
});

describe(toSpeedDailyValues.name, () => {
    const customAuthMethod = {
        key: 'together-key',
        label: 'Together key',
        provider: UsageProvider.Custom,
        authMethod: UsageAuthMethod.ApiKey,
        customProviderName: 'Together AI',
        isHidden: false,
    };
    const authMethods = [
        customAuthMethod,
        {
            ...customAuthMethod,
            key: 'fireworks-key',
            customProviderName: 'Fireworks',
        },
    ];

    it('lists every speed of each provider and custom provider, summing auth methods, with zero on days without usage', () => {
        const values = toSpeedDailyValues({
            daily: [
                ...daily,
                {
                    ...dailyEntry,
                    provider: UsageProvider.Custom,
                    speed: UsageSpeed.Standard,
                    authMethodKey: customAuthMethod.key,
                },
            ],
            days,
            measure: UsageMeasure.Tokens,
            sources: listUsageSources(authMethods),
            authMethods,
        });

        assert.deepEquals(
            values.map(({label, speed, values}) => {
                return {
                    label,
                    speed,
                    values,
                };
            }),
            [
                {
                    label: 'Claude',
                    speed: UsageSpeed.Standard,
                    values: [
                        0,
                        0,
                    ],
                },
                {
                    label: 'Claude',
                    speed: UsageSpeed.Fast,
                    values: [
                        0,
                        0,
                    ],
                },
                {
                    label: 'Codex',
                    speed: UsageSpeed.Standard,
                    values: [
                        0,
                        0,
                    ],
                },
                {
                    label: 'Codex',
                    speed: UsageSpeed.Fast,
                    values: [
                        0,
                        0,
                    ],
                },
                {
                    label: 'Codex',
                    speed: UsageSpeed.Ultrafast,
                    values: [
                        0,
                        200,
                    ],
                },
                {
                    label: 'Antigravity',
                    speed: UsageSpeed.Standard,
                    values: [
                        0,
                        0,
                    ],
                },
                {
                    label: 'Together AI',
                    speed: UsageSpeed.Standard,
                    values: [
                        0,
                        100,
                    ],
                },
                {
                    label: 'Fireworks',
                    speed: UsageSpeed.Standard,
                    values: [
                        0,
                        0,
                    ],
                },
            ],
        );
        assert.notDeepEquals(values.at(-1)?.color, values.at(-2)?.color);
    });
    it('shows a custom provider in the color picked for it', () => {
        const purple = viraColorPalette['vira-purple-500'].default;
        assert.deepEquals(
            listUsageSources([
                {
                    ...customAuthMethod,
                    key: 'fireworks-key',
                    customProviderName: 'Fireworks',
                },
                {
                    ...customAuthMethod,
                    customProviderColor: AuthMethodColor.Purple,
                },
            ])
                .at(-1)
                ?.speeds.map(({color}) => color),
            [
                {
                    light: purple,
                    dark: purple,
                },
            ],
        );
    });
    it('lists no custom provider without an auth method', () => {
        assert.isFalse(
            listUsageSources([]).some(
                (source) => source.label === usageProviderLabels[UsageProvider.Custom],
            ),
        );
    });
});

describe(toAuthMethodDailyValues.name, () => {
    it('sums each listed auth method across providers and speeds', () => {
        assert.deepEquals(
            toAuthMethodDailyValues({
                daily: [
                    ...daily,
                    {
                        ...dailyEntry,
                        provider: UsageProvider.Claude,
                        speed: UsageSpeed.Standard,
                    },
                ],
                days,
                measure: UsageMeasure.Cost,
                authMethodKeys: [
                    'api-key',
                    'unused',
                ],
            }),
            [
                {
                    authMethodKey: 'api-key',
                    values: [
                        0,
                        3,
                    ],
                },
                {
                    authMethodKey: 'unused',
                    values: [
                        0,
                        0,
                    ],
                },
            ],
        );
    });
});

describe(findAuthMethodChartColor.name, () => {
    const authMethods = [
        {
            key: 'red-plan',
            color: AuthMethodColor.Red,
        },
        {
            key: 'no-color',
            color: undefined,
        },
        {
            key: 'red-api-key',
            color: AuthMethodColor.Red,
        },
    ];

    function findColors(isDark: boolean) {
        return authMethods.map((authMethod) => {
            return findAuthMethodChartColor({
                authMethod,
                authMethods,
                isDark,
            });
        });
    }

    it('gives auth methods sharing a color different shades of it', () => {
        assert.deepEquals(findColors(false), [
            '#EC221F',
            assertWrap.isDefined(authMethodColors[1]).light,
            '#900B09',
        ]);
    });
    it('steps lighter first in dark mode', () => {
        assert.deepEquals(findColors(true), [
            '#EC221F',
            assertWrap.isDefined(authMethodColors[1]).dark,
            '#FCB3AD',
        ]);
    });

    it('counts repeated hidden methods when assigning shades and uses the current list order', () => {
        const hidden = {
            key: 'hidden',
            color: AuthMethodColor.Red,
            isHidden: true,
        };
        const apiKey = {
            key: 'api-key',
            color: AuthMethodColor.Red,
        };
        const methods = [
            hidden,
            hidden,
            apiKey,
        ];
        assert.deepEquals(
            [
                findAuthMethodChartColor({
                    authMethod: apiKey,
                    authMethods: methods,
                    isDark: false,
                }),
                findAuthMethodChartColor({
                    authMethod: apiKey,
                    authMethods: methods.slice(1),
                    isDark: false,
                }),
            ],
            [
                '#FCB3AD',
                '#900B09',
            ],
        );
    });
});

describe(shortenPrUrl.name, () => {
    it('shortens GitHub PR links only', () => {
        assert.deepEquals(
            [
                shortenPrUrl('https://github.com/owner/repo/pull/12'),
                shortenPrUrl('https://example.com/x'),
            ],
            [
                'owner/repo#12',
                'https://example.com/x',
            ],
        );
    });
});
