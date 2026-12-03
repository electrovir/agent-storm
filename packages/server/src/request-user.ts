import {type PublicUser} from '@agent-storm/common';
import {type MaybePromise} from '@augment-vir/common';
import {AsyncLocalStorage} from 'node:async_hooks';

const requestUserStorage = new AsyncLocalStorage<PublicUser>();

/** Runs `callback` on behalf of `user`, so the tabs, threads, and activity it makes are theirs. */
export async function runAsUser<Result>(
    user: Readonly<PublicUser> | undefined,
    callback: () => MaybePromise<Result>,
) {
    return user ? await requestUserStorage.run(user, callback) : await callback();
}

/**
 * The logged-in user whose request is running. Undefined for the server's own work (watch mode,
 * restoring tabs at startup), which sees every account's records.
 */
export function findRequestUser() {
    return requestUserStorage.getStore();
}
