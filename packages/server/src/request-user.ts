import {type PublicUser} from '@agent-storm/common';
import {type MaybePromise} from '@augment-vir/common';
import {AsyncLocalStorage} from 'node:async_hooks';

const requestUserStorage = new AsyncLocalStorage<PublicUser>();

/**
 * Runs `callback` on behalf of `user`, so the tabs, threads, and activity it makes are theirs. The
 * extra `args` go to `callback`, so a caller needn't allocate a closure per call.
 */
export function runAsUser<Result, Args extends ReadonlyArray<unknown>>(
    user: Readonly<PublicUser> | undefined,
    callback: (...args: Args) => MaybePromise<Result>,
    ...args: Args
) {
    try {
        if (!user) {
            return Promise.resolve(callback(...args));
        }
        /** Node's `AsyncLocalStorage.run` sets its callback's receiver to `null`. */
        return Promise.resolve(
            args.length
                ? requestUserStorage.run(
                      user,
                      Reflect.apply<undefined, Args, MaybePromise<Result>>,
                      callback,
                      undefined,
                      args,
                  )
                : requestUserStorage.run(user, callback),
        );
    } catch (error) {
        return new Promise<never>(() => {
            throw error;
        });
    }
}

/**
 * The logged-in user whose request is running. Undefined for the server's own work (watch mode,
 * restoring tabs at startup), which sees every account's records.
 */
export function findRequestUser() {
    return requestUserStorage.getStore();
}
