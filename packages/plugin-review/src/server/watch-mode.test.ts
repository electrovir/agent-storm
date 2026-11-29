import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {createLocalStateKey} from './watch-mode.js';

const exec = promisify(execFile);

describe(createLocalStateKey.name, () => {
    it('detects changed staged content when the working file still matches HEAD', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'watch-local-state-'));
        const file = 'example.txt';
        const filePath = join(folder, file);
        const original = 'Original\n';
        async function keyForStagedContents(contents: string) {
            await writeFile(filePath, contents);
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                file,
            ]);
            await writeFile(filePath, original);
            return await createLocalStateKey(folder);
        }
        try {
            await exec('git', [
                'init',
                '--quiet',
                folder,
            ]);
            await writeFile(filePath, original);
            await exec('git', [
                '-C',
                folder,
                'add',
                '--',
                file,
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
                '-m',
                'Initial',
            ]);

            assert.notStrictEquals(
                await keyForStagedContents('First edit\n'),
                await keyForStagedContents('Other edit\n'),
            );
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });

    it('detects content edits in an existing untracked file', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'watch-untracked-state-'));
        try {
            await exec('git', [
                'init',
                '--quiet',
                folder,
            ]);
            const path = join(folder, 'untracked notes.txt');
            await writeFile(path, 'First edit\n');
            const firstKey = await createLocalStateKey(folder);
            await writeFile(path, 'Other edit\n');
            assert.notStrictEquals(await createLocalStateKey(folder), firstKey);
            await writeFile(path, 'First edit\n');
            assert.strictEquals(await createLocalStateKey(folder), firstKey);
        } finally {
            await rm(folder, {
                recursive: true,
                force: true,
            });
        }
    });
});
