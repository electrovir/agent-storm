// cspell:words fsmonitor textconv

import {check} from '@augment-vir/assert';
import {
    convertByteSize,
    extractErrorMessage,
    getObjectTypedEntries,
    HttpStatus,
    removeDuplicates,
    typedObjectFromEntries,
    type AnyByteSize,
    type MaybePromise,
} from '@augment-vir/common';
import {type AnyDuration} from 'date-vir';
import {checkValidShape, defineShape, optionalShape, unknownShape} from 'object-shape-tester';
import {isFolderTrusted} from './folder-trust.js';
import {normalizePath} from './paths.js';
import {runCommand} from './run-command.js';

const commandErrorShape = defineShape({
    code: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    stderr: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    stdout: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
});

/**
 * Environment for git calls that only read. `git status` otherwise takes `index.lock` to save the
 * stat info it refreshed, and while it holds it every write to the index in that checkout fails,
 * including the user staging a file and an agent committing. Required locks are unaffected.
 *
 * @category Util
 */
export const readOnlyGitEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
};

function toGitConfigEnv(
    entries: ReadonlyArray<
        readonly [
            string,
            string,
        ]
    >,
    startIndex = 0,
) {
    return {
        GIT_CONFIG_COUNT: String(startIndex + entries.length),
        ...typedObjectFromEntries(
            entries.flatMap(
                (
                    [
                        key,
                        value,
                    ],
                    index,
                ) => {
                    const configIndex = startIndex + index;
                    return [
                        [
                            `GIT_CONFIG_KEY_${configIndex}`,
                            key,
                        ],
                        [
                            `GIT_CONFIG_VALUE_${configIndex}`,
                            value,
                        ],
                    ] as const;
                },
            ),
        ),
    };
}

const untrustedGitConfig = getObjectTypedEntries({
    'core.fsmonitor': 'false',
    'log.showSignature': 'false',
    'diff.ignoreSubmodules': 'dirty',
});
const untrustedGitConfigEnv = toGitConfigEnv(untrustedGitConfig);

/**
 * {@link readOnlyGitEnv} for git calls in `folder`. For a folder that isn't trusted, it also turns
 * off the git settings that run a program during a read: fsmonitor, filter drivers (which
 * `.git/info/attributes` can apply to every file), the signature check of `log.showSignature`, and
 * scanning submodules for changes, which would run their own filter drivers. Patch output still
 * runs diff drivers unless called with `--no-ext-diff --no-textconv`.
 *
 * @category Util
 */
export async function readFolderGitEnv(
    folder: string,
): Promise<typeof readOnlyGitEnv | Record<string, string | undefined>> {
    if (await isFolderTrusted(folder)) {
        return readOnlyGitEnv;
    }
    const filterDrivers = await runCommand(
        'git',
        [
            'config',
            '--name-only',
            '--get-regexp',
            String.raw`^filter\..+\.(clean|smudge|process)$`,
        ],
        {
            cwd: folder,
            env: readOnlyGitEnv,
            timeout: gitTimeout,
        },
    ).then(
        ({stdout}) => {
            return stdout
                .split('\n')
                .filter(Boolean)
                .map((name) => name.slice('filter.'.length, name.lastIndexOf('.')));
        },
        /** Git exits with 1 when no setting matches. */
        () => [],
    );
    /**
     * A driver can't be unset through the environment. An empty command turns it off, as long as
     * the driver isn't also marked required.
     */
    const filterConfigEnv = filterDrivers.length
        ? toGitConfigEnv(
              removeDuplicates(filterDrivers).flatMap((driver) => {
                  return [
                      [
                          `filter.${driver}.clean`,
                          '',
                      ],
                      [
                          `filter.${driver}.smudge`,
                          '',
                      ],
                      [
                          `filter.${driver}.process`,
                          '',
                      ],
                      [
                          `filter.${driver}.required`,
                          'false',
                      ],
                  ];
              }),
              untrustedGitConfig.length,
          )
        : undefined;
    return {
        ...readOnlyGitEnv,
        ...untrustedGitConfigEnv,
        ...filterConfigEnv,
    };
}

/**
 * Deadline for a git call that isn't expected to take long, including a `fetch`. Generous, because
 * it only exists so a network stall or a credential prompt can't hold a caller forever.
 *
 * @category Util
 */
export const gitTimeout: AnyDuration = {
    minutes: 2,
};

/**
 * Detects a GitHub rate limit in a CLI error or the response headers from `gh api --include`.
 *
 * @category Util
 */
export function looksRateLimited(
    stderr: string,
    {
        headers = '',
    }: Readonly<{
        headers?: string | undefined;
    }> = {},
): boolean {
    const status = readGhHttpStatus({
        headers,
    });
    return (
        status === HttpStatus.TooManyRequests ||
        (status === HttpStatus.Forbidden &&
            /^x-ratelimit-remaining:[ \t]*0[ \t]*\r?$/im.test(headers)) ||
        /rate[\s_-]?limit/i.test(stderr) ||
        /HTTP\s+429\b/i.test(stderr) ||
        /\bRATE_LIMIT(?:ED)?\b/.test(stderr) ||
        /graphql_rate_limit/i.test(stderr)
    );
}

/**
 * Reads the HTTP status from a `gh api --include` response or the CLI's error line.
 *
 * @category Util
 */
export function readGhHttpStatus({
    headers,
    stderr = '',
}: Readonly<{headers: string; stderr?: string | undefined}>) {
    const status =
        /^HTTP\/\S+[ \t]+(\d+)\b/.exec(headers)?.[1] || /^gh: HTTP (\d+)\b/m.exec(stderr)?.[1];
    return status ? Number(status) : undefined;
}

/**
 * Splits the response headers from the body printed by `gh api --include`. Output without a status
 * line is all body.
 *
 * @category Util
 */
export function splitGhResponseHeaders(stdout: string) {
    const headerEnd = stdout.startsWith('HTTP/') ? /\r?\n\r?\n/.exec(stdout) : undefined;
    return headerEnd
        ? {
              headers: stdout.slice(0, headerEnd.index),
              body: stdout.slice(headerEnd.index + headerEnd[0].length),
          }
        : {
              headers: '',
              body: stdout,
          };
}

/**
 * The stderr of a failed `runCommand`, or the error's message when there's none (git missing, a
 * timeout).
 *
 * @category Util
 */
export function extractCommandStderr(error: unknown) {
    return (
        (checkValidShape(error, commandErrorShape) && check.hasKey(error, 'stderr')
            ? String(error.stderr).trim()
            : '') || extractErrorMessage(error)
    );
}

/**
 * Runs a read-only git command in `cwd`. Its stdout, or undefined when git fails for any reason.
 *
 * @category Util
 */
export async function tryGit(cwd: string, args: ReadonlyArray<string>) {
    const result = await runCommand('git', [...args], {
        cwd,
        env: await readFolderGitEnv(cwd),
        timeout: gitTimeout,
    }).catch(() => undefined);
    return result?.stdout;
}

/**
 * Reads the next nonempty NUL-delimited record on each call, or `undefined` at the end.
 *
 * @category Util
 */
export function createNulRecordReader(raw: string) {
    let offset = 0;
    return function readRecord() {
        while (offset < raw.length) {
            const start = offset;
            const delimiter = raw.indexOf('\0', start);
            const end = delimiter < 0 ? raw.length : delimiter;
            offset = end + 1;
            if (end > start) {
                return raw.slice(start, end);
            }
        }
        return undefined;
    };
}

/**
 * Lists registered worktrees with absolute paths. A worktree is marked as initializing while Git
 * holds its checkout lock with the reason 'initializing'. Returns an empty list when Git fails.
 *
 * @category Util
 */
export async function readGitWorktrees(cwd: string) {
    const args = [
        'worktree',
        'list',
        '--porcelain',
    ];
    const output = await runCommand(
        'git',
        [
            ...args,
            '-z',
        ],
        {
            cwd,
            env: readOnlyGitEnv,
            timeout: gitTimeout,
        },
    ).then(
        ({stdout}) => stdout,
        async (error: unknown) => {
            /** Git exits with usage status when it doesn't recognize the option. */
            return checkValidShape(error, commandErrorShape) &&
                check.hasKey(error, 'code') &&
                error.code === 129
                ? await tryGit(cwd, args)
                : undefined;
        },
    );
    const separator = output?.includes('\0') ? '\0' : '\n';
    const worktreePrefix = 'worktree ';
    return (output || '')
        .split(separator.repeat(2))
        .map((entry) => {
            const fields = entry.split(separator);
            const [pathField] = fields;
            return pathField?.startsWith(worktreePrefix)
                ? {
                      path: normalizePath(pathField.slice(worktreePrefix.length)),
                      isInitializing: fields.includes('locked initializing'),
                  }
                : undefined;
        })
        .filter(check.isDefined);
}

/**
 * What one `gh` call printed and how it exited.
 *
 * @category Internal
 */
export type GhExecResult = {
    exitCode: number;
    stdout: string;
    stderr: string;
};

/**
 * Deadline for one `gh` call. A timed-out call fails like any other.
 *
 * @category Internal
 */
export const ghTimeout: AnyDuration = {
    minutes: 1,
};

/**
 * Node's 1 MB default cuts off big GraphQL answers, such as a PR with many long review threads,
 * which then fail as unparsable JSON.
 */
const ghMaxBuffer: AnyByteSize = {
    megabytes: 50,
};

/**
 * What one HTTP request inside a `gh` call drew from GitHub's rate limits, read from the response's
 * `X-Ratelimit-*` headers.
 *
 * @category Internal
 */
export type GhRequestCost = {
    /** The budget the request drew from, such as `graphql`, `core`, or `search`. */
    resource: string;
    used: number;
    remaining: number;
    /** Unix seconds when the budget resets. */
    resetAt: number;
    /**
     * Increase over the highest `used` seen on the same budget and reset time. This can include
     * concurrent calls and calls outside Agent Storm. First readings, lower readings, and unusable
     * counters have no estimate.
     */
    cost: number | undefined;
};

/**
 * One `gh` call, for {@link GhCallLogger}.
 *
 * @category Internal
 */
export type GhCallLog = {
    args: string[];
    cwd: string | undefined;
    exitCode: number;
    durationMs: number;
    /** HTTP response status codes in order, including responses without rate-limit headers. */
    httpStatuses: number[];
    requests: GhRequestCost[];
};

/**
 * Receives every `gh` call while `isEnabled` resolves true. Those calls run with `GH_DEBUG=api`, so
 * leave it disabled when not in use.
 *
 * @category Internal
 */
export type GhCallLogger = {
    /** Checked before every `gh` call. A rejection counts as disabled. */
    isEnabled: () => MaybePromise<boolean>;
    /** Called after each logged `gh` call finishes. A rejection is ignored. */
    log: (call: GhCallLog) => MaybePromise<void>;
};

type GhCallLogging = {
    logger: GhCallLogger | undefined;
    /** Highest `used` per budget and reset time. */
    lastUsed: Partial<Record<string, number>>;
};

/** On `globalThis` because each plugin's server bundle carries its own copy of this module. */
function getGhCallLogging(): GhCallLogging {
    const key = Symbol.for('agent-storm.gh-call-logging');
    const existing: unknown = Reflect.get(globalThis, key);
    if (existing) {
        return existing as GhCallLogging;
    }
    const created: GhCallLogging = {
        logger: undefined,
        lastUsed: {},
    };
    Reflect.set(globalThis, key, created);
    return created;
}

/**
 * Sets the logger every `gh` call in this process reports to, including calls from plugin bundles.
 * `undefined` stops logging.
 *
 * @category Util
 */
export function setGhCallLogger(logger: GhCallLogger | undefined) {
    getGhCallLogging().logger = logger;
}

/**
 * Extracts HTTP status codes and rate-limit headers from `GH_DEBUG=api` output and keeps the stderr
 * `gh` would have printed without it.
 *
 * @category Internal
 */
export function parseGhDebugOutput(stderr: string) {
    /**
     * Mutated in place: `GH_DEBUG=api` prints every response body, tens of thousands of lines for a
     * big query, and copying the arrays per line made this quadratic and block the event loop for
     * seconds.
     */
    const parsed: {
        stderrLines: string[];
        /** Lines of the request being read, kept in case its closing line never comes. */
        openRequest:
            | {
                  lines: string[];
                  hasHttpStatus: boolean;
              }
            | undefined;
        httpStatuses: number[];
        requests: Record<string, string>[];
    } = {
        stderrLines: [],
        openRequest: undefined,
        httpStatuses: [],
        requests: [],
    };
    stderr.split('\n').forEach((line) => {
        if (line.startsWith('* Request at ')) {
            parsed.openRequest = {
                lines: [
                    line,
                ],
                hasHttpStatus: false,
            };
        } else if (parsed.openRequest && line.startsWith('* Request took ')) {
            const headers = readHeaderLines(parsed.openRequest.lines);
            parsed.openRequest = undefined;
            if (headers['x-ratelimit-resource']) {
                parsed.requests.push(headers);
            }
        } else if (parsed.openRequest) {
            parsed.openRequest.lines.push(line);
            if (!parsed.openRequest.hasHttpStatus && line.startsWith('< HTTP/')) {
                const status = /^< HTTP\/\d+(?:\.\d+)? ([1-5]\d{2})(?:\s|$)/.exec(line)?.[1];
                if (status) {
                    parsed.openRequest.hasHttpStatus = true;
                    parsed.httpStatuses.push(Number(status));
                }
            }
        } else if (!/^\[git .*\]$/.test(line)) {
            /** `GH_DEBUG` also echoes each git command `gh` runs. */
            parsed.stderrLines.push(line);
        }
    });
    return {
        stderr: [
            ...parsed.stderrLines,
            ...(parsed.openRequest?.lines || []).filter((line) => !/^[*<>] /.test(line)),
        ]
            .join('\n')
            .trim(),
        httpStatuses: parsed.httpStatuses,
        rateLimits: parsed.requests.map((headers) => {
            return {
                resource: headers['x-ratelimit-resource'] || '',
                used: Number(headers['x-ratelimit-used']),
                remaining: Number(headers['x-ratelimit-remaining']),
                resetAt: Number(headers['x-ratelimit-reset']),
            };
        }),
    };
}

function readHeaderLines(lines: ReadonlyArray<string>) {
    return lines.reduce<Record<string, string>>((headers, line) => {
        const match = /^< ([\w-]+): (.*)$/.exec(line);
        return match?.[1] && match[2] != undefined
            ? {
                  ...headers,
                  [match[1].toLowerCase()]: match[2].trim(),
              }
            : headers;
    }, {});
}

async function logGhCall({
    logger,
    args,
    cwd,
    exitCode,
    startedAt,
    stderr,
}: Readonly<{
    logger: GhCallLogger;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    exitCode: number;
    startedAt: number;
    stderr: string;
}>) {
    const logging = getGhCallLogging();
    const parsed = parseGhDebugOutput(stderr);
    const requests = parsed.rateLimits.map((rateLimit): GhRequestCost => {
        const counterKey = `${rateLimit.resource} ${rateLimit.resetAt}`;
        const previousUsed = logging.lastUsed[counterKey];
        const isCurrentReading =
            Number.isFinite(rateLimit.used) &&
            Number.isFinite(rateLimit.resetAt) &&
            (previousUsed == undefined || rateLimit.used >= previousUsed);
        if (isCurrentReading) {
            logging.lastUsed[counterKey] = rateLimit.used;
        }
        return {
            ...rateLimit,
            cost:
                isCurrentReading && previousUsed != undefined
                    ? rateLimit.used - previousUsed
                    : undefined,
        };
    });
    try {
        await logger.log({
            args: [...args],
            cwd,
            exitCode,
            durationMs: Date.now() - startedAt,
            httpStatuses: parsed.httpStatuses,
            requests,
        });
    } catch {
        /* a failed log write must not fail the `gh` call */
    }
    return parsed.stderr;
}

/**
 * Runs the GitHub CLI in `cwd`, rejecting like {@link runCommand} on a nonzero exit. Reports the
 * call to the {@link setGhCallLogger} logger while it's enabled.
 *
 * @category Util
 */
export async function runGhCommand({
    args,
    cwd,
    shouldStart,
}: Readonly<{
    args: ReadonlyArray<string>;
    cwd?: string | undefined;
    /** When false after the logging check, rejects before starting the command. */
    shouldStart?: (() => boolean) | undefined;
}>) {
    const commandOptions = {
        cwd,
        maxBuffer: convertByteSize(ghMaxBuffer, {
            bytes: true,
        }).bytes,
        timeout: ghTimeout,
    };
    const logger = getGhCallLogging().logger;
    const isLogging = logger ? await Promise.resolve(logger.isEnabled()).catch(() => false) : false;
    if (shouldStart && !shouldStart()) {
        throw new Error('GitHub command was cancelled before it started.');
    } else if (!logger || !isLogging) {
        return await runCommand('gh', [...args], commandOptions);
    }
    const startedAt = Date.now();
    try {
        const result = await runCommand('gh', [...args], {
            ...commandOptions,
            env: {
                ...process.env,
                GH_DEBUG: 'api',
            },
        });
        return {
            stdout: result.stdout,
            stderr: await logGhCall({
                logger,
                args,
                cwd,
                exitCode: 0,
                startedAt,
                stderr: result.stderr,
            }),
        };
    } catch (error) {
        const exitCode =
            checkValidShape(error, commandErrorShape) &&
            check.hasKey(error, 'code') &&
            check.isNumber(error.code)
                ? error.code
                : 1;
        /** `runCommand` keeps a timed-out call's output on the cause. */
        const failure = check.hasKey(error, 'cause') ? error.cause : error;
        const stderr = await logGhCall({
            logger,
            args,
            cwd,
            exitCode,
            startedAt,
            stderr:
                checkValidShape(failure, commandErrorShape) && check.hasKey(failure, 'stderr')
                    ? String(failure.stderr)
                    : '',
        });
        const message =
            failure === error
                ? stderr || extractErrorMessage(error)
                : [
                      stderr,
                      extractErrorMessage(error),
                  ]
                      .filter(Boolean)
                      .join('\n');
        throw Object.assign(new Error(message), {
            code: exitCode,
            stdout:
                checkValidShape(error, commandErrorShape) && check.hasKey(error, 'stdout')
                    ? String(error.stdout)
                    : '',
            stderr: failure === error ? stderr : message,
        });
    }
}

/**
 * Runs the GitHub CLI. Never throws: a failed or timed-out call answers with its exit code and
 * stderr instead.
 *
 * @category Util
 */
export async function runGh(args: ReadonlyArray<string>): Promise<GhExecResult> {
    try {
        const result = await runGhCommand({
            args,
        });
        return {
            exitCode: 0,
            stdout: result.stdout,
            stderr: result.stderr,
        };
    } catch (error) {
        return {
            exitCode:
                checkValidShape(error, commandErrorShape) &&
                check.hasKey(error, 'code') &&
                check.isNumber(error.code)
                    ? error.code
                    : 1,
            stdout:
                checkValidShape(error, commandErrorShape) && check.hasKey(error, 'stdout')
                    ? String(error.stdout)
                    : '',
            stderr: extractCommandStderr(error),
        };
    }
}

/**
 * The most requests a GitHub GraphQL query can make and still cost 1 point. GitHub charges a query
 * its requests divided by 100 and rounded, at least 1 point, where each list in the query counts
 * once for every node of the list it sits in.
 */
const maxRequestsPerPoint = 149;

/**
 * Groups the parts of a GraphQL query up to the requested limit, which defaults to one point. A
 * part too big to fit gets a group of its own.
 *
 * @category Util
 */
export function packGraphqlParts<Part>({
    parts,
    countRequests,
    maxRequestsPerGroup = maxRequestsPerPoint,
}: Readonly<{
    parts: ReadonlyArray<Part>;
    countRequests: (part: Part) => number;
    maxRequestsPerGroup?: number | undefined;
}>) {
    const sortedParts = parts.toSorted(
        (first, second) => countRequests(second) - countRequests(first),
    );
    if (sortedParts.every((part) => countRequests(part) > maxRequestsPerGroup / 2)) {
        return sortedParts.map((part) => [part]);
    }
    return sortedParts
        .reduce<
            {
                parts: Part[];
                requestCount: number;
            }[]
        >((groups, part) => {
            const requestCount = countRequests(part);
            const groupIndex = groups.findIndex(
                (group) => group.requestCount + requestCount <= maxRequestsPerGroup,
            );
            const group = groups[groupIndex];
            return group
                ? groups.with(groupIndex, {
                      parts: [
                          ...group.parts,
                          part,
                      ],
                      requestCount: group.requestCount + requestCount,
                  })
                : [
                      ...groups,
                      {
                          parts: [
                              part,
                          ],
                          requestCount,
                      },
                  ];
        }, [])
        .map((group) => group.parts);
}
