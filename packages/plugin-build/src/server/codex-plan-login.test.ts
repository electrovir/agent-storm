import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {lstat, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {linkCodexPlanHome, removeCodexPlanHome} from './codex-plan-login.js';

async function withTempDir(callback: (dir: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'codex-plan-login-test-'));
    try {
        await callback(dir);
    } finally {
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

async function readLinks(dir: string) {
    const names = (await readdir(dir)).toSorted();
    return Promise.all(
        names.map(async (name) => {
            return (await lstat(join(dir, name))).isSymbolicLink()
                ? `${name} -> ${await readlink(join(dir, name))}`
                : name;
        }),
    );
}

describe(linkCodexPlanHome.name, () => {
    it('links everything but the login and per-folder entries', async () => {
        await withTempDir(async (dir) => {
            const sharedHome = join(dir, 'shared');
            const planHome = join(dir, 'plan');
            await mkdir(sharedHome);
            await Promise.all(
                [
                    'auth.json',
                    'config.toml',
                    'models_cache.json',
                    'tmp',
                ].map(async (name) => await writeFile(join(sharedHome, name), '')),
            );
            await mkdir(planHome);
            await symlink(join(sharedHome, 'auth.json'), join(planHome, 'auth.json'));
            await mkdir(join(planHome, 'thread-writer-locks'));
            await writeFile(join(planHome, 'history.jsonl'), '');

            await linkCodexPlanHome({
                sharedHome,
                planHome,
            });

            assert.deepEquals(await readLinks(planHome), [
                'archived_sessions -> ' + join(sharedHome, 'archived_sessions'),
                'cache -> ' + join(sharedHome, 'cache'),
                'config.toml -> ' + join(sharedHome, 'config.toml'),
                'history.jsonl',
                'logs -> ' + join(sharedHome, 'logs'),
                'mcp-oauth-locks -> ' + join(sharedHome, 'mcp-oauth-locks'),
                'plugins -> ' + join(sharedHome, 'plugins'),
                'sessions -> ' + join(sharedHome, 'sessions'),
                'shell_snapshots -> ' + join(sharedHome, 'shell_snapshots'),
                'skills -> ' + join(sharedHome, 'skills'),
                'sqlite -> ' + join(sharedHome, 'sqlite'),
                'thread-writer-locks -> ' + join(sharedHome, 'thread-writer-locks'),
                'worktrees -> ' + join(sharedHome, 'worktrees'),
            ]);
        });
    });
    it('keeps a thread writer lock that may still be held', async () => {
        await withTempDir(async (dir) => {
            const sharedHome = join(dir, 'shared');
            const planHome = join(dir, 'plan');
            await mkdir(join(planHome, 'thread-writer-locks'), {
                recursive: true,
            });
            await writeFile(join(planHome, 'thread-writer-locks', 'thread.lock'), '');

            await linkCodexPlanHome({
                sharedHome,
                planHome,
            });

            assert.isFalse((await lstat(join(planHome, 'thread-writer-locks'))).isSymbolicLink());
        });
    });
});

describe(removeCodexPlanHome.name, () => {
    it('deletes the plan folder but not what it links to', async () => {
        await withTempDir(async (dataDir) => {
            const sharedHome = join(dataDir, 'shared');
            const planHome = join(dataDir, 'codex-plans', 'plan-id');
            await mkdir(sharedHome);
            await writeFile(join(sharedHome, 'config.toml'), '');
            await linkCodexPlanHome({
                sharedHome,
                planHome,
            });

            await removeCodexPlanHome({
                dataDir,
                planHome,
            });

            assert.deepEquals(await readdir(join(dataDir, 'codex-plans')), []);
            assert.isTrue((await readdir(sharedHome)).includes('config.toml'));
        });
    });
    it('refuses a folder outside the plan folders', async () => {
        await withTempDir(async (dataDir) => {
            await assert.throws(
                removeCodexPlanHome({
                    dataDir,
                    planHome: join(dataDir, 'codex-plans', '..', 'shared'),
                }),
            );
        });
    });
});
