import {agentStormService, getMemberAccess, PaneKind, UserRole} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {getObjectTypedKeys, getObjectTypedValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {HttpMethod} from '@rest-vir/api';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {findRouteAccess, isRequestAllowed, isRouteAllowed} from './access.js';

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

describe(isRequestAllowed.name, () => {
    const shared = {
        ...member,
        access: {
            folders: ['/repo'],
            panes: [],
        },
    };
    const knownFolders: Readonly<Record<string, string>> = {
        '/repo': '/repo',
        '/repo/worktree': '/repo',
        '/repo-other': '/repo-other',
    };
    function allowed(user: Parameters<typeof getMemberAccess>[0], data: unknown) {
        return isRequestAllowed({
            access: getMemberAccess(user),
            data,
            findFolderRepoPath(folder) {
                return Object.hasOwn(knownFolders, folder) ? knownFolders[folder] : undefined;
            },
        });
    }

    it('checks direct folder and terminal requests against the owning repo and pane', () => {
        const shell = {
            folder: '/repo',
            kind: PaneKind.Shell,
        };
        assert.deepEquals(
            {
                byDefault: allowed(member, {
                    folder: '/repo',
                }),
                worktree: allowed(shared, {
                    folder: '/repo/worktree',
                }),
                sibling: allowed(shared, {
                    folder: '/repo-other',
                }),
                unknown: allowed(shared, {
                    folder: '/unknown',
                }),
                target: allowed(shared, {
                    target: {
                        folder: '/repo-other',
                    },
                }),
                allowedTarget: allowed(shared, {
                    target: {
                        folder: '/repo',
                    },
                }),
                shell: allowed(shared, shell),
                enabledShell: allowed(
                    {
                        ...member,
                        access: {
                            folders: ['/repo'],
                        },
                    },
                    shell,
                ),
                admin: allowed(admin, shell),
            },
            {
                byDefault: false,
                worktree: true,
                sibling: false,
                unknown: false,
                target: false,
                allowedTarget: true,
                shell: false,
                enabledShell: true,
                admin: true,
            },
        );
    });
    it('confines a path to the member folders', () => {
        assert.deepEquals(
            {
                relative: allowed(shared, {
                    folder: '/repo',
                    path: 'src/a.ts',
                }),
                relativeInWorktree: allowed(shared, {
                    folder: '/repo/worktree',
                    path: 'src/a.ts',
                }),
                absolute: allowed(shared, {
                    folder: '/repo',
                    path: '/repo/src/a.ts',
                }),
                absoluteWithoutFolder: allowed(shared, {
                    path: '/repo/src/a.ts',
                }),
                absoluteElsewhere: allowed(shared, {
                    folder: '/repo',
                    path: '/etc/passwd',
                }),
                absoluteInOtherRepo: allowed(shared, {
                    folder: '/repo',
                    path: '/repo-other/a.ts',
                }),
                home: allowed(shared, {
                    folder: '/repo',
                    path: '~/notes.txt',
                }),
                homeFolder: allowed(shared, {
                    folder: '/repo',
                    path: '~',
                }),
                escape: allowed(shared, {
                    folder: '/repo',
                    path: '../repo-other/a.ts',
                }),
                absoluteEscape: allowed(shared, {
                    folder: '/repo',
                    path: '/repo/../repo-other/a.ts',
                }),
                padded: allowed(shared, {
                    folder: '/repo',
                    path: ' ../repo-other/a.ts',
                }),
                relativeWithoutFolder: allowed(shared, {
                    path: 'src/a.ts',
                }),
                unknownLocation: allowed(shared, {
                    folder: '/repo',
                    path: '/nowhere/a.ts',
                }),
                admin: allowed(admin, {
                    path: '/etc/passwd',
                }),
            },
            {
                relative: true,
                relativeInWorktree: true,
                absolute: true,
                absoluteWithoutFolder: true,
                absoluteElsewhere: false,
                absoluteInOtherRepo: false,
                home: false,
                homeFolder: false,
                escape: false,
                absoluteEscape: false,
                padded: false,
                relativeWithoutFolder: false,
                unknownLocation: false,
                admin: true,
            },
        );
    });
    it('allows a path inside a member folder that is under the home folder', () => {
        const homeRepo = join(homedir(), 'repo');
        assert.isTrue(
            isRequestAllowed({
                access: getMemberAccess({
                    ...member,
                    access: {
                        folders: [homeRepo],
                    },
                }),
                data: {
                    folder: homeRepo,
                    path: '~/repo/a.ts',
                },
                findFolderRepoPath(folder) {
                    return folder === homeRepo ? homeRepo : undefined;
                },
            }),
        );
    });
});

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
