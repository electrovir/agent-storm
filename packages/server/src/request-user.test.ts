import {UserRole, type PublicUser} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findRequestUser, runAsUser} from './request-user.js';

const user: PublicUser = {
    id: 'request-user-test' satisfies string as PublicUser['id'],
    username: 'request-user-test',
    role: UserRole.Admin,
};

describe(runAsUser.name, () => {
    it('lets an async callback find the user', async () => {
        assert.strictEquals(
            await runAsUser(user, async () => {
                await Promise.resolve();
                return findRequestUser();
            }),
            user,
        );
    });

    it("runs the callback with no user for the server's own work", async () => {
        assert.isUndefined(await runAsUser(undefined, () => findRequestUser()));
    });

    it('rejects, rather than throws, when the callback throws synchronously', async () => {
        const failure = new Error('sync failure');
        const rejection = await runAsUser(user, () => {
            throw failure;
        }).catch((error: unknown) => error);
        assert.strictEquals(rejection, failure);
    });
});
