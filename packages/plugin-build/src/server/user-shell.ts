import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage, wrapInTry, type SelectFrom} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {spawn} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';
import {ThreadItemStatus, type ThreadItem} from '../build-api.js';

/** The most output characters a command keeps. Output past it is left out, keeping the start. */
const maxOutputCharacters = 30_000;

/**
 * Runs a command the user typed after `!` in their shell, like a `!` line in Claude Code: stdout
 * and stderr interleave into one output, stdin is closed, and color codes are stripped. Never
 * rejects: a command that fails, can't start, or runs past `timeout` resolves with `isSuccess`
 * false and the reason at the end of its output.
 */
export async function runUserShellCommand({
    command,
    cwd,
    env,
    timeout,
    onOutput,
}: Readonly<{
    command: string;
    cwd: string;
    env: Readonly<NodeJS.ProcessEnv>;
    timeout: AnyDuration;
    /** Gets each piece of kept output as it arrives. */
    onOutput: (delta: string) => void;
}>) {
    /** Mutated in place as output streams in. */
    const collected = {
        output: '',
        omittedCount: 0,
    };
    function collect(chunk: string) {
        const text = stripVTControlCharacters(chunk);
        const remaining = collected.omittedCount
            ? 0
            : maxOutputCharacters - collected.output.length;
        if (!remaining) {
            collected.omittedCount += text.length;
            return;
        }
        /** Drop a trailing high surrogate so the cutoff never splits an astral character. */
        const kept =
            text.length <= remaining
                ? text
                : text.slice(
                      0,
                      (text.codePointAt(remaining - 1) ?? 0) > 0xff_ff ? remaining - 1 : remaining,
                  );
        collected.output += kept;
        collected.omittedCount += text.length - kept.length;
        if (kept) {
            onOutput(kept);
        }
    }

    const child = spawn(
        env.SHELL || '/bin/sh',
        [
            '-c',
            command,
        ],
        {
            cwd,
            env,
            /** Its own process group, so a timeout also kills what the command started. */
            detached: true,
            stdio: [
                'ignore',
                'pipe',
                'pipe',
            ],
        },
    );
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);

    const ending = Promise.withResolvers<{isSuccess: boolean; reason: string}>();
    child.once('error', (error) => {
        ending.resolve({
            isSuccess: false,
            reason: `The command could not start: ${extractErrorMessage(error)}`,
        });
    });
    child.once('close', (exitCode, signal) => {
        ending.resolve(
            exitCode === 0
                ? {
                      isSuccess: true,
                      reason: '',
                  }
                : {
                      isSuccess: false,
                      reason: signal ? `Stopped by ${signal}.` : `Exit code ${exitCode}.`,
                  },
        );
    });
    const timer = setTimeout(
        () => {
            if (child.pid) {
                wrapInTry(
                    () => {
                        process.kill(-assertWrap.isDefined(child.pid), 'SIGKILL');
                    },
                    {
                        fallbackValue: undefined,
                    },
                );
            }
            /** A process that left the group can still hold the pipes open, so `close` may never come. */
            child.stdout.destroy();
            child.stderr.destroy();
            ending.resolve({
                isSuccess: false,
                reason: 'Stopped because the command ran too long.',
            });
        },
        convertDuration(timeout, {
            milliseconds: true,
        }).milliseconds,
    );
    const {isSuccess, reason} = await ending.promise;
    clearTimeout(timer);
    return {
        isSuccess,
        output: [
            collected.output.trimEnd(),
            collected.omittedCount ? `… ${collected.omittedCount} more characters left out.` : '',
            reason,
        ]
            .filter(Boolean)
            .join('\n\n'),
    };
}

/**
 * Prefixes `text` with the shell commands the user ran since their last message and each one's
 * output, so the agent sees them the way Claude Code's agent sees `!` commands. Returns `text`
 * unchanged when there are none.
 */
export function addShellCommandContext({
    commands,
    text,
}: Readonly<{
    commands: ReadonlyArray<
        Readonly<SelectFrom<ThreadItem, {title: true; text: true; status: true}>>
    >;
    text: string;
}>) {
    if (!commands.length) {
        return text;
    }
    return [
        'Before this message, the user ran these shell commands themselves, in your working directory. Their output follows as context. It is not a request.',
        ...commands.map(({title, text: output, status}) => {
            return [
                `<bash-input>${title}</bash-input>`,
                `<bash-output${status === ThreadItemStatus.InProgress ? ' still-running="true"' : ''}>${output}</bash-output>`,
            ].join('\n');
        }),
        `User message:\n${text}`,
    ].join('\n\n');
}
