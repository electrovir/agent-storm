import {userAccessShape, UserRole, type PublicUser, type UserSettings} from '@agent-storm/common';
import {Prisma, PrismaClient} from '@agent-storm/common/src/generated/client.js';
import {assertWrap, check} from '@augment-vir/assert';
import {
    awaitedForEach,
    omitObjectKeys,
    randomString,
    type MaybePromise,
    type UnknownObject,
} from '@augment-vir/common';
import {applySqliteMigrationsInWorker, createSqliteWorkerAdapter} from 'agent-storm-util';
import {doesPasswordMatchHash, hashPassword} from 'auth-vir';
import {getNowInUtcTimezone, toJsDate} from 'date-vir';
import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {checkValidShape, parseJsonWithShape} from 'object-shape-tester';
import {sqliteWorkerPath, usersDatabasePath, usersMigrationsDir} from './file-paths.js';
import {unknownObjectShape} from './unknown-object-shape.js';

const publicUserSelect = {
    id: true,
    username: true,
    role: true,
    access: true,
} as const;

function toPublicUser({
    access,
    ...user
}: Readonly<Prisma.UserGetPayload<{select: typeof publicUserSelect}>>): PublicUser {
    return access && user.role === UserRole.Restricted
        ? {
              ...user,
              access: parseJsonWithShape(access, userAccessShape),
          }
        : user;
}

const minPasswordLength = 8;

/** Usernames compare case-insensitively, so `Alice` and `alice` can't both exist. */
export function normalizeUsername(username: string) {
    return username.trim().normalize('NFKC').toLowerCase();
}

/** Thrown for a request the store rejects, with a message the user can act on. */
export class UserInputError extends Error {
    public override readonly name = 'UserInputError';
}

function parseSavedSettings(json: string) {
    const parsed: unknown = JSON.parse(json);
    return checkValidShape(parsed, unknownObjectShape) ? parsed : {};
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
    await applySqliteMigrationsInWorker({
        databasePath,
        migrationsDir,
        workerPath,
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

    async function readActiveAccount<const SelectedFields extends Readonly<Prisma.UserSelect>>(
        userId: PublicUser['id'],
        select: SelectedFields,
    ) {
        const user = await database.user.findUnique({
            where: {
                id: userId,
                deactivatedAt: null,
            },
            select,
        });
        if (!user) {
            throw new UserInputError('That account no longer exists.');
        }
        return user;
    }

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
        accountSettingsJson,
        ...settings
    }: Readonly<
        UserSettings & {
            username: string;
            password: string;
            /** The account's own settings, as the `settings` column holds them. */
            accountSettingsJson?: string | undefined;
        }
    >): Promise<PublicUser> {
        const trimmedUsername = username.trim();
        if (!trimmedUsername) {
            throw new UserInputError('Enter a username.');
        }
        assertValidPassword(password);
        const normalizedUsername = normalizeUsername(trimmedUsername);
        await assertUsernameIsFree(normalizedUsername);
        return toPublicUser(
            await database.user.create({
                data: {
                    username: trimmedUsername,
                    normalizedUsername,
                    password: await hashPassword(password),
                    role: settings.role,
                    aiPrompt: settings.aiPrompt?.trim() || null,
                    access:
                        settings.access && settings.role === UserRole.Restricted
                            ? JSON.stringify(settings.access)
                            : null,
                    settings: accountSettingsJson || '{}',
                },
                select: publicUserSelect,
            }),
        );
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
        const user = await database.user.findFirst({
            where: {
                id: userId,
                deactivatedAt: null,
            },
            select: publicUserSelect,
        });
        return user ? toPublicUser(user) : undefined;
    }

    /** The first admin account made that is still active, which inherits ownerless records. */
    async function findOldestActiveAdmin(): Promise<PublicUser | undefined> {
        const user = await database.user.findFirst({
            where: {
                deactivatedAt: null,
                role: UserRole.Admin,
            },
            orderBy: {
                createdAt: 'asc',
            },
            select: publicUserSelect,
        });
        return user ? toPublicUser(user) : undefined;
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
        /** Ends every login the account has, on every device. */
        async resetSessions(userId: PublicUser['id']) {
            await database.user.update({
                where: {
                    id: userId,
                },
                data: {
                    sessionsResetAt: toJsDate(getNowInUtcTimezone()),
                },
                select: {
                    id: true,
                },
            });
        },
        findOldestActiveAdmin,
        /**
         * The active account that owns a record: `ownerUserId`'s, or, for an ownerless record, the
         * oldest active admin's. Undefined when the owner no longer exists.
         */
        async findOwner(ownerUserId: string | undefined) {
            return ownerUserId
                ? await findActiveUser(ownerUserId satisfies string as PublicUser['id'])
                : await findOldestActiveAdmin();
        },
        /** The settings the account set for itself, without defaults. */
        async readAccountSettings(userId: PublicUser['id']) {
            const user = await readActiveAccount(userId, {
                settings: true,
            });
            return parseSavedSettings(user.settings);
        },
        async readAccountSettingsRevision(userId: PublicUser['id']) {
            const user = await readActiveAccount(userId, {
                updatedAt: true,
            });
            return user.updatedAt.getTime();
        },
        async writeAccountSettings({
            userId,
            savedSettings,
        }: Readonly<{
            userId: PublicUser['id'];
            savedSettings: Readonly<UnknownObject>;
        }>) {
            await database.user.update({
                where: {
                    id: userId,
                },
                data: {
                    settings: JSON.stringify(savedSettings),
                },
                select: {
                    id: true,
                },
            });
        },
        /** Whether there are accounts and every one of them hides inactive repos. */
        async doAllActiveUsersOnlyShowRecent() {
            const users = await database.user.findMany({
                where: {
                    deactivatedAt: null,
                },
                select: {
                    settings: true,
                },
            });
            return (
                !!users.length &&
                users.every((user) => parseSavedSettings(user.settings).onlyShowRecent === true)
            );
        },
        /** The active user a login belongs to, unless their password changed after it started. */
        async findSessionUser({
            userId,
            readSessionStartedAt,
        }: Readonly<{
            userId: PublicUser['id'];
            /**
             * Reads the start time in Unix milliseconds when the account has had its sessions
             * reset.
             */
            readSessionStartedAt: () => MaybePromise<number | undefined>;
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
                (user.sessionsResetAt &&
                    ((await readSessionStartedAt()) ?? 0) < user.sessionsResetAt.getTime())
            ) {
                return undefined;
            }
            return toPublicUser(
                omitObjectKeys(user, [
                    'sessionsResetAt',
                ]),
            );
        },
        async readAiPrompt(userId: PublicUser['id']) {
            const user = await readActiveAccount(userId, {
                aiPrompt: true,
            });
            return user.aiPrompt || undefined;
        },
        async listActiveUsers() {
            return (
                await database.user.findMany({
                    where: {
                        deactivatedAt: null,
                    },
                    orderBy: {
                        createdAt: 'asc',
                    },
                    select: {
                        ...publicUserSelect,
                        aiPrompt: true,
                    },
                })
            ).map(({aiPrompt, ...user}) => {
                return {
                    ...toPublicUser(user),
                    aiPrompt: aiPrompt || '',
                };
            });
        },
        /** Creates an account that starts with a copy of `settingsSourceUserId`'s own settings. */
        async createUser({
            settingsSourceUserId,
            ...params
        }: Readonly<
            UserSettings & {
                username: string;
                password: string;
                settingsSourceUserId: PublicUser['id'];
            }
        >) {
            const source = await database.user.findFirst({
                where: {
                    id: settingsSourceUserId,
                    deactivatedAt: null,
                },
                select: {
                    settings: true,
                },
            });
            return await insertUser({
                ...params,
                accountSettingsJson: source?.settings,
            });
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
            return toPublicUser(
                omitObjectKeys(user, [
                    'password',
                ]),
            );
        },
        async setFolderAccess({
            userId,
            folder,
            isAllowed,
        }: Readonly<{
            userId: PublicUser['id'];
            folder: string;
            isAllowed: boolean;
        }>) {
            const current = await readActiveAccount(userId, publicUserSelect);
            const user = toPublicUser(current);
            if (user.role === UserRole.Admin) {
                throw new UserInputError('Admins always have access to every folder.');
            }
            const folders = user.access?.folders.filter((path) => path !== folder) || [];
            return toPublicUser(
                await database.user.update({
                    where: {
                        id: userId,
                        role: UserRole.Restricted,
                        deactivatedAt: null,
                        access: current.access,
                    },
                    data: {
                        access: JSON.stringify({
                            ...user.access,
                            folders: isAllowed
                                ? [
                                      ...folders,
                                      folder,
                                  ]
                                : folders,
                        }),
                    },
                    select: publicUserSelect,
                }),
            );
        },
        /**
         * Renames the activities restricted members are limited to as `renameActivity` returns
         * them, for a plugin whose id changed.
         */
        async renameAccessActivities(renameActivity: (activityId: string) => string) {
            const users = await database.user.findMany({
                where: {
                    access: {
                        not: null,
                    },
                },
                select: {
                    id: true,
                    access: true,
                },
            });
            await awaitedForEach(users, async (user) => {
                const access = parseJsonWithShape(
                    assertWrap.isDefined(user.access),
                    userAccessShape,
                );
                const activities = access.activities?.map(renameActivity);
                if (check.deepEquals(activities, access.activities)) {
                    return;
                }
                await database.user.update({
                    where: {
                        id: user.id,
                    },
                    data: {
                        access: JSON.stringify({
                            ...access,
                            activities,
                        }),
                    },
                    select: {
                        id: true,
                    },
                });
            });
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
                return toPublicUser(
                    await database.user.update({
                        where: {
                            id: userId,
                        },
                        data: {
                            role: settings.role,
                            aiPrompt:
                                settings.aiPrompt == undefined
                                    ? Prisma.skip
                                    : settings.aiPrompt.trim() || null,
                            access:
                                settings.role === UserRole.Admin
                                    ? null
                                    : settings.access
                                      ? JSON.stringify(settings.access)
                                      : Prisma.skip,
                        },
                        select: publicUserSelect,
                    }),
                );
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

/** Points {@link getUserStore} at `store`, such as one tests opened on a temp database. */
export function setUserStore(store: Readonly<UserStore>) {
    userStoreState.store = Promise.resolve(store);
}

/** The server's own user store, opened on first use. */
export function getUserStore() {
    userStoreState.store ||= openUsersDatabase()
        .then(createUserStore)
        .catch((error: unknown) => {
            /** Lets the next request try again instead of failing forever. */
            userStoreState.store = undefined;
            throw error;
        });
    return userStoreState.store;
}
