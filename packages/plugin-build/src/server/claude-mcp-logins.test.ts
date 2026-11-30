// cspell:word securestorage
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, readdir, rm, utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
    applyMcpLoginChanges,
    createRefreshedMcpLogin,
    findClaudeCredentialsLocation,
    findMcpLoginChanges,
    isMcpLoginExpiring,
    lockMcpRefresh,
    type McpLogin,
} from './claude-mcp-logins.js';

function createLogin(overrides: Readonly<Partial<McpLogin>>): McpLogin {
    return {
        serverName: 'linear',
        serverUrl: 'https://mcp.example.com/mcp',
        clientId: 'client',
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt: 1000,
        ...overrides,
    };
}

describe(findClaudeCredentialsLocation.name, () => {
    it('names the keychain entry for the folder the way Claude Code does', () => {
        assert.deepEquals(
            [
                findClaudeCredentialsLocation({
                    CLAUDE_CONFIG_DIR: '/config',
                    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/plans/one',
                }),
                findClaudeCredentialsLocation({
                    CLAUDE_CONFIG_DIR: '/plans/one',
                }).keychainService,
                findClaudeCredentialsLocation({}).keychainService,
            ],
            [
                {
                    dir: '/plans/one',
                    keychainService: 'Claude Code-credentials-06548be7',
                },
                'Claude Code-credentials-06548be7',
                'Claude Code-credentials',
            ],
        );
    });
});

describe(findMcpLoginChanges.name, () => {
    it('copies the login that lasts longest to every copy', () => {
        const refreshed = createLogin({
            accessToken: 'access-2',
            refreshToken: 'refresh-2',
            expiresAt: 2000,
        });
        assert.deepEquals(
            findMcpLoginChanges({
                copies: [
                    {
                        linear: createLogin({}),
                    },
                    {
                        linear: refreshed,
                    },
                    {},
                    undefined,
                ],
                previousOwnAccessTokens: {},
            }),
            {
                copyChanges: [
                    {
                        linear: refreshed,
                    },
                    {},
                    {
                        linear: refreshed,
                    },
                    undefined,
                ],
                newestLogins: {
                    linear: refreshed,
                },
            },
        );
    });

    it('signs out copies holding the login the user signed out of, but brings back a newer one', () => {
        const newer = createLogin({
            accessToken: 'access-2',
            expiresAt: 2000,
        });
        assert.deepEquals(
            findMcpLoginChanges({
                copies: [
                    {},
                    {
                        linear: createLogin({}),
                        sentry: newer,
                    },
                ],
                previousOwnAccessTokens: {
                    linear: 'access-1',
                    sentry: 'access-1',
                },
            }).copyChanges,
            [
                {
                    sentry: newer,
                },
                {
                    linear: undefined,
                },
            ],
        );
    });
});

describe(applyMcpLoginChanges.name, () => {
    it('keeps other sections and logins changed since the read', () => {
        const read = {
            claudeAiOauth: {
                accessToken: 'plan',
            },
            mcpOAuth: {
                linear: createLogin({}),
                sentry: createLogin({}),
            },
        };
        const changedSentry = createLogin({
            accessToken: 'access-3',
        });
        assert.deepEquals(
            applyMcpLoginChanges({
                fresh: {
                    ...read,
                    mcpOAuth: {
                        ...read.mcpOAuth,
                        sentry: changedSentry,
                    },
                },
                read,
                changes: {
                    linear: undefined,
                    sentry: createLogin({
                        accessToken: 'access-2',
                    }),
                },
            }),
            {
                claudeAiOauth: {
                    accessToken: 'plan',
                },
                mcpOAuth: {
                    linear: undefined,
                    sentry: changedSentry,
                },
            },
        );
    });
});

describe(isMcpLoginExpiring.name, () => {
    it('only counts a login with a refresh token close to expiring', () => {
        assert.deepEquals(
            [
                createLogin({
                    expiresAt: 60_000,
                }),
                createLogin({
                    expiresAt: 3_600_000,
                }),
                createLogin({
                    expiresAt: undefined,
                }),
                createLogin({
                    expiresAt: 60_000,
                    refreshToken: undefined,
                }),
            ].map((login) => {
                return isMcpLoginExpiring({
                    login,
                    now: 0,
                });
            }),
            [
                true,
                false,
                false,
                false,
            ],
        );
    });
});

describe(createRefreshedMcpLogin.name, () => {
    it('keeps the old refresh token when the server sends none', () => {
        assert.deepEquals(
            createRefreshedMcpLogin({
                login: createLogin({}),
                tokens: {
                    access_token: 'access-2',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'read',
                },
                now: 1000,
            }),
            {
                ...createLogin({}),
                accessToken: 'access-2',
                refreshToken: 'refresh-1',
                expiresAt: 3_601_000,
                scope: 'read',
            },
        );
    });
});

async function withTempDir(callback: (dir: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'claude-mcp-logins-test-'));
    try {
        await callback(dir);
    } finally {
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

describe(lockMcpRefresh.name, () => {
    it('refuses a lock that is held until it is released', async () => {
        await withTempDir(async (dir) => {
            const release = await lockMcpRefresh({
                dirs: [dir],
                key: 'linear',
            });
            const whileHeld = await lockMcpRefresh({
                dirs: [dir],
                key: 'linear',
            });
            await release?.();
            const afterRelease = await lockMcpRefresh({
                dirs: [dir],
                key: 'linear',
            });

            assert.deepEquals(
                [
                    !!release,
                    whileHeld,
                    !!afterRelease,
                ],
                [
                    true,
                    undefined,
                    true,
                ],
            );
        });
    });
    it('takes over a lock left behind long ago', async () => {
        await withTempDir(async (dir) => {
            const lockPath = join(dir, 'mcp-refresh-linear.lock.lock');
            await mkdir(lockPath);
            const longAgo = (Date.now() - 3_600_000) / 1000;
            await utimes(lockPath, longAgo, longAgo);

            const release = await lockMcpRefresh({
                dirs: [dir],
                key: 'linear',
            });

            assert.isTrue(!!release);
        });
    });
    it('releases the folders it did lock when another folder is held', async () => {
        await withTempDir(async (dir) => {
            const freeDir = join(dir, 'free');
            const heldDir = join(dir, 'held');
            await mkdir(join(heldDir, 'mcp-refresh-linear.lock.lock'), {
                recursive: true,
            });

            const release = await lockMcpRefresh({
                dirs: [
                    freeDir,
                    heldDir,
                ],
                key: 'linear',
            });

            assert.deepEquals(
                [
                    release,
                    await readdir(freeDir),
                    await readdir(heldDir),
                ],
                [
                    undefined,
                    [],
                    ['mcp-refresh-linear.lock.lock'],
                ],
            );
        });
    });
});
