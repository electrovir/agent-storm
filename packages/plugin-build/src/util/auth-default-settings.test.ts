import {defaultSettings, ThreadOrigin} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {AiProvider, AuthMethodKind, AuthScope} from '../build-api.js';
import {
    filterUsableAuthMethods,
    findLoginAuthMethod,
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
    origins: {
        [ThreadOrigin.Review]: {
            [AiProvider.Claude]: 'review-plan',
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
                        origin: undefined,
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
                    origin: undefined,
                }),
                availableIds: claudeIds,
            }),
            'personal-plan',
        );
    });

    it("prefers the origin's default over the folder's", () => {
        assert.strictEquals(
            pickAuthMethodId({
                candidateIds: listAuthMethodCandidates({
                    defaults,
                    folder: '/repos/personal',
                    provider: AiProvider.Claude,
                    threadAuthMethodId: undefined,
                    origin: ThreadOrigin.Review,
                }),
                availableIds: [
                    ...claudeIds,
                    'review-plan',
                ],
            }),
            'review-plan',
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

describe(filterUsableAuthMethods.name, () => {
    const authMethods = [
        {
            id: 'everywhere',
            kind: AuthMethodKind.ClaudeApiKey,
            scopes: undefined,
        },
        {
            id: 'bots-only',
            kind: AuthMethodKind.ClaudeApiKey,
            scopes: [
                AuthScope.Bots,
            ],
        },
        {
            id: 'disabled',
            kind: AuthMethodKind.ClaudeApiKey,
            scopes: undefined,
            isDisabled: true,
        },
        {
            id: 'codex',
            kind: AuthMethodKind.CodexApiKey,
            scopes: undefined,
        },
        {
            id: 'together',
            kind: AuthMethodKind.CustomApiKey,
            scopes: undefined,
            customProviderId: 'together-ai',
        },
        {
            id: 'other-custom',
            kind: AuthMethodKind.CustomApiKey,
            scopes: undefined,
            customProviderId: 'other',
        },
    ];

    it("keeps only the thread's own custom provider's methods", () => {
        assert.deepEquals(
            filterUsableAuthMethods({
                authMethods,
                provider: AiProvider.Custom,
                customProviderId: 'together-ai',
                scope: AuthScope.Build,
            }).map(({id}) => id),
            [
                'together',
            ],
        );
    });

    it("keeps the provider's enabled methods allowed in the scope, or all of them without one", () => {
        assert.deepEquals(
            [
                AuthScope.Build,
                AuthScope.Bots,
                undefined,
            ].map((scope) => {
                return filterUsableAuthMethods({
                    authMethods,
                    provider: AiProvider.Claude,
                    customProviderId: undefined,
                    scope,
                }).map(({id}) => id);
            }),
            [
                [
                    'everywhere',
                ],
                [
                    'everywhere',
                    'bots-only',
                ],
                [
                    'everywhere',
                    'bots-only',
                ],
            ],
        );
    });
    it('keeps disabled ones when asked', () => {
        assert.deepEquals(
            filterUsableAuthMethods({
                authMethods,
                provider: AiProvider.Claude,
                customProviderId: undefined,
                scope: AuthScope.Build,
                includesDisabled: true,
            }).map(({id}) => id),
            [
                'everywhere',
                'disabled',
            ],
        );
    });
});

describe(findLoginAuthMethod.name, () => {
    const authMethods = [
        {
            id: 'team',
            fallbackAuthMethodId: 'backup',
            planLimitResetsAt:
                Date.now() +
                convertDuration(
                    {
                        minutes: 1,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds,
        },
        {
            id: 'backup',
            fallbackAuthMethodId: undefined,
            planLimitResetsAt: undefined,
        },
    ];

    it("logs in with a spent plan's fallback, or with the first method when none match", () => {
        assert.deepEquals(
            [
                findLoginAuthMethod({
                    candidateIds: [
                        undefined,
                        'deleted',
                        'team',
                    ],
                    authMethods,
                })?.id,
                findLoginAuthMethod({
                    candidateIds: [
                        'deleted',
                    ],
                    authMethods: authMethods.toReversed(),
                })?.id,
                findLoginAuthMethod({
                    candidateIds: [
                        'team',
                    ],
                    authMethods: authMethods.slice(0, 0),
                })?.id,
            ],
            [
                'backup',
                'backup',
                undefined,
            ],
        );
    });
    it('stays on a spent plan whose fallback is disabled', () => {
        assert.strictEquals(
            findLoginAuthMethod({
                candidateIds: [
                    'team',
                ],
                authMethods: filterUsableAuthMethods({
                    authMethods: authMethods.map((authMethod) => {
                        return {
                            ...authMethod,
                            kind: AuthMethodKind.ClaudePlan,
                            scopes: undefined,
                            isDisabled: authMethod.id === 'backup',
                        };
                    }),
                    provider: AiProvider.Claude,
                    customProviderId: undefined,
                    scope: undefined,
                }),
            })?.id,
            'team',
        );
    });
});
