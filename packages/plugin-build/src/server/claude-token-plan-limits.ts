import {claudeWindowLabels} from '@agent-storm/plugin-usage/src/server/claude-plan-limits.js';
import {type PlanLimitWindow} from '@agent-storm/plugin-usage/src/usage-api.js';
import {convertDuration} from 'date-vir';

/**
 * The windows Claude's `anthropic-ratelimit-unified-*` response headers report, by the part of the
 * header names that tells them apart. The ids match the ones the Usage plugin reads for a Claude
 * login.
 */
const headerWindows = [
    {
        headerId: '5h',
        windowId: 'five_hour',
    },
    {
        headerId: '7d',
        windowId: 'seven_day',
    },
] as const;

/** The plan's windows in the rate-limit headers of a Claude API response. */
export function parseClaudeUsageHeaders(
    headers: Readonly<Pick<Headers, 'get'>>,
): PlanLimitWindow[] {
    return headerWindows.flatMap(({headerId, windowId}) => {
        /** A fraction, 0 to 1. */
        const utilization = Number(
            headers.get(`anthropic-ratelimit-unified-${headerId}-utilization`) ?? Number.NaN,
        );
        /** Epoch seconds. */
        const resetsAt = Number(
            headers.get(`anthropic-ratelimit-unified-${headerId}-reset`) ?? Number.NaN,
        );
        return Number.isFinite(utilization)
            ? [
                  {
                      windowId,
                      label: claudeWindowLabels[windowId],
                      usedPercent: utilization * 100,
                      resetsAt: Number.isFinite(resetsAt) ? resetsAt * 1000 : undefined,
                  },
              ]
            : [];
    });
}

/**
 * Reads a `claude setup-token` token's plan usage from the headers of a one-token reply. Claude
 * Code's usage request answers that limits are unavailable for these tokens, and the free token
 * count endpoint leaves the headers out, so this spends one output token of the plan.
 */
export async function readClaudeTokenPlanLimits(token: string) {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
            authorization: `Bearer ${token}`,
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'oauth-2025-04-20',
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            model: 'claude-haiku-4-5',
            max_tokens: 1,
            messages: [
                {
                    role: 'user',
                    content: 'ok',
                },
            ],
        }),
        signal: AbortSignal.timeout(
            convertDuration(
                {
                    seconds: 30,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
        ),
    });
    await response.body?.cancel();
    const windows = parseClaudeUsageHeaders(response.headers);
    if (!windows.length) {
        throw new Error(
            response.ok
                ? 'Claude answered without plan usage for this token.'
                : `Claude turned down this token's usage check (HTTP ${response.status}).`,
        );
    }
    return windows;
}
