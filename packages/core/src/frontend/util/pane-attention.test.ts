import {toPaneGroupKey} from '@agent-storm/common';
import {assert, checkWrap} from '@augment-vir/assert';
import {getObjectTypedEntries, typedObjectFromEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {defineShape} from 'object-shape-tester';
import {groupPaneAttentionScopes} from './pane-attention.js';
import {PaneAttention, type AppContext} from './plugin-api.js';

const panes = [
    {
        id: 'chat',
        tabStateShape: defineShape({
            attention: '',
        }),
        findAttention({tabState}: Readonly<{tabState: Readonly<{attention: string}>}>) {
            return checkWrap.isEnumValue(tabState.attention, PaneAttention);
        },
    },
];

function createTabs(attention: PaneAttention | '') {
    return {
        chat: {
            id: 'chat',
            kind: 'chat',
            state: {
                attention,
            },
        },
    };
}

function createContext(tabsByScope: Readonly<Record<string, ReturnType<typeof createTabs>>>) {
    return {
        panes,
        uiLayout: {
            value: {
                layout: {
                    tabLayouts: typedObjectFromEntries(
                        getObjectTypedEntries(tabsByScope).map(
                            ([
                                scope,
                                tabs,
                            ]) => {
                                return [
                                    toPaneGroupKey({
                                        folder: '/repo',
                                        scope,
                                    }),
                                    {
                                        tabs,
                                    },
                                ];
                            },
                        ),
                    ),
                },
            },
        },
    } satisfies Record<string, unknown> as unknown as AppContext;
}

describe(groupPaneAttentionScopes.name, () => {
    const context = createContext({
        reply: createTabs(PaneAttention.NewReply),
        question: createTabs(PaneAttention.Question),
    });

    it('orders attentions by priority and lists the less urgent scopes', () => {
        assert.deepEquals(groupPaneAttentionScopes(context), [
            {
                attention: PaneAttention.Question,
                scopes: new Set([
                    'question',
                ]),
                laterScopes: [
                    new Set([
                        'reply',
                    ]),
                ],
            },
            {
                attention: PaneAttention.NewReply,
                scopes: new Set([
                    'reply',
                ]),
                laterScopes: undefined,
            },
        ]);
    });
    it('leaves out excluded scopes', () => {
        assert.deepEquals(
            groupPaneAttentionScopes(context, (scope) => scope === 'reply'),
            [
                {
                    attention: PaneAttention.NewReply,
                    scopes: new Set([
                        'reply',
                    ]),
                    laterScopes: undefined,
                },
            ],
        );
    });
    it('returns undefined when no tab waits on the user', () => {
        assert.isUndefined(
            groupPaneAttentionScopes(
                createContext({
                    idle: createTabs(''),
                }),
            ),
        );
    });
    it('reads the new scope when the same tabs move to another pane group', () => {
        const tabs = createTabs(PaneAttention.Question);

        assert.deepEquals(
            [
                'before',
                'after',
            ].map((scope) => {
                return groupPaneAttentionScopes(
                    createContext({
                        [scope]: tabs,
                    }),
                )?.[0]?.scopes;
            }),
            [
                new Set([
                    'before',
                ]),
                new Set([
                    'after',
                ]),
            ],
        );
    });
});
