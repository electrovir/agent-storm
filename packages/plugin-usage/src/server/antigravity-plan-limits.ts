// cspell:word agy
import {runCommand} from 'agent-storm-util';
import {
    checkValidShape,
    defineShape,
    exactShape,
    nullableShape,
    optionalShape,
} from 'object-shape-tester';
import {type PlanLimitWindow} from '../usage-api.js';

const antigravityBucketShape = defineShape({
    id: '',
    name: optionalShape('', {
        alsoUndefined: true,
    }),
    window: optionalShape('', {
        alsoUndefined: true,
    }),
    /** `agy` leaves it out of a bucket whose quota info is unavailable. */
    remaining_fraction: optionalShape(0, {
        alsoUndefined: true,
    }),
    reset_time: optionalShape(nullableShape(''), {
        alsoUndefined: true,
    }),
});

const antigravityGroupShape = defineShape({
    name: '',
    buckets: [
        antigravityBucketShape,
    ],
});

const antigravityUsagePayloadShape = defineShape({
    status: optionalShape('', {
        alsoUndefined: true,
    }),
    response: optionalShape('', {
        alsoUndefined: true,
    }),
    command: optionalShape(
        defineShape({
            name: exactShape('usage'),
            data: defineShape({
                groups: [
                    antigravityGroupShape,
                ],
            }),
        }),
        {
            alsoUndefined: true,
        },
    ),
});

const antigravityWindows: Readonly<Record<string, Readonly<{label: string; order: number}>>> = {
    '5h': {
        label: '5-hour',
        order: 0,
    },
    weekly: {
        label: 'Weekly',
        order: 1,
    },
};

function labelAntigravityBucket({
    bucket,
    groupName,
    includeGroupName,
}: Readonly<{
    bucket: Readonly<typeof antigravityBucketShape.runtimeType>;
    groupName: string;
    includeGroupName: boolean;
}>) {
    const baseLabel =
        (bucket.window && antigravityWindows[bucket.window]?.label) || bucket.name || bucket.id;
    return includeGroupName ? `${groupName} ${baseLabel}` : baseLabel;
}

function parseResetTime(resetTime: string | null | undefined) {
    if (!resetTime) {
        return undefined;
    }
    const parsed = Date.parse(resetTime);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function toUsedPercent(remainingFraction: number) {
    if (!Number.isFinite(remainingFraction)) {
        return 0;
    }
    return Math.min(100, Math.max(0, (1 - remainingFraction) * 100));
}

/**
 * The plan limit windows in the JSON output of `agy usage --json`. Orders the 5-hour window before
 * the weekly window to match the other providers' cards.
 */
export function parseAntigravityPlanLimits(payload: unknown) {
    if (!checkValidShape(payload, antigravityUsagePayloadShape)) {
        throw new Error('Antigravity answered with plan limits in an unknown format.');
    } else if (payload.status && payload.status !== 'SUCCESS') {
        throw new Error(
            payload.response?.trim() || `Antigravity returned status ${payload.status}.`,
        );
    } else if (!payload.command) {
        throw new Error('Antigravity answered with plan limits in an unknown format.');
    }
    const nonEmptyGroups = payload.command.data.groups
        .map((group) => {
            return {
                name: group.name,
                buckets: group.buckets.flatMap(({remaining_fraction, ...bucket}) => {
                    return remaining_fraction == undefined
                        ? []
                        : [
                              {
                                  ...bucket,
                                  remaining_fraction,
                              },
                          ];
                }),
            };
        })
        .filter((group) => group.buckets.length > 0);
    const includeGroupName = nonEmptyGroups.length > 1;
    const windows: PlanLimitWindow[] = nonEmptyGroups.flatMap((group) => {
        return group.buckets
            .toSorted((first, second) => {
                const firstOrder =
                    (first.window ? antigravityWindows[first.window]?.order : undefined) ??
                    Number.MAX_SAFE_INTEGER;
                const secondOrder =
                    (second.window ? antigravityWindows[second.window]?.order : undefined) ??
                    Number.MAX_SAFE_INTEGER;
                return firstOrder - secondOrder;
            })
            .map((bucket): PlanLimitWindow => {
                return {
                    windowId: bucket.id,
                    label: labelAntigravityBucket({
                        bucket,
                        groupName: group.name,
                        includeGroupName,
                    }),
                    usedPercent: toUsedPercent(bucket.remaining_fraction),
                    resetsAt: parseResetTime(bucket.reset_time),
                };
            });
    });
    return {
        planName: undefined,
        windows,
    };
}

function parseUsageStdout(stdout: string): unknown {
    const trimmed = stdout.trim();
    if (!trimmed) {
        throw new Error('Antigravity returned empty usage output.');
    }
    try {
        return JSON.parse(trimmed);
    } catch {
        return JSON.parse(trimmed.split('\n').at(-1) || '');
    }
}

/** Runs `agy usage --json` to read the account's quota windows. */
export async function readAntigravityPlanLimits({
    cwd,
    env,
}: Readonly<{
    cwd: string;
    env?: Readonly<Record<string, string | undefined>> | undefined;
}>) {
    const {stdout} = await runCommand(
        'agy',
        [
            'usage',
            '--json',
        ],
        {
            cwd,
            env,
            stdin: '',
            timeout: {
                seconds: 60,
            },
        },
    );
    return parseAntigravityPlanLimits(parseUsageStdout(stdout));
}
