import {type PublicUser, UserRole, type UserSettings} from '@agent-storm/common';
import {PrismaClient} from '@agent-storm/common/src/generated/client.js';
import {omitObjectKeys, randomString} from '@augment-vir/common';
import {applySqliteMigrations, createSqliteWorkerAdapter} from 'agent-storm-util';
import {doesPasswordMatchHash, hashPassword} from 'auth-vir';
import {getNowInUtcTimezone, toJsDate} from 'date-vir';
import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {sqliteWorkerPath, usersDatabasePath, usersMigrationsDir} from './file-paths.js';

const publicUserSelect = {
    id: true,
    username: true,
    role: true,
} as const;

const minPasswordLength = 8;

/** Usernames compare case-insensitively, so `Alice` and `alice` can't both exist. */
export function normalizeUsername(username: string) {
    return username.trim().normalize('NFKC').toLowerCase();
}

/** Thrown for a request the store rejects, with a message the user can act on. */
export class UserInputError extends Error {
    public override readonly name = 'UserInputError';
}

function assertValidPassword(password: string) {
    if (password.length < minPasswordLength) {
        throw new UserInputError(`Passwords must be at least ${minPasswordLength} characters.`);
    }
}

/**
 * Opens the users database, first applying its migrations. Its queries run in the bundled SQLite
 * worker.
 */
export async function openUsersDatabase({
    databasePath = usersDatabasePath,
    migrationsDir = usersMigrationsDir,
    workerPath = sqliteWorkerPath,
}: Readonly<{
    /** Tests point these at a temp folder, the package's own migrations, and a worker they bundle. */
    databasePath?: string | undefined;
    migrationsDir?: string | undefined;
    workerPath?: string | undefined;
}> = {}) {
    await mkdir(dirname(databasePath), {
        recursive: true,
    });
    await applySqliteMigrations({
        databasePath,
        migrationsDir,
    });
    return new PrismaClient({
        adapter: createSqliteWorkerAdapter({
            databasePath,
            workerPath,
        }),
    });
}

/** Every user account operation. Deleted accounts stay in the table, deactivated. */
export function createUserStore(database: Readonly<PrismaClient>) {
    /**
     * Compared against when a login names no account, so a wrong username takes as long as a wrong
     * password and can't reveal which usernames exist.
     */
    const dummyHash = hashPassword(randomString(32));

    async function countActiveAdmins() {
        return await database.user.count({
            where: {
                deactivatedAt: null,
                role: UserRole.Admin,
            },
        });
    }

    async function assertUsernameIsFree(normalizedUsername: string) {
        const existing = await database.user.findFirst({
            where: {
                normalizedUsername,
                deactivatedAt: null,
            },
            select: {
                id: true,
            },
        });
        if (existing) {
            throw new UserInputError('That username is taken.');
        }
    }

    async function insertUser({
        username,
        password,
        ...settings
    }: Readonly<
        UserSettings & {
            username: string;
            password: string;
        }
    >): Promise<PublicUser> {
        const trimmedUsername = username.trim();
        if (!trimmedUsername) {
            throw new UserInputError('Enter a username.');
        }
        assertValidPassword(password);
        const normalizedUsername = normalizeUsername(trimmedUsername);
        await assertUsernameIsFree(normalizedUsername);
        return await database.user.create({
            data: {
                username: trimmedUsername,
                normalizedUsername,
                password: await hashPassword(password),
                role: settings.role,
            },
            select: publicUserSelect,
        });
    }

    async function findPasswordHash(userId: PublicUser['id']) {
        const user = await database.user.findFirst({
            where: {
                id: userId,
                deactivatedAt: null,
            },
            select: {
                password: true,
            },
        });
        if (!user) {
            throw new UserInputError('That account no longer exists.');
        }
        return user.password;
    }

    async function hasActiveUsers() {
        return !!(await database.user.count({
            where: {
                deactivatedAt: null,
            },
        }));
    }

    async function findActiveUser(userId: PublicUser['id']): Promise<PublicUser | undefined> {
        return (
            (await database.user.findFirst({
                where: {
                    id: userId,
                    deactivatedAt: null,
                },
                select: publicUserSelect,
            })) || undefined
        );
    }

    async function setPassword({
        userId,
        password,
    }: Readonly<{
        userId: PublicUser['id'];
        password: string;
    }>) {
        assertValidPassword(password);
        await findPasswordHash(userId);
        await database.user.update({
            where: {
                id: userId,
            },
            data: {
                password: await hashPassword(password),
                sessionsResetAt: toJsDate(getNowInUtcTimezone()),
            },
            select: {
                id: true,
            },
        });
    }

    return {
        hasActiveUsers,
        findActiveUser,
        setPassword,
        /** The first admin account made that is still active, which inherits ownerless records. */
        async findOldestActiveAdmin(): Promise<PublicUser | undefined> {
            return (
                (await database.user.findFirst({
                    where: {
                        deactivatedAt: null,
                        role: UserRole.Admin,
                    },
                    orderBy: {
                        createdAt: 'asc',
                    },
                    select: publicUserSelect,
                })) || undefined
            );
        },
        /** The account's Hide Inactive toggle, and when its row last changed in Unix milliseconds. */
        async readOnlyShowRecent(userId: PublicUser['id']) {
            const user = await database.user.findFirst({
                where: {
                    id: userId,
                    deactivatedAt: null,
                },
                select: {
                    onlyShowRecent: true,
                    updatedAt: true,
                },
            });
            if (!user) {
                throw new UserInputError('That account no longer exists.');
            }
            return {
                onlyShowRecent: user.onlyShowRecent,
                updatedAtMs: user.updatedAt.getTime(),
            };
        },
        async setOnlyShowRecent({
            userId,
            onlyShowRecent,
        }: Readonly<{
            userId: PublicUser['id'];
            onlyShowRecent: boolean;
        }>) {
            await database.user.update({
                where: {
                    id: userId,
                },
                data: {
                    onlyShowRecent,
                },
                select: {
                    id: true,
                },
            });
        },
        /** Whether there are accounts and every one of them hides inactive repos. */
        async doAllActiveUsersOnlyShowRecent() {
            const [
                activeCount,
                showingAllCount,
            ] = await Promise.all([
                database.user.count({
                    where: {
                        deactivatedAt: null,
                    },
                }),
                database.user.count({
                    where: {
                        deactivatedAt: null,
                        onlyShowRecent: false,
                    },
                }),
            ]);
            return activeCount > 0 && !showingAllCount;
        },
        /** The active user a login belongs to, unless their password changed after it started. */
        async findSessionUser({
            userId,
            sessionStartedAt,
        }: Readonly<{
            userId: PublicUser['id'];
            /** Unix milliseconds. */
            sessionStartedAt: number | undefined;
        }>): Promise<PublicUser | undefined> {
            const user = await database.user.findFirst({
                where: {
                    id: userId,
                    deactivatedAt: null,
                },
                select: {
                    ...publicUserSelect,
                    sessionsResetAt: true,
                },
            });
            if (
                !user ||
                (user.sessionsResetAt && (sessionStartedAt ?? 0) < user.sessionsResetAt.getTime())
            ) {
                return undefined;
            }
            return omitObjectKeys(user, [
                'sessionsResetAt',
            ]);
        },
        async listActiveUsers(): Promise<PublicUser[]> {
            return await database.user.findMany({
                where: {
                    deactivatedAt: null,
                },
                orderBy: {
                    createdAt: 'asc',
                },
                select: publicUserSelect,
            });
        },
        async createUser(
            params: Readonly<
                UserSettings & {
                    username: string;
                    password: string;
                }
            >,
        ) {
            return await insertUser(params);
        },
        /** Creates the first account, an admin. Fails once any account exists. */
        async createFirstAdmin({
            username,
            password,
        }: Readonly<{
            username: string;
            password: string;
        }>) {
            if (await hasActiveUsers()) {
                throw new UserInputError('An account already exists. Log in instead.');
            }
            return await insertUser({
                username,
                password,
                role: UserRole.Admin,
            });
        },
        /** The account the username and password belong to, if they match an active one. */
        async verifyLogin({
            username,
            password,
        }: Readonly<{
            username: string;
            password: string;
        }>): Promise<PublicUser | undefined> {
            const user = await database.user.findFirst({
                where: {
                    normalizedUsername: normalizeUsername(username),
                    deactivatedAt: null,
                },
                select: {
                    ...publicUserSelect,
                    password: true,
                },
            });
            const isMatch = await doesPasswordMatchHash({
                password,
                hash: user?.password || (await dummyHash),
            });
            if (!user || !isMatch) {
                return undefined;
            }
            return omitObjectKeys(user, [
                'password',
            ]);
        },
        async updateUser({
            userId,
            ...settings
        }: Readonly<
            UserSettings & {
                userId: PublicUser['id'];
            }
        >) {
            const current = await findActiveUser(userId);
            if (!current) {
                throw new UserInputError('That account no longer exists.');
            } else if (
                current.role === UserRole.Admin &&
                settings.role !== UserRole.Admin &&
                (await countActiveAdmins()) <= 1
            ) {
                throw new UserInputError('The last admin account must stay an admin.');
            } else {
                return await database.user.update({
                    where: {
                        id: userId,
                    },
                    data: {
                        role: settings.role,
                    },
                    select: publicUserSelect,
                });
            }
        },
        async changeOwnPassword({
            userId,
            currentPassword,
            newPassword,
        }: Readonly<{
            userId: PublicUser['id'];
            currentPassword: string;
            newPassword: string;
        }>) {
            if (
                !(await doesPasswordMatchHash({
                    password: currentPassword,
                    hash: await findPasswordHash(userId),
                }))
            ) {
                throw new UserInputError('The current password is wrong.');
            }
            await setPassword({
                userId,
                password: newPassword,
            });
        },
        async deactivateUser(userId: PublicUser['id']) {
            const current = await findActiveUser(userId);
            if (!current) {
                throw new UserInputError('That account no longer exists.');
            } else if (current.role === UserRole.Admin && (await countActiveAdmins()) <= 1) {
                throw new UserInputError('The last admin account cannot be deleted.');
            }
            await database.user.update({
                where: {
                    id: userId,
                },
                data: {
                    deactivatedAt: toJsDate(getNowInUtcTimezone()),
                },
                select: {
                    id: true,
                },
            });
        },
    };
}

export type UserStore = ReturnType<typeof createUserStore>;

const userStoreState: {
    store: Promise<UserStore> | undefined;
} = {
    store: undefined,
};

/** The server's own user store, opened on first use. */
export async function getUserStore() {
    userStoreState.store ||= openUsersDatabase().then(createUserStore);
    try {
        return await userStoreState.store;
    } catch (error) {
        /** Lets the next request try again instead of failing forever. */
        userStoreState.store = undefined;
        throw error;
    }
}
