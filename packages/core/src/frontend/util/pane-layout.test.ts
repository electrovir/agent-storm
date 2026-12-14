import {activityTabStateShape} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {defineShape} from 'object-shape-tester';
import {placeInLanes, resolvePaneTabState, resolveTabState} from './pane-layout.js';

describe(resolveTabState.name, () => {
    const tabStateShape = defineShape({
        name: 'default',
        paths: [
            '',
        ],
    });

    it('uses the tab’s own valid values over the defaults', () => {
        assert.deepEquals(
            [
                resolveTabState({
                    tabStateShape,
                    tabState: undefined,
                }),
                resolveTabState({
                    tabStateShape,
                    tabState: {
                        name: 'mine',
                    },
                }),
            ],
            [
                {
                    name: 'default',
                    paths: [],
                },
                {
                    name: 'mine',
                    paths: [],
                },
            ],
        );
    });
    it('returns independent default state objects for tabs without saved values', () => {
        const inputs = {
            tabStateShape,
            tabState: undefined,
        };
        assert.notStrictEquals(resolveTabState(inputs), resolveTabState(inputs));
    });
    it('replaces an invalid value with its default and drops unknown keys', () => {
        assert.deepEquals(
            resolveTabState({
                tabStateShape,
                tabState: {
                    name: 5,
                    paths: [
                        'a',
                    ],
                    stale: true,
                },
            }),
            {
                name: 'default',
                paths: [
                    'a',
                ],
            },
        );
    });
    it('shows the sidebar of an Activity tab saved before it could be hidden', () => {
        assert.deepEquals(
            resolveTabState({
                tabStateShape: activityTabStateShape,
                tabState: {
                    activityPaths: [
                        'linear',
                    ],
                },
            }),
            {
                activityPaths: [
                    'linear',
                ],
                isSidebarHidden: false,
            },
        );
    });
});

describe(resolvePaneTabState.name, () => {
    it('reuses validated state for the same tab and shape', () => {
        const inputs = {
            tab: {
                id: 'chat',
                kind: 'chat',
                state: {
                    name: 'Saved',
                },
            },
            tabStateShape: defineShape({
                name: 'Default',
            }),
        };
        const resolved = resolvePaneTabState(inputs);
        assert.strictEquals(resolvePaneTabState(inputs), resolved);
        assert.deepEquals(
            [
                resolved.name,
                resolvePaneTabState({
                    ...inputs,
                    tab: {
                        ...inputs.tab,
                        state: {
                            name: 'Edited',
                        },
                    },
                }).name,
                resolvePaneTabState({
                    ...inputs,
                    tabStateShape: defineShape({
                        name: 0,
                    }),
                }).name,
            ],
            [
                'Saved',
                'Edited',
                0,
            ],
        );
    });
});

describe(placeInLanes.name, () => {
    it('keeps every remaining key at its index while others leave and arrive', () => {
        assert.deepEquals(
            placeInLanes({
                lanes: [
                    'shell-a',
                    'chat',
                ],
                keys: [
                    'shell-b',
                    'chat',
                ],
            }),
            [
                'shell-b',
                'chat',
            ],
        );
    });
    it('appends past the free indexes and trims after the last key', () => {
        assert.deepEquals(
            [
                placeInLanes({
                    lanes: [
                        'a',
                        undefined,
                        'b',
                    ],
                    keys: [
                        'b',
                        'c',
                        'd',
                        'e',
                    ],
                }),
                placeInLanes({
                    lanes: [
                        'a',
                        'b',
                        'c',
                    ],
                    keys: [
                        'a',
                    ],
                }),
            ],
            [
                [
                    'c',
                    'd',
                    'b',
                    'e',
                ],
                [
                    'a',
                ],
            ],
        );
    });
    it('fills holes after placing the first new key in a sparse lane list', () => {
        assert.deepEquals(
            placeInLanes({
                lanes: new Array<string | undefined>(2).concat([
                    undefined,
                    'kept',
                ]),
                keys: [
                    'first',
                    'second',
                    'kept',
                ],
            }),
            [
                'second',
                undefined,
                'first',
                'kept',
            ],
        );
    });
    it('appends the first new key when the free slots are sparse holes', () => {
        assert.deepEquals(
            placeInLanes({
                lanes: new Array<string | undefined>(2).concat([
                    'kept',
                ]),
                keys: [
                    'first',
                    'second',
                    'kept',
                    'third',
                    'fourth',
                ],
            }),
            [
                'second',
                'third',
                'kept',
                'first',
                'fourth',
            ],
        );
    });
});
