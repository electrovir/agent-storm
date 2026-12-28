import {publicUserShape, UserRole} from '@agent-storm/common';
import {assert, check} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ensureLoggedIn, readLoginCsrfToken, recheckLogin} from './auth.js';

describe(recheckLogin.name, () => {
    it('shares overlapping status reads and checks again after they finish', async () => {
        const statusReady = new DeferredPromise<void>();
        const originalFetch = globalThis.fetch;
        let statusReads = 0;
        globalThis.fetch = async () => {
            statusReads++;
            await statusReady.promise;
            return Response.json({
                hasUsers: true,
            });
        };
        try {
            const checks = Promise.all([
                recheckLogin(),
                recheckLogin(),
            ]);
            statusReady.resolve();
            await checks;
            const overlappingReads = statusReads;

            await recheckLogin();
            assert.deepEquals(
                {
                    overlappingReads,
                    totalReads: statusReads,
                },
                {
                    overlappingReads: 1,
                    totalReads: 2,
                },
            );
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

describe(readLoginCsrfToken.name, () => {
    it('waits for a pending login check and then reads the current token synchronously', async () => {
        const originalFetch = globalThis.fetch;
        const originalCookie = Object.getOwnPropertyDescriptor(document, 'cookie');
        const fixtureUser = {
            ...publicUserShape.default,
            username: 'fixture',
            role: UserRole.Admin,
        };
        const fixture = {
            cookie: 'auth-vir-csrf=first-fixture',
            signedIn: true,
            statusReady: new DeferredPromise<void>(),
        };
        Object.defineProperty(document, 'cookie', {
            configurable: true,
            get() {
                return fixture.cookie;
            },
        });
        globalThis.fetch = async () => {
            await fixture.statusReady.promise;
            return Response.json({
                hasUsers: true,
                user: fixture.signedIn ? fixtureUser : undefined,
            });
        };
        try {
            const checking = recheckLogin();
            const pendingToken = readLoginCsrfToken();
            assert.isTrue(check.isPromise(pendingToken));
            fixture.statusReady.resolve();
            await checking;
            assert.strictEquals(await pendingToken, 'first-fixture');
            assert.strictEquals(readLoginCsrfToken(), 'first-fixture');

            fixture.cookie = 'auth-vir-csrf=second-fixture';
            assert.strictEquals(readLoginCsrfToken(), 'second-fixture');
            const ensuredLogin = ensureLoggedIn();
            assert.isTrue(check.isPromise(ensuredLogin));
            assert.strictEquals(await ensuredLogin, 'second-fixture');

            fixture.signedIn = false;
            fixture.statusReady = new DeferredPromise<void>();
            const checkingSignOut = recheckLogin();
            assert.isTrue(check.isPromise(readLoginCsrfToken()));
            fixture.statusReady.resolve();
            await checkingSignOut;
            assert.isTrue(check.isPromise(readLoginCsrfToken()));
        } finally {
            fixture.statusReady.resolve();
            globalThis.fetch = originalFetch;
            if (originalCookie) {
                Object.defineProperty(document, 'cookie', originalCookie);
            } else {
                Reflect.deleteProperty(document, 'cookie');
            }
        }
    });
});
