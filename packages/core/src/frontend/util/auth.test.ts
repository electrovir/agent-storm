import {assert} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {recheckLogin} from './auth.js';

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
