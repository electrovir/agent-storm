import {defaultSettings, ThreadOrigin} from '@agent-storm/common';
import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {convertDuration} from 'date-vir';
import {AiProvider, AuthMethodKind, AuthScope} from '../build-api.js';
import {
    filterUsableAuthMethods,
    findLoginAuthMethod,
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

describe(skipSpentPlans.name, () => {
    function findFallback(spentIds: ReadonlyArray<string>, useIndex = false) {
        const authMethods = [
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
                kind: AuthMethodKind.ClaudePlan,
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
            authMethod: assertWrap.isDefined(authMethods[0]),
            authMethods: useIndex
                ? new Map(
                      authMethods.map((authMethod) => {
                          return [
                              authMethod.id,
                              authMethod,
                          ];
                      }),
                  )
                : authMethods,
        }).id;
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

    it('stops before revisiting a spent plan when using the method index', () => {
        assert.strictEquals(
            findFallback(
                [
                    'team',
                    'backup',
                ],
                true,
            ),
            'backup',
        );
    });

    it("ends on the chain's last plan when every plan is spent", () => {
        assert.strictEquals(
            findFallback([
                'team',
                'backup',
            ]),
            'backup',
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
            kind: AuthMethodKind.CodexPlan,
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
            kind: AuthMethodKind.CodexApiKey,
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
    it('stops at a restricted method even if an older saved chain points outside it', () => {
        const restricted = {
            id: 'restricted',
            kind: AuthMethodKind.CodexPlan,
            allowsRestrictedData: true,
            fallbackAuthMethodId: 'backup',
            planLimitResetsAt: Number.MAX_SAFE_INTEGER,
        };
        assert.strictEquals(
            findLoginAuthMethod({
                candidateIds: [
                    'first',
                ],
                authMethods: [
                    {
                        ...restricted,
                        id: 'first',
                        allowsRestrictedData: false,
                        fallbackAuthMethodId: restricted.id,
                    },
                    restricted,
                    ...authMethods,
                ],
            })?.id,
            restricted.id,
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
