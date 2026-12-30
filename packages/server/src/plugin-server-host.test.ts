import {UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/**
 * The data folder is read when the modules load, so it's set before they're imported, including
 * `agent-storm-util`.
 */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-plugin-host-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {isFolderTrusted, runCommand, saveFolderTrust} = await import('agent-storm-util');
const {pluginServerHost} = await import('./plugin-server-host.js');
const {ActivityKind, recordActivity, getActivityLookup, forgetActivity} = await import(
    './folder-activity.js'
);
const {findRequestUser} = await import('./request-user.js');
const {loadFolderSettings} = await import('./folder-settings.js');
const {loadSettings, saveSettings} = await import('./settings.js');
const {withTestUserStore} = await import('./users-database.mock.js');

const memberLogin = {
    username: 'bob',
    password: 'correct horse',
    role: UserRole.Restricted,
};

describe('unhideThreadRepos', () => {
    it('reveals a hidden folder only to the account with an open thread', async () => {
        await withTestUserStore(async (store) => {
            const admin = await store.createFirstAdmin({
                username: 'alice',
                password: 'correct horse',
            });
            const path = join(dataDir, 'hidden');
            const member = await store.createUser({
                ...memberLogin,
                settingsSourceUserId: admin.id,
                access: {
                    folders: [path],
                },
            });
            const hidden = {
                kind: ActivityKind.Hidden,
                path,
            };
            const accounts = [
                admin,
                member,
            ];
            accounts.forEach((user) => {
                return recordActivity({
                    ...hidden,
                    user,
                });
            });
            function hiddenAccounts() {
                return accounts.filter((user) => {
                    return getActivityLookup({
                        kind: ActivityKind.Hidden,
                        user,
                    })(path);
                });
            }
            try {
                await pluginServerHost.unhideThreadRepos([
                    {
                        repoPath: path,
                        ownerUserId: member.id,
                    },
                ]);
                assert.deepEquals(hiddenAccounts(), [admin]);
                await pluginServerHost.unhideThreadRepos([
                    {
                        repoPath: path,
                    },
                ]);
                assert.isEmpty(hiddenAccounts());
            } finally {
                forgetActivity({
                    ...hidden,
                    user: undefined,
                });
            }
        });
    });
});

describe('runAsOwner', () => {
    it('runs ownerless work as the oldest admin and owned work as its owner', async () => {
        await withTestUserStore(async (store) => {
            const admin = await store.createFirstAdmin({
                username: 'alice',
                password: 'correct horse',
            });
            const member = await store.createUser({
                ...memberLogin,
                settingsSourceUserId: admin.id,
            });
            assert.deepEquals(
                {
                    ownerless: await pluginServerHost.runAsOwner(undefined, findRequestUser),
                    owned: await pluginServerHost.runAsOwner(member.id, findRequestUser),
                },
                {
                    ownerless: admin,
                    owned: member,
                },
            );
        });
    });

    it('rejects work whose owner was deleted or never existed', async () => {
        await withTestUserStore(async (store) => {
            const admin = await store.createFirstAdmin({
                username: 'alice',
                password: 'correct horse',
            });
            const member = await store.createUser({
                ...memberLogin,
                settingsSourceUserId: admin.id,
            });
            await store.deactivateUser(member.id);
            await Promise.all(
                [
                    member.id,
                    'never-existed',
                ].map(async (ownerUserId) => {
                    await assert.throws(
                        pluginServerHost.runAsOwner(ownerUserId, () => {
                            throw new Error('Ran as an owner that no longer exists.');
                        }),
                        {
                            matchMessage: 'no longer exists',
                        },
                    );
                }),
            );
        });
    });
});

describe('createWorktree', () => {
    it('refuses a trusted plain checkout while the setting for those is off', async () => {
        const folder = join(dataDir, 'plain-checkout');
        await saveFolderTrust({
            folder,
            isTrusted: true,
        });
        assert.isFalse(await pluginServerHost.canCreateWorktree(folder));
        await assert.throws(
            pluginServerHost.createWorktree({
                folder,
                name: 'new-worktree',
            }),
            {
                matchMessage: 'Allow worktrees of plain checkouts',
            },
        );
    });

    it('trusts the new worktree of a trusted folder and reads its settings file', async () => {
        const repoParent = join(dataDir, 'trusted-repos');
        const folder = join(repoParent, 'repo');
        await mkdir(folder, {
            recursive: true,
        });
        await saveSettings({
            ...(await loadSettings()),
            allowPlainCheckoutWorktrees: true,
        });
        await runCommand('git', ['init'], {
            cwd: folder,
            timeout: {
                seconds: 30,
            },
        });
        await mkdir(join(folder, '.agent-storm'));
        await writeFile(
            join(folder, '.agent-storm', 'agent-storm.config.json'),
            JSON.stringify({
                reviewSkill: '/review-branch local',
            }),
        );
        await runCommand(
            'git',
            [
                'add',
                '.',
            ],
            {
                cwd: folder,
                timeout: {
                    seconds: 30,
                },
            },
        );
        await runCommand(
            'git',
            [
                '-c',
                'user.name=Test',
                '-c',
                'user.email=test@example.com',
                'commit',
                '-m',
                'init',
            ],
            {
                cwd: folder,
                timeout: {
                    seconds: 30,
                },
            },
        );
        await saveFolderTrust({
            folder,
            isTrusted: true,
        });
        /** Caches the empty answer a folder poll during the checkout would get. */
        assert.isEmpty(await loadFolderSettings(join(repoParent, 'new-worktree')));
        const {worktreePath} = await pluginServerHost.createWorktree({
            folder,
            name: 'new-worktree',
        });
        assert.isTrue(await isFolderTrusted(worktreePath));
        assert.deepEquals(await loadFolderSettings(worktreePath), [
            {
                reviewSkill: '/review-branch local',
            },
        ]);
    });

    it('refuses a folder nobody trusted before running any of its code', async () => {
        await assert.throws(
            pluginServerHost.createWorktree({
                folder: join(dataDir, 'untrusted-repo'),
                name: 'new-worktree',
            }),
            {
                matchMessage: 'Trust',
            },
        );
    });
});
