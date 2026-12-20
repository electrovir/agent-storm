import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ComposerCommandKind, ComposerCommandSource} from '../build-api.js';
import {
    detectComposerMenuTrigger,
    findComposerCompletionHint,
    insertComposerCommand,
    insertComposerPath,
    listComposerMenuCommands,
    listComposerMenuPaths,
    measureShellCommandPrefix,
    parseShellCommand,
    splitComposerCommandMentions,
} from './composer-commands.js';

function createCommand(
    name: string,
    kind: ComposerCommandKind,
    source = ComposerCommandSource.Personal,
) {
    return {
        name,
        description: '',
        argumentHint: '',
        kind,
        source,
    };
}

describe(`${detectComposerMenuTrigger.name} commands and skills`, () => {
    it('finds the word at the caret', () => {
        assert.deepEquals(
            [
                detectComposerMenuTrigger({
                    text: 'run /rev now',
                    cursor: 8,
                }),
                detectComposerMenuTrigger({
                    text: 'use\u00a0$dep',
                    cursor: 8,
                }),
            ],
            [
                {
                    trigger: {
                        kind: ComposerCommandKind.Command,
                        query: 'rev',
                        rangeStart: 4,
                        rangeEnd: 8,
                    },
                },
                {
                    trigger: {
                        kind: ComposerCommandKind.Skill,
                        query: 'dep',
                        rangeStart: 4,
                        rangeEnd: 8,
                    },
                },
            ],
        );
    });

    it('opens the skill menu once the caret is past a supplementary currency sign', () => {
        const text = '\u{11fdd}review';
        assert.deepEquals(
            [
                detectComposerMenuTrigger({
                    text,
                    cursor: 1,
                }),
                detectComposerMenuTrigger({
                    text,
                    cursor: 2,
                }),
            ],
            [
                undefined,
                {
                    trigger: {
                        kind: ComposerCommandKind.Skill,
                        query: '',
                        rangeStart: 0,
                        rangeEnd: 2,
                    },
                },
            ],
        );
    });

    it('ignores paths and amounts', () => {
        assert.deepEquals(
            [
                detectComposerMenuTrigger({
                    text: '/usr/bin',
                    cursor: 3,
                }),
                detectComposerMenuTrigger({
                    text: 'load /config\\example',
                    cursor: 10,
                }),
                detectComposerMenuTrigger({
                    text: 'costs $10k',
                    cursor: 10,
                }),
            ],
            [
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});

describe(listComposerMenuCommands.name, () => {
    const commands = [
        createCommand('compact', ComposerCommandKind.Command, ComposerCommandSource.BuiltIn),
        createCommand('code-review', ComposerCommandKind.Skill),
        createCommand('review', ComposerCommandKind.Skill, ComposerCommandSource.Repo),
    ];

    it('ranks exact and prefix matches first', () => {
        assert.deepEquals(
            listComposerMenuCommands({
                commands,
                trigger: {
                    kind: ComposerCommandKind.Command,
                    query: 'rev',
                    rangeStart: 0,
                    rangeEnd: 4,
                },
            }).map((command) => command.name),
            [
                'review',
                'code-review',
            ],
        );
    });

    it('lets an exact description outrank a long name with the same prefix', () => {
        const nameMatch = createCommand(
            'review-inactive-branches-from-local-checkouts',
            ComposerCommandKind.Skill,
        );
        const descriptionMatch = {
            ...createCommand(
                'review-local-and-remote-branches-and-summarize-all-open-conversations',
                ComposerCommandKind.Skill,
            ),
            description: 'Review',
        };
        assert.deepEquals(
            listComposerMenuCommands({
                commands: [
                    nameMatch,
                    descriptionMatch,
                ],
                trigger: {
                    kind: ComposerCommandKind.Skill,
                    query: 'review',
                    rangeStart: 0,
                    rangeEnd: 7,
                },
            }),
            [
                descriptionMatch,
                nameMatch,
            ],
        );
    });

    it('matches command and skill origin labels independently for each query', () => {
        const candidates = [
            ...commands,
            createCommand('summarize', ComposerCommandKind.Skill),
            createCommand('save', ComposerCommandKind.Command),
        ];
        assert.deepEquals(
            [
                'SKILL',
                'command',
            ].map((query) => {
                return listComposerMenuCommands({
                    commands: candidates,
                    trigger: {
                        kind: ComposerCommandKind.Command,
                        query,
                        rangeStart: 0,
                        rangeEnd: query.length + 1,
                    },
                }).map(({name}) => name);
            }),
            [
                [
                    'review',
                    'code-review',
                    'summarize',
                ],
                [
                    'save',
                    'compact',
                ],
            ],
        );
    });

    it('lists built-in commands after the repo and personal ones', () => {
        assert.deepEquals(
            listComposerMenuCommands({
                commands,
                trigger: {
                    kind: ComposerCommandKind.Command,
                    query: '',
                    rangeStart: 0,
                    rangeEnd: 1,
                },
            }).map((command) => command.name),
            [
                'review',
                'code-review',
                'compact',
            ],
        );
    });

    it('lists commands only at the start of the message', () => {
        assert.deepEquals(
            listComposerMenuCommands({
                commands,
                trigger: {
                    kind: ComposerCommandKind.Command,
                    query: '',
                    rangeStart: 5,
                    rangeEnd: 6,
                },
            }).map((command) => command.name),
            [
                'review',
                'code-review',
            ],
        );
    });
});

describe(splitComposerCommandMentions.name, () => {
    it('pairs known skills anywhere and commands only first', () => {
        const review = createCommand('review', ComposerCommandKind.Skill);
        const clear = createCommand('clear', ComposerCommandKind.Command);
        assert.deepEquals(
            splitComposerCommandMentions({
                text: '/clear then $review /review /clear\n$nope',
                commands: [
                    review,
                    clear,
                ],
            }),
            [
                {
                    text: '/clear',
                    command: clear,
                },
                {
                    text: ' then ',
                    command: undefined,
                },
                {
                    text: '$review',
                    command: review,
                },
                {
                    text: ' ',
                    command: undefined,
                },
                {
                    text: '/review',
                    command: review,
                },
                {
                    text: ' /clear\n$nope',
                    command: undefined,
                },
            ],
        );
    });

    it('keeps list order for commands and skills with the same name', () => {
        const command = createCommand('review', ComposerCommandKind.Command);
        const repoSkill = createCommand(
            'review',
            ComposerCommandKind.Skill,
            ComposerCommandSource.Repo,
        );
        const personalSkill = createCommand('review', ComposerCommandKind.Skill);
        const commands = [
            command,
            repoSkill,
            personalSkill,
        ];

        assert.deepEquals(
            [
                commands,
                [
                    personalSkill,
                    ...commands,
                ],
            ].map((commandList) => {
                return splitComposerCommandMentions({
                    text: '/review $review /review',
                    commands: commandList,
                }).flatMap(({command}) => (command ? [command] : []));
            }),
            [
                [
                    command,
                    repoSkill,
                    repoSkill,
                ],
                [
                    personalSkill,
                    personalSkill,
                    personalSkill,
                ],
            ],
        );
    });
});

describe(insertComposerCommand.name, () => {
    it('inserts a skill with its sign and reuses the following space', () => {
        assert.deepEquals(
            insertComposerCommand({
                text: 'use $re now',
                trigger: {
                    kind: ComposerCommandKind.Skill,
                    query: 're',
                    rangeStart: 4,
                    rangeEnd: 7,
                },
                command: createCommand('review', ComposerCommandKind.Skill),
            }),
            {
                text: 'use $review now',
                cursor: 12,
            },
        );
    });
});

describe(findComposerCompletionHint.name, () => {
    const trigger = {
        kind: ComposerCommandKind.Command,
        query: 'Re',
        rangeStart: 0,
        rangeEnd: 3,
    };

    it('finishes only a name the typed word starts, ignoring case', () => {
        assert.deepEquals(
            [
                findComposerCompletionHint({
                    text: '/Re now',
                    trigger,
                    prefix: '/',
                    name: 'review',
                }),
                findComposerCompletionHint({
                    text: '/Re',
                    trigger,
                    prefix: '/',
                    name: 'vir-review',
                }),
            ],
            [
                {
                    kept: '/Re',
                    completion: 'view',
                    isTypedWordKept: true,
                },
                undefined,
            ],
        );
    });

    it('replaces the typed word with any name, keeping the sign, when asked to', () => {
        assert.deepEquals(
            [
                findComposerCompletionHint({
                    text: '/Re',
                    trigger,
                    prefix: '/',
                    name: 'vir-review',
                    replacesTypedWord: true,
                }),
                findComposerCompletionHint({
                    text: '/',
                    trigger: {
                        ...trigger,
                        query: '',
                        rangeEnd: 1,
                    },
                    prefix: '$',
                    name: 'review',
                    replacesTypedWord: true,
                }),
            ],
            [
                {
                    kept: '/',
                    completion: 'vir-review',
                    isTypedWordKept: false,
                },
                {
                    kept: '$',
                    completion: 'review',
                    isTypedWordKept: false,
                },
            ],
        );
    });

    it('shows nothing once the typed word is the whole name', () => {
        assert.isUndefined(
            findComposerCompletionHint({
                text: '/review',
                trigger: {
                    ...trigger,
                    rangeEnd: 7,
                },
                prefix: '/',
                name: 'review',
            }),
        );
    });
});

describe(`${detectComposerMenuTrigger.name} file suggestions`, () => {
    it('splits the `@` word at the caret into its folder and the name being typed', () => {
        assert.deepEquals(
            [
                detectComposerMenuTrigger({
                    text: 'see\t@../app/src/ut',
                    cursor: 18,
                }),
                detectComposerMenuTrigger({
                    text: '@',
                    cursor: 1,
                }),
            ],
            [
                {
                    pathTrigger: {
                        folder: '../app/src/',
                        query: 'ut',
                        rangeStart: 4,
                        rangeEnd: 18,
                    },
                },
                {
                    pathTrigger: {
                        folder: '',
                        query: '',
                        rangeStart: 0,
                        rangeEnd: 1,
                    },
                },
            ],
        );
    });

    it('ignores an `@` inside a word', () => {
        assert.isUndefined(
            detectComposerMenuTrigger({
                text: 'mail me@example.com',
                cursor: 19,
            }),
        );
    });
});

describe(listComposerMenuPaths.name, () => {
    const entries = [
        {
            name: 'utils.ts',
            isFolder: false,
        },
        {
            name: 'util',
            isFolder: true,
        },
        {
            name: 'test-utils',
            isFolder: true,
        },
        {
            name: '.env',
            isFolder: false,
        },
        {
            name: 'README.md',
            isFolder: false,
        },
    ];
    const trigger = {
        folder: '',
        query: '',
        rangeStart: 0,
        rangeEnd: 1,
    };

    it('lists folders first and hides dot files until the query starts with a dot', () => {
        assert.deepEquals(
            [
                listComposerMenuPaths({
                    entries,
                    trigger,
                }),
                listComposerMenuPaths({
                    entries,
                    trigger: {
                        ...trigger,
                        query: '.',
                    },
                }),
            ].map((paths) => paths.map((entry) => entry.name)),
            [
                [
                    'test-utils',
                    'util',
                    'README.md',
                    'utils.ts',
                ],
                [
                    '.env',
                    'utils.ts',
                    'README.md',
                ],
            ],
        );
    });

    it('ranks names starting with the query first', () => {
        assert.deepEquals(
            listComposerMenuPaths({
                entries,
                trigger: {
                    ...trigger,
                    query: 'Util',
                },
            }).map((entry) => entry.name),
            [
                'util',
                'utils.ts',
                'test-utils',
            ],
        );
    });

    it('scores a word-boundary match after an earlier substring', () => {
        assert.deepEquals(
            listComposerMenuPaths({
                entries: [
                    'cleanup-up',
                    'cleanup',
                    'sample-up',
                ].map((name) => {
                    return {
                        name,
                        isFolder: false,
                    };
                }),
                trigger: {
                    ...trigger,
                    query: 'up',
                },
            }).map(({name}) => name),
            [
                'cleanup',
                'sample-up',
                'cleanup-up',
            ],
        );
    });

    it('ranks fuzzy matches and requires each repeated letter', () => {
        assert.deepEquals(
            listComposerMenuPaths({
                entries: [
                    'report.ts',
                    'append-report.ts',
                    'prep-report.ts',
                    'paper-report.ts',
                ].map((name) => {
                    return {
                        name,
                        isFolder: false,
                    };
                }),
                trigger: {
                    ...trigger,
                    query: 'PPR',
                },
            }).map((entry) => entry.name),
            [
                'paper-report.ts',
                'prep-report.ts',
                'append-report.ts',
            ],
        );
    });
});

describe(insertComposerPath.name, () => {
    const trigger = {
        folder: 'src/',
        query: 'ut',
        rangeStart: 4,
        rangeEnd: 11,
    };
    const folder = {
        name: 'util',
        isFolder: true,
    };

    it('opens a folder without ending the word, and ends it otherwise', () => {
        assert.deepEquals(
            [
                insertComposerPath({
                    text: 'see @src/ut',
                    trigger,
                    entry: folder,
                    opensFolder: true,
                }),
                insertComposerPath({
                    text: 'see @src/ut',
                    trigger,
                    entry: folder,
                }),
                insertComposerPath({
                    text: 'see @src/ut now',
                    trigger,
                    entry: {
                        name: 'utils.ts',
                        isFolder: false,
                    },
                    opensFolder: true,
                }),
            ],
            [
                {
                    text: 'see @src/util/',
                    cursor: 14,
                },
                {
                    text: 'see @src/util/ ',
                    cursor: 15,
                },
                {
                    text: 'see @src/utils.ts now',
                    cursor: 18,
                },
            ],
        );
    });
});

describe(parseShellCommand.name, () => {
    it('reads the command after a leading `!`', () => {
        assert.deepEquals(
            [
                '!ls -la',
                '  ! git status ',
                '!echo one\necho two',
            ].map(parseShellCommand),
            [
                'ls -la',
                'git status',
                'echo one\necho two',
            ],
        );
    });

    it('ignores other messages and a bare `!`', () => {
        assert.deepEquals(
            [
                'Run !ls',
                '!',
                '!   ',
            ].map(parseShellCommand),
            [
                undefined,
                undefined,
                undefined,
            ],
        );
    });
});

describe(measureShellCommandPrefix.name, () => {
    it('counts through the leading `!`', () => {
        assert.deepEquals(
            [
                '!ls',
                '  !',
                'say !hi',
            ].map(measureShellCommandPrefix),
            [
                1,
                3,
                0,
            ],
        );
    });
});
