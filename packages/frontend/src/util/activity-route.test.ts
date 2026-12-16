import {uiLayoutShape} from '@agent-storm/common';
import {
    defineActivity,
    type AnyActivityDefinition,
    type AppContext,
} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {html} from 'element-vir';
import {orderMainTabs, resolveActivityRoute} from './activity-route.js';

function createActivity(
    overrides: Readonly<
        SelectFrom<AnyActivityDefinition, {id: true}> & Partial<AnyActivityDefinition>
    >,
) {
    return defineActivity({
        label: overrides.id,
        isEnabledByDefault: true,
        mobileMenuTitle: undefined,
        sidebar: undefined,
        isKeptMounted: false,
        render() {
            return html``;
        },
        ...overrides,
    });
}

const activities = [
    createActivity({
        id: 'first',
    }),
    createActivity({
        id: 'picker',
        findRedirect({subPaths}) {
            return subPaths.length > 1 ? [] : undefined;
        },
        findRestoredSubPaths() {
            return ['remembered'];
        },
    }),
];

/** Only what `resolveActivityRoute` reads; the activities above ignore the rest. */
function createContext({
    enabledActivities,
    arePluginsLoading,
    mainTabOrder = [],
}: Readonly<{
    enabledActivities: Readonly<Record<string, boolean>> | undefined;
    arePluginsLoading: boolean;
    mainTabOrder?: ReadonlyArray<string> | undefined;
}>) {
    return {
        activities,
        activityStates: {},
        plugins: {
            value: {
                isLoading: arePluginsLoading,
            },
        },
        uiLayout: {
            value: {
                layout: enabledActivities && {
                    ...uiLayoutShape.default,
                    enabledActivities,
                    mainTabOrder: [
                        ...mainTabOrder,
                    ],
                },
                selections: {},
            },
        },
    } satisfies SelectFrom<AppContext, {activities: true; activityStates: true}> & {
        uiLayout: SelectFrom<AppContext['uiLayout'], {value: true}>;
        plugins: {
            value: SelectFrom<AppContext['plugins']['value'], {isLoading: true}>;
        };
    } as unknown as AppContext;
}

function findRedirect(
    paths: ReadonlyArray<string>,
    enabledActivities: Readonly<Record<string, boolean>> | undefined = {},
    arePluginsLoading = false,
) {
    return resolveActivityRoute({
        paths,
        context: createContext({
            enabledActivities,
            arePluginsLoading,
        }),
    }).redirect;
}

describe(resolveActivityRoute.name, () => {
    it('reuses the subpaths until the route segments change', () => {
        const context = createContext({
            enabledActivities: {},
            arePluginsLoading: false,
        });
        const paths = [
            'first',
            'original',
            'detail',
        ];
        const routeInput = {
            paths,
            context,
        };
        const original = resolveActivityRoute(routeInput);
        assert.strictEquals(resolveActivityRoute(routeInput).subPaths, original.subPaths);

        paths[1] = 'updated';
        const updated = resolveActivityRoute(routeInput);
        paths.pop();
        const shortened = resolveActivityRoute(routeInput);

        assert.deepEquals(
            [
                original.subPaths,
                updated.subPaths,
                shortened.subPaths,
            ],
            [
                [
                    'original',
                    'detail',
                ],
                [
                    'updated',
                    'detail',
                ],
                ['updated'],
            ],
        );
    });

    it('replaces segments that cannot be valid with the redirect', () => {
        assert.deepEquals(
            findRedirect([
                'picker',
                'a',
                'b',
            ]),
            {
                paths: ['picker'],
                replace: true,
            },
        );
    });

    it('replaces a bare route with the remembered selection', () => {
        assert.deepEquals(
            [
                findRedirect(['picker']),
                findRedirect([
                    'picker',
                    'a',
                ]),
            ],
            [
                {
                    paths: [
                        'picker',
                        'remembered',
                    ],
                    replace: true,
                },
                undefined,
            ],
        );
    });

    it('leaves an activity that is turned off, once the layout has loaded', () => {
        assert.deepEquals(
            [
                findRedirect(
                    [
                        'first',
                    ],
                    {
                        first: false,
                    },
                ),
                findRedirect(
                    [
                        'first',
                    ],
                    undefined,
                ),
            ],
            [
                {
                    paths: ['picker'],
                    replace: true,
                },
                undefined,
            ],
        );
    });

    it('leaves an id no activity has only once every plugin has loaded', () => {
        assert.deepEquals(
            [
                findRedirect(['missing']),
                findRedirect(
                    [
                        'missing',
                    ],
                    {},
                    true,
                ),
            ],
            [
                {
                    paths: ['first'],
                    replace: true,
                },
                undefined,
            ],
        );
    });

    it('restores the selection from the latest definition of an activity', () => {
        const context = createContext({
            enabledActivities: {},
            arePluginsLoading: false,
        });
        const replacement = createActivity({
            id: 'picker',
            findRestoredSubPaths() {
                return ['replacement'];
            },
        });

        assert.deepEquals(
            [
                resolveActivityRoute({
                    paths: ['picker'],
                    context,
                }).redirect,
                resolveActivityRoute({
                    paths: ['picker'],
                    context: {
                        ...context,
                        activities: [replacement],
                    },
                }).redirect,
            ],
            [
                {
                    paths: [
                        'picker',
                        'remembered',
                    ],
                    replace: true,
                },
                {
                    paths: [
                        'picker',
                        'replacement',
                    ],
                    replace: true,
                },
            ],
        );
    });

    it('redirects to the first enabled main tab in the order the user arranged them', () => {
        assert.deepEquals(
            [
                resolveActivityRoute({
                    paths: ['missing'],
                    context: createContext({
                        enabledActivities: {},
                        arePluginsLoading: false,
                        mainTabOrder: ['picker'],
                    }),
                }).redirect,
                resolveActivityRoute({
                    paths: ['missing'],
                    context: createContext({
                        enabledActivities: undefined,
                        arePluginsLoading: false,
                        mainTabOrder: ['picker'],
                    }),
                }).redirect,
            ],
            [
                {
                    paths: ['picker'],
                    replace: true,
                },
                undefined,
            ],
        );
    });
});

describe(orderMainTabs.name, () => {
    it('returns the default order when there is no stored order', () => {
        assert.deepEquals(
            [
                orderMainTabs(undefined, activities),
                orderMainTabs([], activities),
            ],
            [
                activities,
                activities,
            ],
        );
    });

    it('lists stored tabs first, once each, ignoring unknown ids', () => {
        assert.deepEquals(
            orderMainTabs(
                [
                    'picker',
                    'missing',
                    'picker',
                ],
                activities,
            ).map((activity) => activity.id),
            [
                'picker',
                'first',
            ],
        );
    });
});
