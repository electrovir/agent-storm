import {check, checkWrap} from '@augment-vir/assert';
import {extractErrorMessage, pickObjectKeys} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {
    checkValidShape,
    defineShape,
    nullableShape,
    optionalShape,
    unknownShape,
} from 'object-shape-tester';
import {type PlanLimitWindow, type PlanResetCredit, PlanResetCreditStatus} from '../usage-api.js';

const codexWindowShape = defineShape({
    usedPercent: 0,
    /** Epoch seconds. */
    resetsAt: nullableShape(0),
    windowDurationMins: nullableShape(0),
});

const codexSnapshotShape = defineShape({
    planType: nullableShape(''),
    primary: nullableShape(codexWindowShape),
    secondary: nullableShape(codexWindowShape),
});

const codexResetCreditShape = defineShape({
    id: '',
    status: '',
    /** Epoch seconds. */
    grantedAt: 0,
    /** Epoch seconds. */
    expiresAt: nullableShape(0),
    title: nullableShape(''),
    description: nullableShape(''),
});

const codexResetCreditsShape = defineShape({
    availableCount: 0,
    credits: nullableShape([
        codexResetCreditShape,
    ]),
});

const codexRateLimitsPayloadShape = defineShape({
    rateLimitsByLimitId: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    rateLimits: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    rateLimitResetCredits: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

const codexRateLimitsByLimitIdShape = defineShape({
    codex: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

const codexResponseShape = defineShape({
    id: 0,
    result: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    error: nullableShape(
        defineShape({
            message: '',
        }),
    ),
});

function toEpochMilliseconds(epochSeconds: number) {
    return convertDuration(
        {
            seconds: epochSeconds,
        },
        {
            milliseconds: true,
        },
    ).milliseconds;
}

function labelWindow(windowDurationMins: number | null | undefined) {
    if (windowDurationMins == undefined) {
        return 'Window';
    }
    const days = windowDurationMins / (24 * 60);
    if (days === 7) {
        return 'Weekly';
    }
    const hours = windowDurationMins / 60;
    return Number.isInteger(hours) ? `${hours}-hour` : `${windowDurationMins}-minute`;
}

/**
 * The plan, windows, and free resets in the result of `account/rateLimits/read`, or in the params
 * of an `account/rateLimits/updated` notification. Prefers the `codex` limit when the plan has
 * several.
 */
export function parseCodexRateLimits(payload: unknown) {
    const isPayload = checkValidShape(payload, codexRateLimitsPayloadShape);
    const snapshot: unknown =
        isPayload &&
        checkValidShape(payload.rateLimitsByLimitId, codexRateLimitsByLimitIdShape) &&
        payload.rateLimitsByLimitId.codex
            ? payload.rateLimitsByLimitId.codex
            : isPayload
              ? payload.rateLimits
              : undefined;
    if (!checkValidShape(snapshot, codexSnapshotShape)) {
        throw new Error('Codex answered with rate limits in an unknown format.');
    }
    const resetCredits =
        isPayload && checkValidShape(payload.rateLimitResetCredits, codexResetCreditsShape)
            ? payload.rateLimitResetCredits
            : undefined;
    return {
        planName: snapshot.planType || undefined,
        resetCreditCount: resetCredits?.availableCount,
        resetCredits: resetCredits?.credits?.map((credit): PlanResetCredit => {
            return {
                ...pickObjectKeys(credit, [
                    'id',
                    'title',
                    'description',
                ]),
                status:
                    checkWrap.isEnumValue(credit.status, PlanResetCreditStatus) ||
                    PlanResetCreditStatus.Unknown,
                grantedAt: toEpochMilliseconds(credit.grantedAt),
                expiresAt:
                    credit.expiresAt == undefined
                        ? undefined
                        : toEpochMilliseconds(credit.expiresAt),
            };
        }),
        windows: [
            snapshot.primary
                ? {
                      ...snapshot.primary,
                      windowId: 'primary',
                  }
                : undefined,
            snapshot.secondary
                ? {
                      ...snapshot.secondary,
                      windowId: 'secondary',
                  }
                : undefined,
        ]
            .filter(check.isTruthy)
            .map((window): PlanLimitWindow => {
                return {
                    windowId: window.windowId,
                    label: labelWindow(window.windowDurationMins),
                    usedPercent: window.usedPercent,
                    resetsAt:
                        window.resetsAt == undefined
                            ? undefined
                            : toEpochMilliseconds(window.resetsAt),
                };
            }),
    };
}

/** Starts `codex app-server` just long enough to ask it for the plan's rate limits. */
export async function readCodexPlanLimits(cwd: string) {
    const child = spawn(
        /** Codex installs in too many places to pin a path, so it's found the way a shell finds it. */
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        'codex',
        [
            'app-server',
        ],
        {
            cwd,
            stdio: [
                'pipe',
                'pipe',
                'ignore',
            ],
        },
    );
    const responses = new Map<number, (response: typeof codexResponseShape.runtimeType) => void>();
    const failure = Promise.withResolvers<never>();
    /** Only matters while a request races it. */
    failure.promise.catch(() => undefined);
    child.on('error', (error) => {
        failure.reject(new Error(`Codex failed to start: ${extractErrorMessage(error)}`));
    });
    child.stdin.on('error', (error) => {
        failure.reject(
            new Error(`Could not write to Codex. ${error.message}`, {
                cause: error,
            }),
        );
    });
    child.on('exit', (exitCode) => {
        failure.reject(new Error(`Codex exited (code ${exitCode}).`));
    });
    createInterface({
        input: child.stdout,
    }).on('line', (line) => {
        try {
            const message: unknown = JSON.parse(line);
            if (
                checkValidShape(message, codexResponseShape) &&
                (message.error != undefined || 'result' in message)
            ) {
                responses.get(message.id)?.(message);
            }
        } catch {
            /** Codex logs lines that aren't JSON-RPC messages, which are ignored. */
        }
    });

    async function request(id: number, method: string, params: unknown) {
        const response = new Promise<typeof codexResponseShape.runtimeType>((resolve) => {
            responses.set(id, resolve);
        });
        child.stdin.write(
            `${JSON.stringify({
                id,
                method,
                params,
            })}\n`,
        );
        const {result, error} = await Promise.race([
            response,
            failure.promise,
        ]);
        if (error) {
            throw new Error(`Codex: ${error.message}`);
        }
        return result;
    }

    const deadlineTimer = setTimeout(
        () => {
            failure.reject(new Error('Reading Codex plan limits timed out.'));
        },
        convertDuration(
            {
                seconds: 60,
            },
            {
                milliseconds: true,
            },
        ).milliseconds,
    );
    try {
        await request(1, 'initialize', {
            clientInfo: {
                name: 'agent-storm',
                title: 'Agent Storm',
                version: '0.0.0',
            },
            capabilities: null,
        });
        child.stdin.write(
            `${JSON.stringify({
                method: 'initialized',
            })}\n`,
        );
        return parseCodexRateLimits(await request(2, 'account/rateLimits/read', null));
    } finally {
        clearTimeout(deadlineTimer);
        child.kill();
    }
}
