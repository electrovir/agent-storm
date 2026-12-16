import {uiLayoutShape} from '@agent-storm/common';
import {defineActivity, type AppContext} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {selectFrom, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {html} from 'element-vir';
import {listActivityToggles, setActivityEnabled} from './activity-toggles.js';

const activities = [
    'first',
    'second',
    'pending',
].map((id) => {
    return defineActivity({
        id,
        label: id,
        isEnabledByDefault: true,
        mobileMenuTitle: undefined,
        sidebar: undefined,
        isKeptMounted: false,
        render() {
            return html``;
        },
    });
});

function createToggleContext(
    enabledActivities: Readonly<Record<string, boolean>>,
    setActivityBar: AppContext['uiLayout']['setActivityBar'] = () => {},
) {
    return {
        plugins: {
            value: {
                pendingActivityIds: [
                    'pending',
                ],
                contributions: {
                    activities,
                },
            },
        },
        uiLayout: {
            setActivityBar,
            value: {
                layout: {
                    ...uiLayoutShape.default,
                    enabledActivities,
                },
                selections: {},
            },
        },
    } satisfies {
        plugins: {
            value: SelectFrom<AppContext['plugins']['value'], {pendingActivityIds: true}> & {
                contributions: SelectFrom<
                    AppContext['plugins']['value']['contributions'],
                    {activities: true}
                >;
            };
        };
        uiLayout: SelectFrom<AppContext['uiLayout'], {value: true; setActivityBar: true}>;
    } as unknown as AppContext;
}

function listToggles(enabledActivities: Readonly<Record<string, boolean>>) {
    return listActivityToggles({
        context: createToggleContext(enabledActivities),
        activities,
    }).map((toggle) => {
        return selectFrom(toggle, {
            activity: {
                id: true,
            },
            isEnabled: true,
            isLastEnabled: true,
        });
    });
}

describe(listActivityToggles.name, () => {
    it('leaves out pending activities and marks the only enabled one', () => {
        assert.deepEquals(
            [
                listToggles({}),
                listToggles({
                    second: false,
                }),
            ],
            [
                [
                    {
                        activity: {
                            id: 'first',
                        },
                        isEnabled: true,
                        isLastEnabled: false,
                    },
                    {
                        activity: {
                            id: 'second',
                        },
                        isEnabled: true,
                        isLastEnabled: false,
                    },
                ],
                [
                    {
                        activity: {
                            id: 'first',
                        },
                        isEnabled: true,
                        isLastEnabled: true,
                    },
                    {
                        activity: {
                            id: 'second',
                        },
                        isEnabled: false,
                        isLastEnabled: false,
                    },
                ],
            ],
        );
    });
});

describe(setActivityEnabled.name, () => {
    it('keeps the last enabled tab visible when another plugin is pending', () => {
        const writes: Parameters<AppContext['uiLayout']['setActivityBar']>[0][] = [];
        function write(change: (typeof writes)[number]) {
            writes.push(change);
        }

        setActivityEnabled({
            context: createToggleContext(
                {
                    second: false,
                },
                write,
            ),
            activity: {
                id: 'first',
            },
            isEnabled: false,
        });
        setActivityEnabled({
            context: createToggleContext(
                {
                    second: true,
                },
                write,
            ),
            activity: {
                id: 'first',
            },
            isEnabled: false,
        });

        assert.deepEquals(writes, [
            {
                enabledActivities: {
                    first: false,
                    second: true,
                },
            },
        ]);
    });
});
