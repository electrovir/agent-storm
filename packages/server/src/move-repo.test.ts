import {type PublicUser, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-move-repo-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {moveRepo} = await import('./move-repo.js');
const {addSavedRepo, loadAppState} = await import('./app-state.js');
const {runAsUser} = await import('./request-user.js');
const {manualReviewSkillDir} = await import('agent-storm-util');

const from = join(dataDir, 'from');
const to = join(dataDir, 'to');
mkdirSync(from);
mkdirSync(to);
await addSavedRepo(from);

async function assertRefusedWithoutChange(
    move: () => Promise<void>,
    message: string,
): Promise<void> {
    await assert.throws(move, {
        matchMessage: message,
    });
    assert.deepEquals((await loadAppState()).repos, [
        {
            path: from,
        },
    ]);
}

describe(moveRepo.name, () => {
    it('refuses a restricted member', async () => {
        const member: PublicUser = {
            id: 'member' satisfies string as PublicUser['id'],
            username: 'member',
            role: UserRole.Restricted,
        };
        await assertRefusedWithoutChange(() => {
            return runAsUser(member, () => {
                return moveRepo({
                    from,
                    to,
                });
            });
        }, 'Only an admin can move a folder.');
    });
    it('refuses a folder that is not in the sidebar', async () => {
        await assertRefusedWithoutChange(() => {
            return moveRepo({
                from: to,
                to: from,
            });
        }, `${to} isn't a folder in the sidebar.`);
    });
    it('refuses a manual review copy as the new folder', async () => {
        const reviewCopy = join(manualReviewSkillDir, 'owner', 'repo');
        mkdirSync(reviewCopy, {
            recursive: true,
        });
        await assertRefusedWithoutChange(() => {
            return moveRepo({
                from,
                to: reviewCopy,
            });
        }, `${reviewCopy} is a manual review copy, which can't take a folder's place.`);
    });
    it('refuses a new folder that does not exist', async () => {
        const missing = join(dataDir, 'missing');
        await assertRefusedWithoutChange(() => {
            return moveRepo({
                from,
                to: missing,
            });
        }, `${missing} isn't an existing directory.`);
    });
});
