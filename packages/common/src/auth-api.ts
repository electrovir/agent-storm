import {type SelectFrom} from '@augment-vir/common';
import {defineEndpoint, HttpMethod, HttpStatus} from '@rest-vir/api';
import {type CsrfHeaderNameOption} from 'auth-vir';
import {defineShape, enumShape, optionalShape, pickShape, unionShape} from 'object-shape-tester';
import {UserRole} from './generated/enums.js';
import {UserIdShape, UserShape} from './generated/shapes.gen.js';

/** How the server and the browser name auth-vir's CSRF header. */
export const authCsrfOption = {
    csrfHeaderPrefix: 'agent-storm',
} as const satisfies CsrfHeaderNameOption;

/** A user account as the browser sees it: everything but the password hash and timestamps. */
export const publicUserShape = pickShape(UserShape, {
    id: true,
    username: true,
    role: true,
});

export type PublicUser = typeof publicUserShape.runtimeType;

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
    /** Missing sends it to admins, as they own ownerless records. */
    ownerUserId: optionalShape('', {
        alsoUndefined: true,
    }),
});

export type OwnerAudience = Readonly<typeof ownerAudienceShape.runtimeType>;

/** Whether `user` gets data sent to `audience`. Everyone does when there's no audience. */
export function isInAudience({
    audience,
    user,
}: Readonly<{
    audience: OwnerAudience | undefined;
    user: Readonly<SelectFrom<PublicUser, {id: true; role: true}>>;
}>) {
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

export const usersEndpoint = defineEndpoint({
    path: '/users',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        users: [
                            publicUserShape,
                        ],
                    }),
                },
            },
        },
    },
});

const userSettingsFields = {
    role: enumShape(UserRole),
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
