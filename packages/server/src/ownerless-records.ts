import {type PublicUser} from '@agent-storm/common';
import {ensureError} from '@augment-vir/common';
import {adoptUnownedActivity} from './folder-activity.js';
import {adoptOwnerlessSessions} from './sessions.js';
import {adoptOwnerlessSettings} from './settings.js';
import {adoptOwnerlessUiLayout} from './ui-layout.js';

const firstAdmin: {
    /** Undefined until {@link adoptOwnerlessRecords} has run. */
    userId: PublicUser['id'] | undefined;
    listeners: ReadonlyArray<(adminUserId: PublicUser['id']) => void>;
} = {
    userId: undefined,
    listeners: [],
};

/**
 * Calls `listener` once with the admin account that inherits ownerless records: right away when it
 * is already known, otherwise once setup creates the first admin. Returns a function that stops
 * it.
 */
export function listenToFirstAdmin(listener: (adminUserId: PublicUser['id']) => void) {
    if (firstAdmin.userId) {
        listener(firstAdmin.userId);
        return () => {};
    }
    firstAdmin.listeners = [
        ...firstAdmin.listeners,
        listener,
    ];
    return () => {
        firstAdmin.listeners = firstAdmin.listeners.filter((existing) => existing !== listener);
    };
}

/**
 * Gives `adminUserId` the folder activity, tabs, UI layout, and account settings kept without an
 * owner, such as from before accounts existed, then tells every {@link listenToFirstAdmin} listener
 * so plugins adopt their own records. Safe to run again: only what is still ownerless changes.
 */
export async function adoptOwnerlessRecords(adminUserId: PublicUser['id']) {
    adoptUnownedActivity(adminUserId);
    const failure = (
        await Promise.allSettled([
            adoptOwnerlessSessions(adminUserId),
            adoptOwnerlessUiLayout(adminUserId),
            adoptOwnerlessSettings(adminUserId),
        ])
    ).find((result) => result.status === 'rejected');
    if (failure) {
        throw ensureError(failure.reason);
    }
    firstAdmin.userId = adminUserId;
    const listeners = firstAdmin.listeners;
    firstAdmin.listeners = [];
    listeners.forEach((listener) => listener(adminUserId));
}
