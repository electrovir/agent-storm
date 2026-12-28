import {assertWrap} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {defineEndpoint, HttpMethod, HttpStatus} from '@rest-vir/api';
import {type CsrfHeaderNameOption} from 'auth-vir';
import {defineShape, enumShape, optionalShape, unionShape} from 'object-shape-tester';
import {allowedThreadOrigins, ThreadOrigin} from './build-threads.js';
import {UserRole} from './generated/enums.js';
import {UserIdShape} from './generated/shapes.gen.js';
import {canAccessActivity, canAccessFolder} from './member-access.js';

/** How the server and the browser name auth-vir's CSRF header. */
export const authCsrfOption = {
    csrfHeaderPrefix: 'agent-storm',
} as const satisfies CsrfHeaderNameOption;

export const userAccessShape = defineShape({
    folders: [''],
    /** An omitted list allows all contributions of this kind. */
    panes: optionalShape([''], {
        alsoUndefined: true,
    }),
    activities: optionalShape([''], {
        alsoUndefined: true,
    }),
});

export type UserAccess = typeof userAccessShape.runtimeType;

const userAccessFields = {
    role: enumShape(UserRole),
    access: optionalShape(userAccessShape, {
        alsoUndefined: true,
    }),
};

const publicUserFields = {
    id: UserIdShape,
    username: '',
    ...userAccessFields,
};

export const publicUserShape = defineShape(publicUserFields);

export type PublicUser = typeof publicUserShape.runtimeType;

export function getMemberAccess(
    user: Readonly<SelectFrom<PublicUser, {role: true; access: true}>> | undefined,
): UserAccess | undefined {
    return user?.role === UserRole.Restricted
        ? user.access || {
              folders: [],
          }
        : undefined;
}

/**
 * Whether `user` sees a tab, Build thread, or other record that `ownerUserId` started. Records with
 * no owner, made before accounts existed or by the server's own work (such as watch mode), belong
 * to admins.
 */
export function isOwnedByUser({
    ownerUserId,
    user,
}: Readonly<{
    /** A string rather than a user id for stores outside the users database, such as a plugin's. */
    ownerUserId: string | undefined;
    user: Readonly<SelectFrom<PublicUser, {id: true; role: true}>>;
}>) {
    return ownerUserId ? ownerUserId === user.id : user.role === UserRole.Admin;
}

/** The account that data about one of its records goes to, such as a Build thread's events. */
export const ownerAudienceShape = defineShape({
    /** Restricted members only get data from origins their activities and panes allow. */
    threadOrigin: optionalShape(enumShape(ThreadOrigin), {
        alsoUndefined: true,
    }),
    /** Restricted members only get data from folders in their access. */
    repoPath: optionalShape('', {
        alsoUndefined: true,
    }),
    /** Missing sends it to admins, as they own ownerless records. */
    ownerUserId: optionalShape('', {
        alsoUndefined: true,
    }),
});

export type OwnerAudience = Readonly<typeof ownerAudienceShape.runtimeType>;

/**
 * Builds an {@link OwnerAudience} from a stored record, whose `origin` is a bare string and whose
 * empty owner means none.
 */
export function toOwnerAudience({
    ownerUserId,
    repoPath,
    origin,
}: Readonly<{
    ownerUserId: string | null | undefined;
    repoPath: string;
    origin: string;
}>) {
    return {
        ownerUserId: ownerUserId || undefined,
        repoPath,
        threadOrigin: assertWrap.isEnumValue(origin, ThreadOrigin),
    } satisfies OwnerAudience;
}

/**
 * Whether `user` gets data sent to `audience`. A restricted member is first filtered by the
 * audience's thread origin, then by `repoPath` and `activity` (even when there is no audience),
 * against their access. Past that, everyone gets data with no audience, and otherwise only its
 * owner does (see {@link isOwnedByUser}).
 *
 * `repoPath` defaults to the audience's. `activity` is the id of the activity the data belongs to.
 */
export function isInAudience({
    audience,
    user,
    repoPath = audience?.repoPath,
    activity,
}: Readonly<{
    repoPath?: string | undefined;
    activity?: string | undefined;
    audience: OwnerAudience | undefined;
    user: Readonly<SelectFrom<PublicUser, {id: true; role: true; access: true}>>;
}>) {
    const access = getMemberAccess(user);
    if (
        (audience?.threadOrigin &&
            access &&
            !allowedThreadOrigins(access).includes(audience.threadOrigin)) ||
        (repoPath &&
            !canAccessFolder({
                access,
                repoPath,
            })) ||
        (activity &&
            !canAccessActivity({
                access,
                activityId: activity,
            }))
    ) {
        return false;
    }
    return (
        !audience ||
        isOwnedByUser({
            ownerUserId: audience.ownerUserId,
            user,
        })
    );
}

const authErrorShape = defineShape({
    errorMessage: '',
});

const userOrErrorShape = unionShape(
    defineShape({
        user: publicUserShape,
    }),
    authErrorShape,
);

const okOrErrorShape = unionShape(
    defineShape({
        ok: true,
    }),
    authErrorShape,
);

/** Whether any account exists yet, and who the request's login cookie belongs to. */
export const authStatusEndpoint = defineEndpoint({
    path: '/auth/status',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        hasUsers: false,
                        /** Missing from the JSON when nobody is logged in. */
                        user: optionalShape(publicUserShape, {
                            alsoUndefined: true,
                        }),
                    }),
                },
            },
        },
    },
});

/**
 * Creates the first admin account and logs it in. Only works while no account exists, and needs the
 * setup code: the auth secret the server printed before accounts existed.
 */
export const authSetupEndpoint = defineEndpoint({
    path: '/auth/setup',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                setupCode: '',
                username: '',
                password: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: userOrErrorShape,
                },
            },
        },
    },
});

export const authLoginEndpoint = defineEndpoint({
    path: '/auth/login',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                username: '',
                password: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: userOrErrorShape,
                },
            },
        },
    },
});

export const authLogoutEndpoint = defineEndpoint({
    path: '/auth/logout',
    requests: {
        [HttpMethod.Post]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        ok: true,
                    }),
                },
            },
        },
    },
});

/** Changes the logged-in user's own password. */
export const changePasswordEndpoint = defineEndpoint({
    path: '/auth/password',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                currentPassword: '',
                newPassword: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okOrErrorShape,
                },
            },
        },
    },
});

const managedUserShape = defineShape({
    ...publicUserFields,
    aiPrompt: '',
});

export type ManagedUser = typeof managedUserShape.runtimeType;

export const usersEndpoint = defineEndpoint({
    path: '/users',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        users: [
                            managedUserShape,
                        ],
                    }),
                },
            },
        },
    },
});

const userSettingsFields = {
    ...userAccessFields,
    aiPrompt: optionalShape('', {
        alsoUndefined: true,
    }),
};

/** The account settings an admin chooses. */
export const userSettingsShape = defineShape(userSettingsFields);

export type UserSettings = typeof userSettingsShape.runtimeType;

export const createUserEndpoint = defineEndpoint({
    path: '/users/create',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                ...userSettingsFields,
                username: '',
                password: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: userOrErrorShape,
                },
            },
        },
    },
});

export const updateUserEndpoint = defineEndpoint({
    path: '/users/update',
    requests: {
        [HttpMethod.Patch]: {
            requestData: defineShape({
                userId: UserIdShape,
                folder: '',
                isAllowed: false,
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: userOrErrorShape,
                },
            },
        },
        [HttpMethod.Post]: {
            requestData: defineShape({
                ...userSettingsFields,
                userId: UserIdShape,
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: userOrErrorShape,
                },
            },
        },
    },
});

/** Sets another account's password, for when its owner forgot it. */
export const resetUserPasswordEndpoint = defineEndpoint({
    path: '/users/password',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                userId: UserIdShape,
                password: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okOrErrorShape,
                },
            },
        },
    },
});

/** Deactivates the account, which logs it out everywhere on its next request. */
export const deleteUserEndpoint = defineEndpoint({
    path: '/users/delete',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                userId: UserIdShape,
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okOrErrorShape,
                },
            },
        },
    },
});
