import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    botInfoShape,
    botRepoShape,
    toBotScope,
    toBotsConfigScope,
    type BotInfo,
    type BotRepo,
} from '../bots-api.js';
import {findBotsTargetByScope, findSelectedBotsTarget} from './bots-targets.js';

function createBot(botId: string): BotInfo {
    return {
        ...botInfoShape.default,
        botId,
    };
}

function createRepo({
    repoId,
    botIds,
    ...overrides
}: Readonly<
    Partial<BotRepo> & {
        repoId: string;
        botIds: ReadonlyArray<string>;
    }
>): BotRepo {
    return {
        ...botRepoShape.default,
        isInstalled: true,
        ...overrides,
        repoId,
        bots: botIds.map(createBot),
    };
}

describe(findSelectedBotsTarget.name, () => {
    it('finds the bot for a question even after another AI thread started', () => {
        const repo = createRepo({
            repoId: 'repo',
            botIds: ['other'],
        });
        assert.strictEquals(
            findSelectedBotsTarget({
                repos: [
                    {
                        ...repo,
                        bots: [
                            ...repo.bots,
                            {
                                ...createBot('wanted'),
                                aiThreadIds: [
                                    'newer',
                                    'asking',
                                ],
                            },
                        ],
                    },
                ],
                selectedId: 'asking',
            })?.bot?.botId,
            'wanted',
        );
    });

    it('prefers a bot id in a later installed repo over a repo id match in an earlier one', () => {
        const repos = [
            createRepo({
                repoId: 'wanted',
                botIds: [],
            }),
            createRepo({
                repoId: 'later',
                botIds: ['wanted'],
            }),
        ];
        const target = findSelectedBotsTarget({
            repos,
            selectedId: 'wanted',
        });
        assert.deepEquals(
            [
                target?.repo.repoId,
                target?.bot?.botId,
                target?.scope,
            ],
            [
                'later',
                'wanted',
                toBotScope('wanted'),
            ],
        );
    });

    it('ignores a repo that is not installed', () => {
        assert.isUndefined(
            findSelectedBotsTarget({
                repos: [
                    createRepo({
                        repoId: 'repo',
                        botIds: ['bot'],
                        isInstalled: false,
                    }),
                ],
                selectedId: 'repo',
            }),
        );
    });

    it("opens a repo id on its first bot, or on its config when the bots didn't list", () => {
        const [
            withBots,
            withListError,
        ] = [
            createRepo({
                repoId: 'repo',
                botIds: [
                    'first',
                    'second',
                ],
            }),
            createRepo({
                repoId: 'repo',
                botIds: ['first'],
                listError: 'not installed',
            }),
        ].map((repo) => {
            return findSelectedBotsTarget({
                repos: [repo],
                selectedId: 'repo',
            });
        });
        assert.deepEquals(
            [
                withBots?.bot?.botId,
                withListError?.bot,
                withListError?.scope,
            ],
            [
                'first',
                undefined,
                toBotsConfigScope('repo'),
            ],
        );
    });
});

describe(findBotsTargetByScope.name, () => {
    const repos = [
        createRepo({
            repoId: 'repo',
            botIds: ['bot'],
        }),
    ];

    it("matches a bot's scope or a repo's config scope", () => {
        assert.deepEquals(
            [
                toBotScope('bot'),
                toBotsConfigScope('repo'),
            ].map((scope) => {
                const target = findBotsTargetByScope({
                    repos,
                    scope,
                });
                return [
                    target?.bot?.botId,
                    target?.scope,
                ];
            }),
            [
                [
                    'bot',
                    toBotScope('bot'),
                ],
                [
                    undefined,
                    toBotsConfigScope('repo'),
                ],
            ],
        );
    });

    it('finds nothing for an unknown scope', () => {
        assert.isUndefined(
            findBotsTargetByScope({
                repos,
                scope: 'unknown',
            }),
        );
    });
});
