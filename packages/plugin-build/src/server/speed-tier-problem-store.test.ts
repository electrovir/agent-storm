import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AiProvider} from '../build-api.js';
import {openSpeedTierProblemStore} from './speed-tier-problem-store.js';

const fastTier = {
    provider: AiProvider.Claude,
    authMethodId: 'personal-plan',
    speedTier: 'fast',
};

describe(openSpeedTierProblemStore.name, () => {
    it('keeps lasting refusals across a restart until the tier works', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'speed-tier-problem-store-test-'));
        try {
            const store = await openSpeedTierProblemStore(dir);
            const changes = [
                await store.record({
                    ...fastTier,
                    check: {
                        problem: 'Fast mode requires usage credits.',
                        isLasting: true,
                    },
                }),
                await store.record({
                    ...fastTier,
                    check: {
                        problem: 'Fast mode is paused after a rate limit.',
                        isLasting: false,
                    },
                }),
            ];
            const reopened = await openSpeedTierProblemStore(dir);
            const savedProblems = reopened.list().map(({problem}) => problem);
            await reopened.record({
                ...fastTier,
                check: {
                    problem: undefined,
                    isLasting: true,
                },
            });

            assert.deepEquals(
                {
                    changes,
                    savedProblems,
                    afterWorking: (await openSpeedTierProblemStore(dir)).list(),
                },
                {
                    changes: [
                        true,
                        false,
                    ],
                    savedProblems: [
                        'Fast mode requires usage credits.',
                    ],
                    afterWorking: [],
                },
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });

    it("forgets only the given auth method's problems", async () => {
        const dir = await mkdtemp(join(tmpdir(), 'speed-tier-problem-store-test-'));
        try {
            const store = await openSpeedTierProblemStore(dir);
            await Promise.all(
                [
                    'personal-plan',
                    'team-plan',
                ].map(async (authMethodId) => {
                    await store.record({
                        ...fastTier,
                        authMethodId,
                        check: {
                            problem: 'Fast mode requires usage credits.',
                            isLasting: true,
                        },
                    });
                }),
            );
            await store.forgetAuthMethod('personal-plan');

            assert.deepEquals(
                store.list().map(({authMethodId}) => authMethodId),
                [
                    'team-plan',
                ],
            );
        } finally {
            await rm(dir, {
                recursive: true,
                force: true,
            });
        }
    });
});
