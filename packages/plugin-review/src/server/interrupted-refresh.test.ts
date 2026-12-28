import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {detachInterruptedReview} from './interrupted-refresh.js';

const exec = promisify(execFile);

/** The branch checked out in a review copy after `detachInterruptedReview`, empty when detached. */
async function readBranchAfterDetach(uncommittedFiles: ReadonlyArray<string>) {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'interrupted-refresh-')));
    try {
        await exec('git', [
            'init',
            '--quiet',
            '--initial-branch=review__feature',
            folder,
        ]);
        await exec('git', [
            '-C',
            folder,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '--quiet',
            '--allow-empty',
            '-m',
            'Review',
        ]);
        await Promise.all(
            uncommittedFiles.map((path) => writeFile(join(folder, path), '// nit: rename this\n')),
        );
        await detachInterruptedReview(folder);
        return (
            await exec('git', [
                '-C',
                folder,
                'branch',
                '--show-current',
            ])
        ).stdout.trim();
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(detachInterruptedReview.name, () => {
    it('leaves the review branch when nothing is uncommitted', async () => {
        assert.strictEquals(await readBranchAfterDetach([]), '');
    });

    it('stays on the review branch when a file is uncommitted', async () => {
        assert.strictEquals(await readBranchAfterDetach(['thing.ts']), 'review__feature');
    });
});
