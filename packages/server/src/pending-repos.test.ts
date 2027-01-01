import {type PublicUser, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-pending-repos-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});

const {processPendingRepos, queueRepo} = await import('./pending-repos.js');
const {loadAppState} = await import('./app-state.js');
const {ActivityKind, addRepoActivity, loadFolderActivity, recordActivity, getActivityLookup} =
    await import('./folder-activity.js');

describe(processPendingRepos.name, () => {
    it('activates new and hidden repos for the owner while preserving live activity', async () => {
        const owner: PublicUser = {
            id: 'owner' satisfies string as PublicUser['id'],
            username: 'owner',
            role: UserRole.Admin,
        };
        const other = {
            ...owner,
            id: 'other' satisfies string as PublicUser['id'],
        };
        const path = join(dataDir, 'checkout');
        const unrelated = join(dataDir, 'unrelated');
        await queueRepo(path);
        await loadFolderActivity();
        await processPendingRepos(() => Promise.resolve(undefined));
        assert.isEmpty((await loadAppState()).repos);
        await processPendingRepos(() => Promise.resolve(owner));
        const repos = (await loadAppState()).repos;
        assert.deepEquals(repos, [
            {
                path,
            },
        ]);
        assert.isDefined(
            addRepoActivity({
                repos,
                user: owner,
            })[0]?.lastInteractedAtMs,
        );
        [
            owner,
            other,
        ].forEach((user) => {
            recordActivity({
                kind: ActivityKind.Hidden,
                path,
                user,
            });
        });
        recordActivity({
            kind: ActivityKind.Folder,
            path: unrelated,
            user: other,
        });
        function readOther() {
            return {
                repos: addRepoActivity({
                    repos,
                    user: other,
                }),
                activity: getActivityLookup({
                    kind: ActivityKind.Folder,
                    user: other,
                })(unrelated),
            };
        }
        const before = readOther();
        const addedAt = Date.now();
        await queueRepo(path);
        await processPendingRepos(() => Promise.resolve(owner));
        await loadFolderActivity();
        assert.deepEquals((await loadAppState()).repos, repos);
        const updated = addRepoActivity({
            repos,
            user: owner,
        })[0];
        assert.isAtLeast(updated?.lastInteractedAtMs || 0, addedAt);
        assert.isUndefined(updated?.hiddenAtMs);
        assert.deepEquals(readOther(), before);
    });
});
