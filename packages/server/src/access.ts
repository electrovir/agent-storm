import {
    type agentStormService,
    canAccessFolder,
    canAccessPane,
    findContainingRepoPath,
    PaneKind,
    type PublicUser,
    type UserAccess,
    UserRole,
} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {HttpMethod} from '@rest-vir/api';
import {homedir} from 'node:os';
import {isAbsolute, resolve} from 'node:path';

/** Who may call an endpoint or open a WebSocket. */
export enum EndpointAccess {
    /** Anyone, logged in or not. */
    Public = 'public',
    AnyUser = 'any-user',
    Admin = 'admin',
}

/**
 * Every route's access, or each method's for an endpoint whose methods differ, where a method left
 * out is not found. Typed against the API so a new endpoint or WebSocket fails to compile until it
 * has an entry here. Routes with an effect on the whole machine, or on every account, are
 * admin-only.
 */
export const routeAccess: Readonly<
    Record<
        keyof typeof agentStormService.endpoints | keyof typeof agentStormService.webSockets,
        EndpointAccess | Readonly<PartialWithUndefined<Record<HttpMethod, EndpointAccess>>>
    >
> = {
    '/settings': {
        [HttpMethod.Get]: EndpointAccess.AnyUser,
        /** Writes the settings file every account shares. */
        [HttpMethod.Put]: EndpointAccess.Admin,
        /** Writes only the account's own settings. */
        [HttpMethod.Patch]: EndpointAccess.AnyUser,
    },
    '/settings/folder': EndpointAccess.AnyUser,
    '/settings/folder/approval': EndpointAccess.Admin,
    '/settings/folder/open': EndpointAccess.Admin,
    '/plugins': EndpointAccess.AnyUser,
    '/plugins/decision': EndpointAccess.Admin,
    '/plugins/code': EndpointAccess.AnyUser,
    '/plugins/call': EndpointAccess.AnyUser,
    '/plugins/events': EndpointAccess.AnyUser,
    '/notifications': EndpointAccess.AnyUser,
    '/push/key': EndpointAccess.AnyUser,
    '/push/subscribe': EndpointAccess.AnyUser,
    '/push/unsubscribe': EndpointAccess.AnyUser,
    '/push/test': EndpointAccess.AnyUser,
    '/ui-layout': EndpointAccess.AnyUser,
    '/ui-layout/tab-layout': EndpointAccess.AnyUser,
    '/ui-layout/remembered-selection': EndpointAccess.AnyUser,
    '/ui-layout/hidden-pull-request': EndpointAccess.AnyUser,
    '/ui-layout/activity-bar': EndpointAccess.AnyUser,
    '/folders': EndpointAccess.AnyUser,
    '/folders/trust': EndpointAccess.Admin,
    '/update-check': EndpointAccess.AnyUser,
    '/update-install': EndpointAccess.Admin,
    '/update-switch': EndpointAccess.Admin,
    '/onboarding': EndpointAccess.AnyUser,
    '/start-at-login': EndpointAccess.Admin,
    '/github-login': EndpointAccess.Admin,
    '/panes/restart': EndpointAccess.AnyUser,
    '/panes/input': EndpointAccess.AnyUser,
    '/sessions/list': EndpointAccess.AnyUser,
    '/sessions/create': EndpointAccess.AnyUser,
    '/sessions/rename': EndpointAccess.AnyUser,
    '/sessions/close': EndpointAccess.AnyUser,
    '/sessions/move-scope': EndpointAccess.AnyUser,
    '/client-error': EndpointAccess.AnyUser,
    '/client-debug-log': EndpointAccess.AnyUser,
    '/client-perf': EndpointAccess.AnyUser,
    '/client-freeze': EndpointAccess.AnyUser,
    '/daemon/restart': EndpointAccess.Admin,
    '/user-input': EndpointAccess.AnyUser,
    '/repos/touch': EndpointAccess.AnyUser,
    '/repos/add': EndpointAccess.Admin,
    '/repos/hide': EndpointAccess.AnyUser,
    '/repos/unhide': EndpointAccess.AnyUser,
    '/repos/remove': EndpointAccess.Admin,
    '/repos/reveal': EndpointAccess.AnyUser,
    '/paths/check': EndpointAccess.Admin,
    '/paths/create': EndpointAccess.Admin,
    '/pty': EndpointAccess.AnyUser,
    '/auth/status': EndpointAccess.Public,
    '/auth/setup': EndpointAccess.Public,
    '/auth/login': EndpointAccess.Public,
    '/auth/logout': EndpointAccess.Public,
    '/auth/password': EndpointAccess.AnyUser,
    '/users': EndpointAccess.Admin,
    '/users/create': EndpointAccess.Admin,
    '/users/update': EndpointAccess.Admin,
    '/users/password': EndpointAccess.Admin,
    '/users/delete': EndpointAccess.Admin,
};

/** The access of a request's route and method, or undefined for one the API doesn't define. */
export function findRouteAccess({
    path,
    method,
}: Readonly<{
    path: string;
    /** Uppercase, as in the request line. */
    method: string;
}>) {
    const accessByPath: Readonly<
        Partial<Record<string, (typeof routeAccess)[keyof typeof routeAccess]>>
    > = routeAccess;
    const access = Object.hasOwn(accessByPath, path) ? accessByPath[path] : undefined;
    return access == undefined || check.isEnumValue(access, EndpointAccess)
        ? access
        : check.isEnumValue(method, HttpMethod)
          ? access[method]
          : undefined;
}

/**
 * Whether the user may make a request. A member's request is confined only through its `kind` (the
 * pane must be enabled for them), its `folder` and `target.folder` (each must belong to one of
 * their folders), and its `path` (relative to `folder`, absolute, or starting with `~/`, and inside
 * one of their folders).
 */
export function isRequestAllowed({
    access,
    data,
    findFolderRepoPath,
}: Readonly<{
    access: Readonly<UserAccess> | undefined;
    data: unknown;
    findFolderRepoPath: (folder: string) => string | undefined;
}>) {
    if (!access || !check.isPlainObject(data)) {
        return true;
    } else if (
        check.isEnumValue(data.kind, PaneKind) &&
        !canAccessPane({
            access,
            paneId: data.kind,
        })
    ) {
        return false;
    }
    const {folder, path, target} = data;
    if (
        ![
            folder,
            check.isPlainObject(target) ? target.folder : undefined,
        ].every((requestedFolder) => {
            if (!check.isString(requestedFolder)) {
                return true;
            }
            const repoPath = findFolderRepoPath(requestedFolder);
            return (
                !!repoPath &&
                canAccessFolder({
                    access,
                    repoPath,
                })
            );
        })
    ) {
        return false;
    } else if (!check.isString(path)) {
        return true;
    }
    const expandedPath = path.trim().replace(/^~(?=\/|$)/, homedir());
    if (!isAbsolute(expandedPath) && !check.isString(folder)) {
        return false;
    }
    const repoPath = findContainingRepoPath({
        path: resolve(check.isString(folder) ? folder : '/', expandedPath),
        findFolderRepoPath,
    });
    return (
        !!repoPath &&
        canAccessFolder({
            access,
            repoPath,
        })
    );
}

type RouteUser = Readonly<SelectFrom<PublicUser, {role: true}>>;

const accessChecks: Readonly<Record<EndpointAccess, (user: RouteUser | undefined) => boolean>> = {
    [EndpointAccess.Public]() {
        return true;
    },
    [EndpointAccess.AnyUser](user) {
        return !!user;
    },
    [EndpointAccess.Admin](user) {
        return user?.role === UserRole.Admin;
    },
};

/** Whether the user may use a route with the given access. */
export function isRouteAllowed({
    access,
    user,
}: Readonly<{
    access: EndpointAccess;
    user: RouteUser | undefined;
}>) {
    return accessChecks[access](user);
}
