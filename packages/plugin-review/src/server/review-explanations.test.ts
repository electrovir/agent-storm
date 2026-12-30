import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {mkdtemp, realpath, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {readReviewExplanations} from './review-explanations.js';

const exec = promisify(execFile);

async function withRepo(branch: string, callback: (folder: string) => Promise<void>) {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'review-explanations-')));
    try {
        await exec('git', [
            'init',
            '--quiet',
            `--initial-branch=${branch}`,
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
            'Initial',
        ]);
        await callback(folder);
    } finally {
        await rm(folder, {
            recursive: true,
            force: true,
        });
    }
}

describe(readReviewExplanations.name, () => {
    it("reads the explanations the skill wrote for the checked-out review's head branch", async () => {
        await withRepo('review__feature/one', async (folder) => {
            const explanations = {
                'src/a.ts': 'Adds the parser.\n\nThe CLI calls it.',
            };
            await writeFile(
                join(folder, '.git', 'reviewer-review-explanations-feature-one.json'),
                JSON.stringify(explanations),
            );
            await writeFile(
                join(folder, '.git', 'reviewer-review-explanations-feature-two.json'),
                JSON.stringify({
                    'src/b.ts': 'Another review.',
                }),
            );
            assert.deepEquals(await readReviewExplanations(folder), explanations);
        });
    });
    it('reads same-size edits with the original timestamp and returns independent results', async () => {
        await withRepo('review__feature/one', async (folder) => {
            const notePath = join(folder, '.git', 'reviewer-review-explanations-feature-one.json');
            const explanations = {
                'src/a.ts': 'Adds the parser.',
            };
            await writeFile(notePath, JSON.stringify(explanations));
            await utimes(notePath, 1, 1);
            const read = await readReviewExplanations(folder);
            assert.isTrue(Reflect.set(read, 'src/a.ts', 'Local edit.'));
            assert.deepEquals(await readReviewExplanations(folder), explanations);

            const updated = {
                'src/a.ts': 'Adds the writer.',
            };
            await writeFile(notePath, JSON.stringify(updated));
            await utimes(notePath, 1, 1);
            assert.deepEquals(await readReviewExplanations(folder), updated);

            await rm(notePath);
            assert.deepEquals(await readReviewExplanations(folder), {});
        });
    });
    it('preserves trailing whitespace in the Git directory path', async () => {
        await withRepo('review__feature/one', async (folder) => {
            const gitDir = join(
                folder,
                process.platform === 'win32' ? 'metadata\u00A0' : 'metadata ',
            );
            await exec('git', [
                '-C',
                folder,
                'init',
                '--quiet',
                '--separate-git-dir',
                gitDir,
            ]);
            const explanations = {
                'src/a.ts': 'Adds the parser.',
            };
            await writeFile(
                join(gitDir, 'reviewer-review-explanations-feature-one.json'),
                JSON.stringify(explanations),
            );
            assert.deepEquals(await readReviewExplanations(folder), explanations);
        });
    });
    it('answers with none off a review branch or for a malformed file', async () => {
        await withRepo('feature/one', async (folder) => {
            await writeFile(
                join(folder, '.git', 'reviewer-review-explanations-feature-one.json'),
                JSON.stringify({
                    'src/a.ts': 'Off the review branch.',
                }),
            );
            assert.deepEquals(await readReviewExplanations(folder), {});
        });
        await withRepo('review__feature/one', async (folder) => {
            await writeFile(
                join(folder, '.git', 'reviewer-review-explanations-feature-one.json'),
                JSON.stringify({
                    'src/a.ts': 1,
                }),
            );
            assert.deepEquals(await readReviewExplanations(folder), {});
        });
    });
});
