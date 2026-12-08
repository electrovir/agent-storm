import {agentStormService, UserRole} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {getObjectTypedKeys, getObjectTypedValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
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
        '/daemon/restart',
        '/users',
        '/users/create',
    ].filter((path) => {
        return isRouteAllowed({
            access: assertWrap.isDefined(
                findRouteAccess({
                    path,
                    method: HttpMethod.Post,
                }),
            ),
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
                    '/daemon/restart',
                    '/users',
                    '/users/create',
                ],
            },
        );
    });
});

describe(findRouteAccess.name, () => {
    it('finds no access for a route the API does not define', () => {
        assert.isUndefined(
            findRouteAccess({
                path: '/not-a-route',
                method: HttpMethod.Get,
            }),
        );
    });
    it('finds access for every method each endpoint defines and for opening each WebSocket', () => {
        assert.deepEquals(
            [
                ...getObjectTypedValues(agentStormService.endpoints).flatMap((endpoint) => {
                    return getObjectTypedKeys(endpoint.requests).map((method) => {
                        return {
                            path: endpoint.path,
                            method,
                        };
                    });
                }),
                ...getObjectTypedValues(agentStormService.webSockets).map((webSocket) => {
                    return {
                        path: webSocket.path,
                        method: HttpMethod.Get,
                    };
                }),
            ].filter((route) => !findRouteAccess(route)),
            [],
        );
    });
    it("lets members write only their own account's settings", () => {
        assert.deepEquals(
            [
                HttpMethod.Get,
                HttpMethod.Put,
                HttpMethod.Patch,
            ].map((method) => {
                return isRouteAllowed({
                    access: assertWrap.isDefined(
                        findRouteAccess({
                            path: '/settings',
                            method,
                        }),
                    ),
                    user: member,
                });
            }),
            [
                true,
                false,
                true,
            ],
        );
    });
    it('ignores keys inherited from the route table prototype', () => {
        assert.isUndefined(
            findRouteAccess({
                path: 'constructor',
                method: HttpMethod.Get,
            }),
        );
    });
});
