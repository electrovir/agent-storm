import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseClaudeUsageHeaders} from './claude-token-plan-limits.js';

describe(parseClaudeUsageHeaders.name, () => {
    it('reads both windows', () => {
        assert.deepEquals(
            parseClaudeUsageHeaders(
                new Headers({
                    'anthropic-ratelimit-unified-5h-utilization': '0.5',
                    'anthropic-ratelimit-unified-5h-reset': '1795906200',
                    'anthropic-ratelimit-unified-7d-utilization': '0.25',
                    'anthropic-ratelimit-unified-7d-reset': '1796083200',
                }),
            ),
            [
                {
                    windowId: 'five_hour',
                    label: '5-hour',
                    usedPercent: 50,
                    resetsAt: 1_795_906_200_000,
                },
                {
                    windowId: 'seven_day',
                    label: 'Weekly',
                    usedPercent: 25,
                    resetsAt: 1_796_083_200_000,
                },
            ],
        );
    });
    it('skips a window without utilization', () => {
        assert.deepEquals(
            parseClaudeUsageHeaders(
                new Headers({
                    'anthropic-ratelimit-unified-5h-reset': '1795906200',
                    'anthropic-ratelimit-unified-7d-utilization': '0.1',
                }),
            ),
            [
                {
                    windowId: 'seven_day',
                    label: 'Weekly',
                    usedPercent: 10,
                    resetsAt: undefined,
                },
            ],
        );
    });
});
