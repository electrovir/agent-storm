import {type agentStormService, type PublicUser, UserRole} from '@agent-storm/common';
import {getObjectTypedEntries} from '@augment-vir/common';

/** Who may call an endpoint or open a WebSocket. */
export enum EndpointAccess {
    /** Anyone, logged in or not. */
    Public = 'public',
    AnyUser = 'any-user',
    Admin = 'admin',
}

/**
 * Every route's access. Typed against the API so a new endpoint or WebSocket fails to compile until
 * it has an entry here.
 */
export const routeAccess: Readonly<
    Record<
        keyof typeof agentStormService.endpoints | keyof typeof agentStormService.webSockets,
        EndpointAccess
    >
> = {
    '/settings': EndpointAccess.AnyUser,
    '/settings/folder': EndpointAccess.AnyUser,
    '/settings/folder/approval': EndpointAccess.AnyUser,
    '/settings/folder/open': EndpointAccess.AnyUser,
    '/plugins': EndpointAccess.AnyUser,
    '/plugins/decision': EndpointAccess.AnyUser,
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
    '/ui-layout/activity-bar': EndpointAccess.AnyUser,
    '/ui-layout/named-tab-layout': EndpointAccess.AnyUser,
    '/ui-layout/named-tab-layout/rename': EndpointAccess.AnyUser,
    '/ui-layout/tab-layout-choice': EndpointAccess.AnyUser,
    '/folders': EndpointAccess.AnyUser,
    '/update-check': EndpointAccess.AnyUser,
    '/update-install': EndpointAccess.AnyUser,
    '/update-switch': EndpointAccess.AnyUser,
    '/onboarding': EndpointAccess.AnyUser,
    '/start-at-login': EndpointAccess.AnyUser,
    '/github-login': EndpointAccess.AnyUser,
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
    '/daemon/restart': EndpointAccess.AnyUser,
    '/user-input': EndpointAccess.AnyUser,
    '/repos/touch': EndpointAccess.AnyUser,
    '/repos/add': EndpointAccess.AnyUser,
    '/repos/hide': EndpointAccess.AnyUser,
    '/repos/unhide': EndpointAccess.AnyUser,
    '/repos/remove': EndpointAccess.AnyUser,
    '/paths/check': EndpointAccess.AnyUser,
    '/paths/create': EndpointAccess.AnyUser,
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

/** The access of a request's route, or undefined for one the API doesn't define. */
export function findRouteAccess(path: string) {
    return getObjectTypedEntries(routeAccess).find(([route]) => route === path)?.[1];
}

/** Whether the user may use a route with the given access. */
export function isRouteAllowed({
    access,
    user,
}: Readonly<{
    access: EndpointAccess;
    user: Readonly<Pick<PublicUser, 'role'>> | undefined;
}>) {
    const checks: Record<EndpointAccess, () => boolean> = {
        [EndpointAccess.Public]() {
            return true;
        },
        [EndpointAccess.AnyUser]() {
            return !!user;
        },
        [EndpointAccess.Admin]() {
            return user?.role === UserRole.Admin;
        },
    };
    return checks[access]();
}
