import {getMemberAccess, PaneKind, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {startPerfTrace} from 'agent-storm-util';
import {bundleSqliteWorker} from 'agent-storm-util/src/sqlite-worker.mock.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {
    createUserStore,
    openUsersDatabase,
    UserInputError,
    type UserStore,
} from './users-database.js';

async function withUserStore(
    callback: (
        store: UserStore,
        database: Awaited<ReturnType<typeof openUsersDatabase>>,
    ) => Promise<void>,
) {
    const dir = await mkdtemp(join(tmpdir(), 'users-database-'));
    const database = await openUsersDatabase({
        databasePath: join(dir, 'users.db'),
        migrationsDir: resolve(import.meta.dirname, '..', '..', 'common', 'prisma', 'migrations'),
        workerPath: await bundleSqliteWorker(dir),
    });
    try {
        await callback(createUserStore(database), database);
    } finally {
        await database.$disconnect();
        await rm(dir, {
            recursive: true,
            force: true,
        });
    }
}

const adminLogin = {
    username: 'Alice',
    password: 'correct horse',
};

describe(createUserStore.name, () => {
    it('creates the first admin once and checks logins', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            assert.deepEquals(
                {
                    loggedIn: await store.verifyLogin({
                        username: ' alice ',
                        password: adminLogin.password,
                    }),
                    wrongPassword: await store.verifyLogin({
                        ...adminLogin,
                        password: 'wrong password',
                    }),
                    unknownUser: await store.verifyLogin({
                        ...adminLogin,
                        username: 'bob',
                    }),
                },
                {
                    loggedIn: admin,
                    wrongPassword: undefined,
                    unknownUser: undefined,
                },
            );
            await assert.throws(store.createFirstAdmin(adminLogin), {
                matchConstructor: UserInputError,
            });
        });
    });

    it('keeps the last admin and frees a deleted username', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            await assert.throws(store.deactivateUser(admin.id), {
                matchConstructor: UserInputError,
            });
            await assert.throws(
                store.updateUser({
                    userId: admin.id,
                    role: UserRole.Restricted,
                }),
                {
                    matchConstructor: UserInputError,
                },
            );
            const bobLogin = {
                username: 'bob',
                password: 'bob password',
            };
            const bob = await store.createUser({
                ...bobLogin,
                role: UserRole.Restricted,
                settingsSourceUserId: admin.id,
            });
            await store.deactivateUser(bob.id);
            assert.isUndefined(await store.verifyLogin(bobLogin));
            await store.createUser({
                ...bobLogin,
                role: UserRole.Restricted,
                settingsSourceUserId: admin.id,
            });
            assert.deepEquals(
                (await store.listActiveUsers()).map((user) => user.username),
                [
                    'Alice',
                    'bob',
                ],
            );
        });
    });

    it('keeps AI prompts per account and out of login responses', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const aiPrompt = 'Only edit requested files.';
            await store.updateUser({
                userId: admin.id,
                role: admin.role,
                aiPrompt,
            });
            const member = await store.createUser({
                username: 'member',
                password: adminLogin.password,
                settingsSourceUserId: admin.id,
                role: UserRole.Restricted,
                aiPrompt: '  Ask before editing.  ',
            });
            await store.setFolderAccess({
                userId: member.id,
                folder: '/project',
                isAllowed: true,
            });
            assert.deepEquals(
                {
                    listed: (await store.listActiveUsers()).map((user) => user.aiPrompt),
                    loggedIn: await store.verifyLogin(adminLogin),
                    memberPrompt: await store.readAiPrompt(member.id),
                },
                {
                    listed: [
                        aiPrompt,
                        'Ask before editing.',
                    ],
                    loggedIn: admin,
                    memberPrompt: 'Ask before editing.',
                },
            );
            await store.updateUser({
                userId: member.id,
                role: member.role,
                aiPrompt: '  ',
            });
            assert.deepEquals(
                await Promise.all([
                    store.readAiPrompt(admin.id),
                    store.readAiPrompt(member.id),
                ]),
                [
                    aiPrompt,
                    undefined,
                ],
            );
        });
    });

    it('keeps member permissions separate from preferences and shares folder edits across screens', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const member = await store.createUser({
                username: 'member',
                password: adminLogin.password,
                settingsSourceUserId: admin.id,
                role: UserRole.Restricted,
            });
            assert.deepEquals(getMemberAccess(member)?.folders, []);
            const access = {
                folders: ['/first'],
                panes: [PaneKind.Shell],
                activities: [],
            };
            await store.updateUser({
                userId: member.id,
                role: UserRole.Restricted,
                access,
            });
            await store.setFolderAccess({
                userId: member.id,
                folder: '/second',
                isAllowed: true,
            });
            await store.setFolderAccess({
                userId: member.id,
                folder: '/first',
                isAllowed: false,
            });
            await store.writeAccountSettings({
                userId: member.id,
                savedSettings: {
                    access,
                },
            });
            const session = await store.findSessionUser({
                userId: member.id,
                readSessionStartedAt: Date.now,
            });
            assert.deepEquals(session?.user.access, {
                ...access,
                folders: ['/second'],
            });
            await assert.throws(
                store.setFolderAccess({
                    userId: admin.id,
                    folder: '/second',
                    isAllowed: false,
                }),
                {
                    matchConstructor: UserInputError,
                },
            );
            assert.isUndefined(
                getMemberAccess(
                    await store.updateUser({
                        userId: member.id,
                        role: UserRole.Admin,
                    }),
                ),
            );
        });
    });

    it('logs out logins that started before a password change', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const sessionStartedAt = Date.now() - 1000;
            const beforeChange = await store.findSessionUser({
                userId: admin.id,
                readSessionStartedAt() {
                    throw new Error('The session start time was read before a password change.');
                },
            });
            await store.setPassword({
                userId: admin.id,
                password: 'new correct horse',
            });
            assert.deepEquals(
                {
                    beforeChange: beforeChange?.user,
                    oldLogin: await store.findSessionUser({
                        userId: admin.id,
                        readSessionStartedAt() {
                            return sessionStartedAt;
                        },
                    }),
                    legacyLogin: await store.findSessionUser({
                        userId: admin.id,
                        readSessionStartedAt() {
                            return undefined;
                        },
                    }),
                    newLogin: (
                        await store.findSessionUser({
                            userId: admin.id,
                            readSessionStartedAt: Date.now,
                        })
                    )?.user,
                },
                {
                    beforeChange: admin,
                    oldLogin: undefined,
                    legacyLogin: undefined,
                    newLogin: admin,
                },
            );
        });
    });

    it("starts a new account with a copy of its creator's settings", async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const adminSettings = {
                onlyShowRecent: true,
                keyboardShortcuts: {
                    'open-settings': {
                        key: 'k',
                    },
                },
            };
            await store.writeAccountSettings({
                userId: admin.id,
                savedSettings: adminSettings,
            });
            const member = await store.createUser({
                username: 'Bob',
                password: 'battery staple',
                role: UserRole.Restricted,
                settingsSourceUserId: admin.id,
            });
            assert.deepEquals(await store.readAccountSettings(member.id), adminSettings);
        });
    });

    it('reads the session and settings revision together even with malformed settings JSON', async () => {
        await withUserStore(async (store, database) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const member = await store.createUser({
                username: 'Bob',
                password: 'battery staple',
                role: UserRole.Restricted,
                settingsSourceUserId: admin.id,
            });
            const {updatedAt} = await database.user.update({
                where: {
                    id: member.id,
                },
                data: {
                    settings: '{',
                },
                select: {
                    updatedAt: true,
                },
            });
            await startPerfTrace(async (trace) => {
                assert.deepEquals(
                    await store.findSessionUser({
                        userId: member.id,
                        readSessionStartedAt: Date.now,
                    }),
                    {
                        user: member,
                        accountSettingsRevision: updatedAt.getTime(),
                    },
                );
                assert.deepEquals(
                    trace.spans.map(({name}) => name),
                    ['sqlite SELECT User'],
                );
            });
            await assert.throws(store.readAccountSettings(member.id), {
                matchConstructor: SyntaxError,
            });
            await store.deactivateUser(member.id);
            assert.isUndefined(
                await store.findSessionUser({
                    userId: member.id,
                    readSessionStartedAt: Date.now,
                }),
            );
        });
    });

    it('logs out every login of an account when its sessions reset', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const sessionStartedAt = Date.now() - 1000;
            await store.resetSessions(admin.id);
            assert.deepEquals(
                {
                    oldLogin: await store.findSessionUser({
                        userId: admin.id,
                        readSessionStartedAt() {
                            return sessionStartedAt;
                        },
                    }),
                    newLogin: (
                        await store.findSessionUser({
                            userId: admin.id,
                            readSessionStartedAt: Date.now,
                        })
                    )?.user,
                },
                {
                    oldLogin: undefined,
                    newLogin: admin,
                },
            );
        });
    });

    it("keeps each account's settings and hides repos only when every account does", async () => {
        await withUserStore(async (store) => {
            const noAccounts = {
                oldestAdmin: await store.findOldestActiveAdmin(),
                allOnlyShowRecent: await store.doAllActiveUsersOnlyShowRecent(),
            };
            const admin = await store.createFirstAdmin(adminLogin);
            const member = await store.createUser({
                username: 'Bob',
                password: 'battery staple',
                role: UserRole.Restricted,
                settingsSourceUserId: admin.id,
            });
            await store.writeAccountSettings({
                userId: admin.id,
                savedSettings: {
                    onlyShowRecent: true,
                },
            });
            const adminOnly = {
                admin: await store.readAccountSettings(admin.id),
                member: await store.readAccountSettings(member.id),
                allOnlyShowRecent: await store.doAllActiveUsersOnlyShowRecent(),
            };
            await store.writeAccountSettings({
                userId: member.id,
                savedSettings: {
                    onlyShowRecent: true,
                },
            });
            const allOnlyShowRecent = await store.doAllActiveUsersOnlyShowRecent();
            await store.writeAccountSettings({
                userId: member.id,
                savedSettings: {},
            });
            await store.deactivateUser(member.id);

            assert.deepEquals(
                {
                    noAccounts,
                    oldestAdmin: await store.findOldestActiveAdmin(),
                    adminOnly,
                    allOnlyShowRecent,
                    onlyShowRecentAfterDeactivation: await store.doAllActiveUsersOnlyShowRecent(),
                },
                {
                    noAccounts: {
                        oldestAdmin: undefined,
                        allOnlyShowRecent: false,
                    },
                    oldestAdmin: admin,
                    adminOnly: {
                        admin: {
                            onlyShowRecent: true,
                        },
                        member: {},
                        allOnlyShowRecent: false,
                    },
                    allOnlyShowRecent: true,
                    onlyShowRecentAfterDeactivation: true,
                },
            );
        });
    });
});
