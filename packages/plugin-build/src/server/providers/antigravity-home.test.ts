// cspell:word pbtxt

import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {execFile} from 'node:child_process';
import {lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {
    AntigravityLoginKind,
    prepareAntigravityHome,
    removeAntigravityConversation,
} from './antigravity-home.js';

const execFileAsync = promisify(execFile);

async function withTempDir(callback: (dir: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'antigravity-home-'));
    try {
        await callback(dir);
    } finally {
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

async function exists(path: string) {
    return !!(await lstat(path).catch(() => undefined));
}

describe(prepareAntigravityHome.name, () => {
    async function prepareWithHome(
        callback: (params: {
            loginHome: string;
            sharedTarget: string;
            linkPath: string;
            prepare: () => Promise<void>;
        }) => Promise<void>,
    ) {
        await withTempDir(async (dir) => {
            const originalHome = process.env.HOME;
            process.env.HOME = join(dir, 'user-home');
            try {
                const login = {
                    kind: AntigravityLoginKind.Plan,
                    home: join(dir, 'login-home'),
                    apiKey: undefined,
                };
                await callback({
                    loginHome: login.home,
                    sharedTarget: join(dir, 'user-home', '.gemini', 'antigravity-cli', 'brain'),
                    linkPath: join(login.home, 'antigravity-cli', 'brain'),
                    async prepare() {
                        await prepareAntigravityHome(login);
                    },
                });
            } finally {
                if (originalHome == undefined) {
                    delete process.env.HOME;
                } else {
                    process.env.HOME = originalHome;
                }
            }
        });
    }

    it('links a missing path to the shared folder', async () => {
        await prepareWithHome(async ({sharedTarget, linkPath, prepare}) => {
            await prepare();
            assert.strictEquals(await readlink(linkPath), sharedTarget);
        });
    });

    it('keeps a link that already points to the shared folder', async () => {
        await prepareWithHome(async ({sharedTarget, linkPath, prepare}) => {
            await prepare();
            await prepare();
            assert.strictEquals(await readlink(linkPath), sharedTarget);
        });
    });

    it('replaces a stale link', async () => {
        await prepareWithHome(async ({sharedTarget, linkPath, prepare}) => {
            await mkdir(join(linkPath, '..'), {
                recursive: true,
            });
            await symlink(join(sharedTarget, '..', 'nowhere'), linkPath);
            await prepare();
            assert.strictEquals(await readlink(linkPath), sharedTarget);
        });
    });

    it('replaces an empty folder with a link', async () => {
        await prepareWithHome(async ({sharedTarget, linkPath, prepare}) => {
            await mkdir(linkPath, {
                recursive: true,
            });
            await prepare();
            assert.strictEquals(await readlink(linkPath), sharedTarget);
        });
    });

    it('keeps a folder that has contents', async () => {
        await prepareWithHome(async ({linkPath, prepare}) => {
            await mkdir(linkPath, {
                recursive: true,
            });
            await writeFile(join(linkPath, 'kept.txt'), 'kept');
            await prepare();
            assert.isFalse((await lstat(linkPath)).isSymbolicLink());
            assert.isTrue(await exists(join(linkPath, 'kept.txt')));
        });
    });

    it('installs the agent-storm plugin with ask_user rules and ask_question hook', async () => {
        await prepareWithHome(async ({loginHome, prepare}) => {
            await prepare();
            const pluginDir = join(loginHome, 'config', 'plugins', 'agent-storm');
            const manifest = JSON.parse(await readFile(join(pluginDir, 'plugin.json'), 'utf8'));
            assert.deepEquals(manifest, {
                name: 'agent-storm',
            });

            const rules = await readFile(join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
            assert.isTrue(rules.includes('ask_user'));
            assert.isTrue(rules.includes('ask_question'));

            const hooks = JSON.parse(await readFile(join(pluginDir, 'hooks.json'), 'utf8'));
            assert.strictEquals(hooks['agent-storm'].PreToolUse[0].matcher, 'ask_question');

            const {stdout} = await execFileAsync(process.execPath, [
                join(pluginDir, 'block-ask-question.mjs'),
            ]);
            const hookResult = JSON.parse(stdout);
            assert.strictEquals(hookResult.decision, 'deny');
            assert.isTrue(String(hookResult.reason).includes('ask_user'));
        });
    });
});

describe(removeAntigravityConversation.name, () => {
    async function createConversation({
        home,
        sessionId,
    }: Readonly<{home: string; sessionId: string}>) {
        const appDataDir = join(home, 'antigravity-cli');
        const paths = [
            join(appDataDir, 'conversations', `${sessionId}.db`),
            join(appDataDir, 'conversations', `${sessionId}.db-wal`),
            join(appDataDir, 'conversations', `${sessionId}.db-shm`),
            join(appDataDir, 'brain', sessionId, 'notes.txt'),
            join(appDataDir, 'annotations', `${sessionId}.pbtxt`),
        ];
        await Promise.all(
            paths.map(async (path) => {
                await mkdir(join(path, '..'), {
                    recursive: true,
                });
                await writeFile(path, 'data');
            }),
        );
        return {
            appDataDir,
            paths,
        };
    }

    it('removes every entry of the conversation', async () => {
        await withTempDir(async (home) => {
            const {paths} = await createConversation({
                home,
                sessionId: 'session-a',
            });
            const other = await createConversation({
                home,
                sessionId: 'session-b',
            });
            await removeAntigravityConversation({
                home,
                sessionId: 'session-a',
            });
            assert.deepEquals(await Promise.all(paths.map(exists)), [
                false,
                false,
                false,
                false,
                false,
            ]);
            assert.deepEquals(await Promise.all(other.paths.map(exists)), [
                true,
                true,
                true,
                true,
                true,
            ]);
        });
    });

    it('deletes nothing for an id that is not a single path segment', async () => {
        await withTempDir(async (home) => {
            const {paths} = await createConversation({
                home,
                sessionId: 'session-a',
            });
            const outside = join(home, 'antigravity-cli', 'x');
            await mkdir(outside);
            await Promise.all(
                [
                    '../x',
                    '..',
                    '.',
                    '',
                    'a/b',
                ].map(async (sessionId) => {
                    await removeAntigravityConversation({
                        home,
                        sessionId,
                    });
                }),
            );
            assert.isTrue(await exists(outside));
            assert.deepEquals(await Promise.all(paths.map(exists)), [
                true,
                true,
                true,
                true,
                true,
            ]);
        });
    });
});
