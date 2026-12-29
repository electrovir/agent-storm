// cspell:words taskkill

import {assertWrap} from '@augment-vir/assert';
import {extractErrorMessage, wrapInTry, type SelectFrom} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {convertDuration, type AnyDuration} from 'date-vir';
import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {ThreadItemStatus, type ThreadItem} from '../build-api.js';

/** The most output characters a command keeps. Output past it is left out, keeping the start. */
const maxOutputCharacters = 30_000;

/** How each OS starts a command the user typed and stops it with everything it started. */
const userShells: Readonly<
    Record<
        OperatingSystem,
        Readonly<{
            spawnArgs: (params: Readonly<{command: string; env: Readonly<NodeJS.ProcessEnv>}>) => [
                file: string,
                args: string[],
            ];
            /** Whether the command gets its own process group, so `kill` can stop the group. */
            isDetached: boolean;
            kill: (child: Readonly<ChildProcess>) => void;
        }>
    >
> = {
    [OperatingSystem.Mac]: unixUserShell(),
    [OperatingSystem.Linux]: unixUserShell(),
    [OperatingSystem.Windows]: {
        /**
         * Windows has no `/bin/sh`, so commands run in PowerShell, as Terminal panes do there:
         * PowerShell 7 when it's installed, else the Windows PowerShell every Windows ships.
         * `-EncodedCommand` takes the command as Base64 UTF-16, so no quoting of it can break, and
         * the command first switches output to UTF-8 without a byte order mark, which this reads it
         * as.
         */
        spawnArgs({command}) {
            const powerShell = (process.env.PATH || '')
                .split(delimiter)
                .some((directory) => directory && existsSync(join(directory, 'pwsh.exe')))
                ? 'pwsh.exe'
                : 'powershell.exe';
            return [
                powerShell,
                [
                    '-NoLogo',
                    '-NoProfile',
                    '-NonInteractive',
                    '-EncodedCommand',
                    Buffer.from(
                        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${command}`,
                        'utf16le',
                    ).toString('base64'),
                ],
            ];
        },
        /** A detached process on Windows gets a console window of its own. */
        isDetached: false,
        kill(child) {
            if (child.pid) {
                spawn(
                    join(
                        process.env.SystemRoot || String.raw`C:\Windows`,
                        'System32',
                        'taskkill.exe',
                    ),
                    [
                        '/pid',
                        String(child.pid),
                        '/t',
                        '/f',
                    ],
                    {
                        stdio: 'ignore',
                        windowsHide: true,
                    },
                ).once('error', () => {});
            }
        },
    },
};

function unixUserShell(): (typeof userShells)[OperatingSystem.Linux] {
    return {
        spawnArgs({command, env}) {
            return [
                env.SHELL || '/bin/sh',
                [
                    '-c',
                    command,
                ],
            ];
        },
        isDetached: true,
        kill(child) {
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
        },
    };
}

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
        /** Drop a trailing high surrogate so the cutoff never splits an astral character. */
        const remaining = collected.omittedCount
            ? 0
            : maxOutputCharacters - collected.output.length;
        const end = (text.codePointAt(remaining - 1) ?? 0) > 0xff_ff ? remaining - 1 : remaining;
        const kept = text.slice(0, end);
        collected.output += kept;
        collected.omittedCount += text.length - kept.length;
        if (kept) {
            onOutput(kept);
        }
    }

    const userShell = userShells[currentOperatingSystem];
    const child = spawn(
        ...userShell.spawnArgs({
            command,
            env,
        }),
        {
            cwd,
            env,
            /** Its own process group, so a timeout also kills what the command started. */
            detached: userShell.isDetached,
            windowsHide: true,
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
            userShell.kill(child);
            /**
             * A process that left the group can still hold the pipes open, so `close` may never
             * come.
             */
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
