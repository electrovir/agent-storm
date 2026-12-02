import {assert} from '@augment-vir/assert';
import {shellQuote} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ThreadItemStatus} from '../build-api.js';
import {addShellCommandContext, runUserShellCommand} from './user-shell.js';

describe(runUserShellCommand.name, () => {
    it('streams interleaved output and reports a failing exit code', async () => {
        const deltas: string[] = [];
        const result = await runUserShellCommand({
            command: 'echo out; sleep 0.1; echo err 1>&2; exit 3',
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
            output: 'out\nerr\n\nExit code 3.',
        });
        assert.strictEquals(deltas.join(''), 'out\nerr\n');
    });

    it('kills a command that runs past its timeout', async () => {
        const result = await runUserShellCommand({
            command: 'echo started; sleep 30',
            cwd: process.cwd(),
            env: process.env,
            timeout: {
                milliseconds: 500,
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
            command: `${shellQuote(process.execPath)} -e ${shellQuote(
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
