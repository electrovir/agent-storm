import {check} from '@augment-vir/assert';
import {extractErrorMessage, log, type MaybePromise, type SelectFrom} from '@augment-vir/common';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import {checkValidShape, defineShape, optionalShape, unknownShape} from 'object-shape-tester';
import {filterStringEnv, type ProviderProcessHost} from './provider-session.js';

/** One line the process writes: a response to our request, a request of its own, or a notification. */
const jsonRpcMessageShape = defineShape({
    id: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    method: optionalShape('', {
        alsoUndefined: true,
    }),
    params: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    result: optionalShape(unknownShape(), {
        alsoUndefined: true,
    }),
    error: optionalShape(
        defineShape({
            message: '',
        }),
        {
            alsoUndefined: true,
        },
    ),
});

/** A response to a request none of this connection's requests made. */
export type UnmatchedJsonRpcResponse = Readonly<
    SelectFrom<typeof jsonRpcMessageShape.runtimeType, {id: true; result: true; error: true}>
>;

/** Same as the daemon-hosted process, but a child of this server that stops with it. */
function spawnLocalProcess({
    command,
    label,
    cwd,
    args,
    env,
    onStdout,
    onExit,
}: Readonly<{
    command: string;
    label: string;
    cwd: string;
    args: ReadonlyArray<string>;
    env: Record<string, string> | undefined;
    onStdout(data: Buffer): void;
    onExit(exit: Readonly<{exitCode: number | null; signal: string | null; stderr: string}>): void;
}>) {
    const child = spawn(
        /**
         * The CLIs install in too many places to pin a path, so each is found the way a shell finds
         * it.
         */
        command,
        args,
        {
            cwd,
            env,
            stdio: [
                'pipe',
                'pipe',
                'pipe',
            ],
        },
    );
    const state = {
        stderr: '',
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', (chunk: Buffer) => {
        /** Keeps only the end, to explain an exit without holding every log line. */
        state.stderr = (state.stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', (error) => {
        onExit({
            exitCode: null,
            signal: null,
            stderr: `${label} failed to start: ${extractErrorMessage(error)}`,
        });
    });
    child.stdin.on('error', (error) => {
        child.kill();
        onExit({
            exitCode: child.exitCode,
            signal: child.signalCode,
            stderr: [
                `Could not write to ${label}. ${error.message}`,
                state.stderr.trim(),
            ]
                .filter(Boolean)
                .join('\n'),
        });
    });
    child.on('exit', (exitCode, signal) => {
        onExit({
            exitCode,
            signal,
            stderr: state.stderr,
        });
    });
    return {
        isNew: true,
        write(data: string) {
            child.stdin.write(data);
        },
        detach() {
            child.kill();
        },
    };
}

/**
 * Starts a CLI that speaks JSON-RPC over stdio, one message per line, in `cwd`. Runs it in the
 * daemon when `processHost` is set, where it may already be running from before this server
 * restarted. Answers each of its requests with `onRequest`'s result, or an error when that throws.
 */
export async function startJsonRpcProcess({
    command,
    args,
    label,
    includesJsonRpcVersion,
    cwd,
    env,
    processHost,
    onNotification,
    onRequest,
    onUnmatchedResponse,
    onExit,
}: Readonly<{
    command: string;
    args: ReadonlyArray<string>;
    /** Names the CLI in errors. */
    label: string;
    /** Whether each message carries `"jsonrpc": "2.0"`, which Codex leaves out. */
    includesJsonRpcVersion?: boolean | undefined;
    cwd: string;
    /** Replaces the environment the CLI runs with. Unset inherits the server's. */
    env?: Record<string, string> | undefined;
    processHost?: ProviderProcessHost | undefined;
    onNotification(method: string, params: unknown): MaybePromise<void>;
    onRequest(method: string, params: unknown): Promise<unknown>;
    /**
     * Gets a response this connection didn't ask for, such as one to a request the server before a
     * restart sent the same daemon-hosted process.
     */
    onUnmatchedResponse?: ((response: UnmatchedJsonRpcResponse) => MaybePromise<void>) | undefined;
    onExit(reason: string): void;
}>) {
    const pending = new Map<
        number,
        {
            resolve(result: unknown): void;
            reject(error: Error): void;
        }
    >();
    const state = {
        /**
         * Starts past any id a previous server used with the same process, so a late response to
         * one of its requests can't settle one of these.
         */
        nextId: Date.now(),
        isExited: false,
    };
    const stdout = new PassThrough();

    function handleExit({
        exitCode,
        signal,
        stderr,
    }: Readonly<{exitCode: number | null; signal: string | null; stderr: string}>) {
        const exitCause = signal || (exitCode == undefined ? 'disconnected' : `code ${exitCode}`);
        exit(
            [
                `${label} exited (${exitCause}).`,
                stderr.trim(),
            ]
                .filter(Boolean)
                .join('\n'),
        );
    }

    const connection = processHost
        ? await processHost.attach({
              spawn: {
                  command,
                  args: [
                      ...args,
                  ],
                  cwd,
                  env: env || filterStringEnv(process.env),
              },
              isJsonRpc: true,
              onStdout(data) {
                  stdout.write(data);
              },
              onExit: handleExit,
          })
        : spawnLocalProcess({
              command,
              label,
              cwd,
              args,
              env,
              onStdout(data) {
                  stdout.write(data);
              },
              onExit: handleExit,
          });

    function write(message: Readonly<Record<string, unknown>>) {
        if (!state.isExited) {
            connection.write(
                `${JSON.stringify(
                    includesJsonRpcVersion
                        ? {
                              jsonrpc: '2.0',
                              ...message,
                          }
                        : message,
                )}\n`,
            );
        }
    }

    function exit(reason: string) {
        if (state.isExited) {
            return;
        }
        state.isExited = true;
        pending.forEach((entry) => entry.reject(new Error(reason)));
        pending.clear();
        onExit(reason);
    }

    async function answerRequest({
        id,
        method,
        params,
    }: Readonly<{
        id: unknown;
        method: string;
        params: unknown;
    }>) {
        try {
            write({
                id,
                result: await onRequest(method, params),
            });
        } catch (error) {
            write({
                id,
                error: {
                    code: -32_000,
                    message: extractErrorMessage(error),
                },
            });
        }
    }

    async function handleLine(line: string) {
        const message: unknown = JSON.parse(line);
        if (!checkValidShape(message, jsonRpcMessageShape)) {
            return;
        }
        if (message.method == undefined) {
            const waiting = check.isNumber(message.id) ? pending.get(message.id) : undefined;
            if (waiting && check.isNumber(message.id)) {
                pending.delete(message.id);
                if (message.error) {
                    waiting.reject(new Error(message.error.message));
                } else {
                    waiting.resolve(message.result);
                }
            } else {
                await onUnmatchedResponse?.(message);
            }
        } else if (message.id == undefined) {
            await onNotification(message.method, message.params);
        } else {
            /**
             * Not awaited: an approval request waits on the user, and the notifications behind it
             * must keep flowing meanwhile.
             */
            void answerRequest({
                id: message.id,
                method: message.method,
                params: message.params,
            });
        }
    }

    /**
     * Lines are handled one at a time, in order, since a handler writes to the database and a later
     * line (such as a delta) depends on what an earlier one (its item's start) wrote.
     */
    const lineQueue = {
        current: Promise.resolve(),
    };
    createInterface({
        input: stdout,
    }).on('line', (line) => {
        lineQueue.current = lineQueue.current.then(async () => {
            try {
                await handleLine(line);
            } catch (error) {
                log.error(
                    `Build failed to handle a ${label} message: ${extractErrorMessage(error)}`,
                );
            }
        });
    });

    return {
        /** False when the CLI was already running, so it has been initialized and has the thread. */
        isNew: connection.isNew,
        async request(method: string, params: unknown) {
            if (state.isExited) {
                throw new Error(`${label} is not running.`);
            }
            const id = state.nextId++;
            const result = new Promise<unknown>((resolve, reject) => {
                pending.set(id, {
                    resolve,
                    reject,
                });
            });
            write({
                id,
                method,
                params,
            });
            return await result;
        },
        notify(method: string, params?: unknown) {
            write({
                method,
                ...(params == undefined
                    ? {}
                    : {
                          params,
                      }),
            });
        },
        /** Lets go of the CLI. Stops it unless it runs in the daemon. */
        stop() {
            connection.detach();
            exit(`${label} was stopped.`);
        },
    };
}
