import {assert, assertWrap, check} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {extractCommandStderr} from './git-command.js';
import {runCommand} from './run-command.js';

const largeInput = 'piped text\n'.repeat(100_000);

describe(runCommand.name, () => {
    it('passes stdin through to the child', async () => {
        const {stdout} = await runCommand('cat', [], {
            timeout: {
                seconds: 5,
            },
            stdin: 'piped text',
        });
        assert.strictEquals(stdout, 'piped text');
    });

    it('preserves stderr when a child exits before reading stdin', async () => {
        const error = await assertWrap.throws(
            runCommand(
                process.execPath,
                [
                    '-e',
                    'process.stderr.write("Unable to read input."); process.exitCode = 2;',
                ],
                {
                    timeout: {
                        seconds: 5,
                    },
                    stdin: largeInput,
                },
            ),
        );
        assert.strictEquals(extractCommandStderr(error), 'Unable to read input.');
    });

    it('rejects an incomplete stdin write when the child exits successfully', async () => {
        await assert.throws(
            runCommand(
                process.execPath,
                [
                    '-e',
                    'process.stdin.destroy();',
                ],
                {
                    timeout: {
                        seconds: 5,
                    },
                    stdin: largeInput,
                },
            ),
        );
    });

    it('says a killed child timed out instead of repeating its arguments and output', async () => {
        const error = await assertWrap.throws(
            runCommand(
                'sh',
                [
                    '-c',
                    'echo "partial output" >&2; exec sleep 5',
                ],
                {
                    timeout: {
                        milliseconds: 500,
                    },
                },
            ),
        );
        assert.strictEquals(extractCommandStderr(error), "'sh' timed out after 500 milliseconds.");
    });

    it('keeps the captured output when it overflows the buffer', async () => {
        const error = await assertWrap.throws(
            runCommand(
                'sh',
                [
                    '-c',
                    'echo "too much output"; exec sleep 5',
                ],
                {
                    maxBuffer: 3,
                    timeout: {
                        seconds: 5,
                    },
                },
            ),
        );
        assert.deepEquals(
            {
                code: check.hasKey(error, 'code') && error.code,
                stdout: check.hasKey(error, 'stdout') && error.stdout,
            },
            {
                code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
                stdout: 'too',
            },
        );
    });

    it('gives up on a child that does not exit when killed', async () => {
        const startedAt = Date.now();
        await assert.throws(
            runCommand(
                'sh',
                [
                    '-c',
                    'trap "" TERM; sleep 10',
                ],
                {
                    timeout: {
                        milliseconds: 100,
                    },
                },
            ),
        );
        assert.isBelow(Date.now() - startedAt, 5000);
    });
});
