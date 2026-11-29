import {UserRole} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findRouteAccess, isRouteAllowed} from './access.js';

const member = {
    role: UserRole.Restricted,
};

const admin = {
    role: UserRole.Admin,
};

function listAllowedRoutes(user: Readonly<{role: UserRole}> | undefined) {
    return [
        '/auth/login',
        '/folders',
        '/plugins/call',
        '/pty',
        '/users',
        '/users/create',
    ].filter((path) => {
        return isRouteAllowed({
            access: assertWrap.isDefined(findRouteAccess(path)),
            user,
        });
    });
}

describe(isRouteAllowed.name, () => {
    it('keeps only user management from members and everything but auth from logged-out requests', () => {
        assert.deepEquals(
            {
                loggedOut: listAllowedRoutes(undefined),
                member: listAllowedRoutes(member),
                admin: listAllowedRoutes(admin),
            },
            {
                loggedOut: [
                    '/auth/login',
                ],
                member: [
                    '/auth/login',
                    '/folders',
                    '/plugins/call',
                    '/pty',
                ],
                admin: [
                    '/auth/login',
                    '/folders',
                    '/plugins/call',
                    '/pty',
                    '/users',
                    '/users/create',
                ],
            },
        );
    });
});

describe(findRouteAccess.name, () => {
    it('finds no access for a route the API does not define', () => {
        assert.isUndefined(findRouteAccess('/not-a-route'));
    });
});
