import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ComposerCommandKind, ComposerCommandSource} from '../build-api.js';
import {
    detectComposerTrigger,
    findComposerCompletionHint,
    insertComposerCommand,
    listComposerMenuCommands,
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

describe(detectComposerTrigger.name, () => {
    it('finds the word at the caret', () => {
        assert.deepEquals(
            [
                detectComposerTrigger({
                    text: 'run /rev now',
                    cursor: 8,
                }),
                detectComposerTrigger({
                    text: 'use $dep',
                    cursor: 8,
                }),
            ],
            [
                {
                    kind: ComposerCommandKind.Command,
                    query: 'rev',
                    rangeStart: 4,
                    rangeEnd: 8,
                },
                {
                    kind: ComposerCommandKind.Skill,
                    query: 'dep',
                    rangeStart: 4,
                    rangeEnd: 8,
                },
            ],
        );
    });

    it('ignores paths and amounts', () => {
        assert.deepEquals(
            [
                detectComposerTrigger({
                    text: '/usr/bin',
                    cursor: 3,
                }),
                detectComposerTrigger({
                    text: 'costs $10k',
                    cursor: 10,
                }),
            ],
            [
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
                    command: createCommand('review', ComposerCommandKind.Command),
                }),
                findComposerCompletionHint({
                    text: '/Re',
                    trigger,
                    command: createCommand('vir-review', ComposerCommandKind.Command),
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
                    command: createCommand('vir-review', ComposerCommandKind.Command),
                    replacesTypedWord: true,
                }),
                findComposerCompletionHint({
                    text: '/',
                    trigger: {
                        ...trigger,
                        query: '',
                        rangeEnd: 1,
                    },
                    command: createCommand('review', ComposerCommandKind.Skill),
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
                command: createCommand('review', ComposerCommandKind.Command),
            }),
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
