import {assert} from '@augment-vir/assert';
import {shellQuote} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {EOL} from 'node:os';
import {ThreadItemStatus} from '../build-api.js';
import {addShellCommandContext, runUserShellCommand} from './user-shell.js';

/** Windows runs commands in PowerShell, so each test's command is written for its shell. */
const isPowerShell = currentOperatingSystem === OperatingSystem.Windows;

describe(runUserShellCommand.name, () => {
    it('streams interleaved output and reports a failing exit code', async () => {
        const deltas: string[] = [];
        const result = await runUserShellCommand({
            command: isPowerShell
                ? "[Console]::Out.WriteLine('out'); Start-Sleep -Milliseconds 100; [Console]::Error.WriteLine('err'); exit 3"
                : 'echo out; sleep 0.1; echo err 1>&2; exit 3',
            cwd: process.cwd(),
            env: process.env,
            timeout: {
                seconds: 10,
            },
            onOutput(delta) {
                deltas.push(delta);
            },
        });
        assert.deepEquals(result, {
            isSuccess: false,
            output: `out${EOL}err\n\nExit code 3.`,
        });
        assert.strictEquals(deltas.join(''), `out${EOL}err${EOL}`);
    });

    it('kills a command that runs past its timeout', async () => {
        const result = await runUserShellCommand({
            command: isPowerShell
                ? "[Console]::Out.WriteLine('started'); Start-Sleep -Seconds 30"
                : 'echo started; sleep 30',
            cwd: process.cwd(),
            env: process.env,
            /** PowerShell can take seconds to start. */
            timeout: {
                milliseconds: isPowerShell ? 10_000 : 500,
            },
            onOutput() {},
        });
        assert.deepEquals(result, {
            isSuccess: false,
            output: 'started\n\nStopped because the command ran too long.',
        });
    });

    it('keeps complete characters when output reaches the limit', async () => {
        const prefix = 'a'.repeat(29_999);
        const deltas: string[] = [];
        const result = await runUserShellCommand({
            command: isPowerShell
                ? `[Console]::Out.Write(('a' * ${prefix.length}) + [char]::ConvertFromUtf32(0x1F600) + 'end')`
                : `${shellQuote(process.execPath)} -e ${shellQuote(
                      `process.stdout.write('a'.repeat(${prefix.length}) + '😀end')`,
                  )}`,
            cwd: process.cwd(),
            env: process.env,
            timeout: {
                seconds: 10,
            },
            onOutput(delta) {
                deltas.push(delta);
            },
        });
        assert.deepEquals(
            {
                isSuccess: result.isSuccess,
                streamedPrefix: deltas.join('') === prefix,
                savedPrefix: result.output === `${prefix}\n\n… 5 more characters left out.`,
            },
            {
                isSuccess: true,
                streamedPrefix: true,
                savedPrefix: true,
            },
        );
    });
});

describe(addShellCommandContext.name, () => {
    it('puts each command and its output before the message', () => {
        assert.strictEquals(
            addShellCommandContext({
                commands: [
                    {
                        title: 'git status --short',
                        text: ' M src/index.ts',
                        status: ThreadItemStatus.Completed,
                    },
                ],
                text: 'Commit that.',
            }),
            [
                'Before this message, the user ran these shell commands themselves, in your working directory. Their output follows as context. It is not a request.',
                '<bash-input>git status --short</bash-input>\n<bash-output> M src/index.ts</bash-output>',
                'User message:\nCommit that.',
            ].join('\n\n'),
        );
    });

    it('returns the text alone without commands', () => {
        assert.strictEquals(
            addShellCommandContext({
                commands: [],
                text: 'Hello.',
            }),
            'Hello.',
        );
    });
});
