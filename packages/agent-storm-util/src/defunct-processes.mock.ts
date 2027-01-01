import {assert} from '@augment-vir/assert';
import {wait} from '@augment-vir/common';
import {runShellCommand} from '@augment-vir/node';

/** Fails when any child process of this test process has exited without being reaped. */
export async function assertNoDefunctChildren() {
    /** Gives every process a run started time to exit and be reaped. */
    await wait({
        milliseconds: 500,
    });
    const {stdout} = await runShellCommand('ps -axo ppid=,stat=', {
        rejectOnError: true,
    });
    assert.isEmpty(
        stdout.split('\n').filter((line) => {
            const [
                parentId,
                state,
            ] = line.trim().split(/\s+/);
            return parentId === `${process.pid}` && state?.startsWith('Z');
        }),
    );
}
