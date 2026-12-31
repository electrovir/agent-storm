import {type AppContext} from '@agent-storm/core/frontend';
import {assert} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {linearPluginId, type LinearPriorityIssue} from '../linear-api.js';

/** Importing the frontend registers a window listener, which node doesn't have. */
if (!('addEventListener' in globalThis)) {
    Object.assign(globalThis, {
        addEventListener() {},
    });
}
const {linearPriorityReasons} = await import('./priority-reasons.js');

function createContext(issues: ReadonlyArray<LinearPriorityIssue>) {
    const context: SelectFrom<AppContext, {activityStates: true}> = {
        activityStates: {
            [linearPluginId]: {
                workspaces: {
                    value: {
                        'org-1': {
                            teamKeys: [
                                'ENG',
                            ],
                        },
                        'org-2': {
                            teamKeys: [
                                'FLX',
                            ],
                        },
                    },
                },
                priority: {
                    value: {
                        issues,
                    },
                },
            },
        },
    };
    return context as AppContext;
}

describe('linearPriorityReasons', () => {
    it('describes the views of a ticket the names mention across workspaces', () => {
        assert.deepEquals(
            linearPriorityReasons.findReasons({
                names: [
                    'ENG-1-fix-thing',
                    'FLX-42-other-org',
                ],
                context: createContext([
                    {
                        identifier: 'ENG-1',
                        viewNames: [
                            'Urgent',
                            'Mine',
                        ],
                    },
                    {
                        identifier: 'FLX-42',
                        viewNames: [
                            'Today',
                        ],
                    },
                ]),
            }),
            [
                'ENG-1 is in the Linear views "Urgent", "Mine".',
                'FLX-42 is in the Linear view "Today".',
            ],
        );
    });

    it('uses the singular for one view and the first issue for a repeated identifier', () => {
        assert.deepEquals(
            linearPriorityReasons.findReasons({
                names: [
                    'feature/eng-2',
                ],
                context: createContext([
                    {
                        identifier: 'ENG-2',
                        viewNames: [
                            'First',
                        ],
                    },
                    {
                        identifier: 'ENG-2',
                        viewNames: [
                            'Second',
                        ],
                    },
                ]),
            }),
            [
                'ENG-2 is in the Linear view "First".',
            ],
        );
    });

    it('finds nothing for a ticket outside the priority views', () => {
        assert.deepEquals(
            linearPriorityReasons.findReasons({
                names: [
                    'ENG-3',
                ],
                context: createContext([
                    {
                        identifier: 'ENG-1',
                        viewNames: [
                            'Urgent',
                        ],
                    },
                ]),
            }),
            [],
        );
    });
});
