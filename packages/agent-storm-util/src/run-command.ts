import {check} from '@augment-vir/assert';
import {ensureError} from '@augment-vir/common';
import {convertDuration, formatDuration, type AnyDuration} from 'date-vir';
import {execFile, type ExecFileOptions} from 'node:child_process';
import {basename} from 'node:path';
import {finished} from 'node:stream/promises';
import {promisify} from 'node:util';
import {tracePerfSpan} from './perf-trace.js';

const execFileAsync = promisify(execFile);

/**
 * `execFile` from `node:child_process`, resolving with `{stdout, stderr}` and rejecting on a
 * nonzero exit. Unlike `execFile`, a deadline is required: past `timeout` the child is killed and
 * the call rejects, so a hung `git` or `gh` (a network stall, a credential prompt) can't wait
 * forever.
 *
 * @category Util
 */
export async function runCommand(
    command: string,
    args: ReadonlyArray<string>,
    {
        timeout,
        stdin,
        ...options
    }: Readonly<
        Omit<ExecFileOptions, 'timeout' | 'encoding'> & {
            timeout: AnyDuration;
            /** Written to the child's stdin, which is then closed. */
            stdin?: string | undefined;
        }
    >,
) {
    return await tracePerfSpan(
        () => {
            /** Only plain words like `worktree add`, so paths, refs, and long queries stay out of names. */
            const subcommand = args
                .filter((arg) => /^[a-z][a-z-]*$/.test(arg))
                .slice(0, 2)
                .join(' ');
            return `${basename(command)} ${subcommand}`.trim();
        },
        () => {
            return runCommandUntraced({
                command,
                args,
                timeout,
                stdin,
                options,
            });
        },
    );
}

async function runCommandUntraced({
    command,
    args,
    timeout,
    stdin,
    options,
}: Readonly<{
    command: string;
    args: ReadonlyArray<string>;
    timeout: AnyDuration;
    stdin: string | undefined;
    options: Omit<ExecFileOptions, 'timeout' | 'encoding'>;
}>) {
    const timeoutMilliseconds = convertDuration(timeout, {
        milliseconds: true,
    }).milliseconds;
    const pending = execFileAsync(command, [...args], {
        ...options,
        encoding: 'utf8',
        timeout: timeoutMilliseconds,
    });
    const input = stdin == undefined ? undefined : pending.child.stdin;
    /** An early exit can raise `EPIPE` during the write. A failed command still carries stderr. */
    const inputError = input
        ? finished(input, {
              cleanup: true,
              readable: false,
          }).catch((error: unknown) => ensureError(error))
        : undefined;
    input?.end(stdin);
    const completion = inputError
        ? pending.then(async (result) => {
              const error = await inputError;
              if (error) {
                  throw error;
              }
              return result;
          })
        : pending;
    /**
     * `execFile` only settles once the killed child exits. A child that ignores the kill, or one
     * macOS leaves stuck mid-exit (`E` in `ps`), never does, and that held the folder sweep for
     * good.
     */
    const deadline = Promise.withResolvers<never>();
    const deadlineTimer = setTimeout(
        () => {
            deadline.reject(
                new Error(`'${command}' did not exit after being killed at its timeout.`),
            );
        },
        timeoutMilliseconds +
            convertDuration(
                {
                    seconds: 1,
                },
                {
                    milliseconds: true,
                },
            ).milliseconds,
    );
    try {
        return await Promise.race([
            completion,
            deadline.promise,
        ]);
    } catch (error) {
        /**
         * Node's own timeout error never mentions the timeout. It repeats every argument, which for
         * `gh api graphql` is the whole query. Node sets `killed` only when the timeout ran out.
         */
        throw check.hasKey(error, 'killed') && error.killed
            ? new Error(`'${command}' timed out after ${formatDuration(timeout)}.`, {
                  cause: error,
              })
            : error;
    } finally {
        clearTimeout(deadlineTimer);
    }
}
