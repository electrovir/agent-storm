import {UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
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

async function withUserStore(callback: (store: UserStore) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'users-database-'));
    const database = await openUsersDatabase({
        databasePath: join(dir, 'users.db'),
        migrationsDir: resolve(import.meta.dirname, '..', '..', 'common', 'prisma', 'migrations'),
        workerPath: await bundleSqliteWorker(dir),
    });
    try {
        await callback(createUserStore(database));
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
            });
            await store.deactivateUser(bob.id);
            assert.isUndefined(await store.verifyLogin(bobLogin));
            await store.createUser({
                ...bobLogin,
                role: UserRole.Restricted,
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

    it('logs out logins that started before a password change', async () => {
        await withUserStore(async (store) => {
            const admin = await store.createFirstAdmin(adminLogin);
            const sessionStartedAt = Date.now() - 1000;
            const beforeChange = await store.findSessionUser({
                userId: admin.id,
                sessionStartedAt,
            });
            await store.setPassword({
                userId: admin.id,
                password: 'new correct horse',
            });
            assert.deepEquals(
                {
                    beforeChange,
                    oldLogin: await store.findSessionUser({
                        userId: admin.id,
                        sessionStartedAt,
                    }),
                    newLogin: await store.findSessionUser({
                        userId: admin.id,
                        sessionStartedAt: Date.now(),
                    }),
                },
                {
                    beforeChange: admin,
                    oldLogin: undefined,
                    newLogin: admin,
                },
            );
        });
    });

    it("keeps each account's Hide Inactive and hides repos only when every account does", async () => {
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
            });
            await store.setOnlyShowRecent({
                userId: admin.id,
                onlyShowRecent: true,
            });
            const adminOnly = {
                admin: (await store.readOnlyShowRecent(admin.id)).onlyShowRecent,
                member: (await store.readOnlyShowRecent(member.id)).onlyShowRecent,
                allOnlyShowRecent: await store.doAllActiveUsersOnlyShowRecent(),
            };
            await store.setOnlyShowRecent({
                userId: member.id,
                onlyShowRecent: true,
            });
            const allOnlyShowRecent = await store.doAllActiveUsersOnlyShowRecent();
            await store.setOnlyShowRecent({
                userId: member.id,
                onlyShowRecent: false,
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
                        admin: true,
                        member: false,
                        allOnlyShowRecent: false,
                    },
                    allOnlyShowRecent: true,
                    onlyShowRecentAfterDeactivation: true,
                },
            );
        });
    });
});
