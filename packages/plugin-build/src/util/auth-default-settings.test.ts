import {defaultSettings} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {AiProvider, providerLoginAuthMethodId} from '../build-api.js';
import {
    listAuthMethodCandidates,
    pickAuthMethodId,
    readAuthDefaults,
    skipSpentPlans,
    writeAuthDefaults,
    type AuthDefaults,
} from './auth-default-settings.js';

const defaults: AuthDefaults = {
    global: {
        [AiProvider.Claude]: 'work-key',
        [AiProvider.Codex]: 'openai-key',
    },
    folders: {
        '/repos/personal': {
            [AiProvider.Claude]: 'personal-plan',
        },
    },
};

describe(readAuthDefaults.name, () => {
    it('reads back what writeAuthDefaults stored', () => {
        assert.deepEquals(
            readAuthDefaults(
                writeAuthDefaults({
                    settings: defaultSettings,
                    defaults,
                }),
            ),
            defaults,
        );
    });

    it('falls back to no defaults when nothing is stored', () => {
        assert.deepEquals(readAuthDefaults(defaultSettings), {
            global: {},
            folders: {},
        });
    });
});

describe(pickAuthMethodId.name, () => {
    const claudeIds = [
        providerLoginAuthMethodId,
        'work-key',
        'personal-plan',
    ];

    it('prefers the thread, then the folder, then the global default', () => {
        assert.deepEquals(
            [
                'personal-plan',
                undefined,
            ].map((threadAuthMethodId) => {
                return pickAuthMethodId({
                    candidateIds: listAuthMethodCandidates({
                        defaults,
                        folder: '/repos/other',
                        provider: AiProvider.Claude,
                        threadAuthMethodId,
                    }),
                    availableIds: claudeIds,
                });
            }),
            [
                'personal-plan',
                'work-key',
            ],
        );
        assert.strictEquals(
            pickAuthMethodId({
                candidateIds: listAuthMethodCandidates({
                    defaults,
                    folder: '/repos/personal',
                    provider: AiProvider.Claude,
                    threadAuthMethodId: undefined,
                }),
                availableIds: claudeIds,
            }),
            'personal-plan',
        );
    });

    it('skips a deleted method and one saved for the other provider', () => {
        assert.strictEquals(
            pickAuthMethodId({
                candidateIds: [
                    'deleted',
                    'openai-key',
                    'work-key',
                ],
                availableIds: claudeIds,
            }),
            'work-key',
        );
    });
});

describe(skipSpentPlans.name, () => {
    function findFallback(spentIds: ReadonlyArray<string>) {
        const [
            team,
            ...others
        ] = [
            {
                id: 'team',
                fallbackAuthMethodId: 'backup',
            },
            {
                id: 'backup',
                fallbackAuthMethodId: 'team',
            },
        ].map((authMethod) => {
            return {
                ...authMethod,
                planLimitResetsAt: spentIds.includes(authMethod.id)
                    ? Date.now() +
                      convertDuration(
                          {
                              minutes: 1,
                          },
                          {
                              milliseconds: true,
                          },
                      ).milliseconds
                    : undefined,
            };
        });
        return skipSpentPlans({
            authMethod: assertWrap.isDefined(team),
            authMethods: [
                assertWrap.isDefined(team),
                ...others,
            ],
        })?.id;
    }

    it('follows fallbacks past spent plans', () => {
        assert.deepEquals(
            [
                findFallback([]),
                findFallback([
                    'team',
                ]),
            ],
            [
                'team',
                'backup',
            ],
        );
    });

    it('gives up when the chain loops back to a spent plan', () => {
        assert.isUndefined(
            findFallback([
                'team',
                'backup',
            ]),
        );
    });
});
