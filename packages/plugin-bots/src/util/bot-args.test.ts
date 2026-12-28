import {type BotArg} from '@agent-storm/bot/src/protocol.js';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ArgValueType} from 'cli-vir';
import {findMissingBotArgs, setBotArgValue, toBotArgv} from './bot-args.js';

const baseArg: Readonly<BotArg> = {
    name: 'folder',
    description: '',
    isRequired: true,
    type: ArgValueType.String,
    choices: undefined,
};

const args: ReadonlyArray<Readonly<BotArg>> = [
    baseArg,
    {
        ...baseArg,
        name: 'limit',
        isRequired: false,
        type: ArgValueType.Number,
    },
    {
        ...baseArg,
        name: 'verbose',
        isRequired: false,
        type: ArgValueType.Boolean,
    },
];

describe(findMissingBotArgs.name, () => {
    it('lists required args left unset or empty', () => {
        assert.deepEquals(
            [
                findMissingBotArgs({
                    args,
                    argValues: undefined,
                }),
                findMissingBotArgs({
                    args,
                    argValues: {
                        folder: '',
                    },
                }),
                findMissingBotArgs({
                    args,
                    argValues: {
                        folder: '/questions',
                    },
                }),
            ],
            [
                [
                    'folder',
                ],
                [
                    'folder',
                ],
                [],
            ],
        );
    });
});

describe(toBotArgv.name, () => {
    it('passes set values as flags and drops unset and unknown ones', () => {
        assert.deepEquals(
            toBotArgv({
                args,
                argValues: {
                    folder: '/my questions',
                    limit: 0,
                    verbose: true,
                    removed: 'gone',
                },
            }),
            [
                '--folder=/my questions',
                '--limit=0',
                '--verbose',
            ],
        );
    });
    it('leaves out a false boolean', () => {
        assert.deepEquals(
            toBotArgv({
                args,
                argValues: {
                    verbose: false,
                },
            }),
            [],
        );
    });
});

describe(setBotArgValue.name, () => {
    it('replaces one value and keeps the others', () => {
        assert.deepEquals(
            setBotArgValue({
                argValues: {
                    folder: '/old',
                    limit: 3,
                },
                name: 'folder',
                value: '/new',
            }),
            {
                limit: 3,
                folder: '/new',
            },
        );
    });
    it('removes a value that was cleared', () => {
        assert.deepEquals(
            setBotArgValue({
                argValues: {
                    folder: '/old',
                    limit: 3,
                },
                name: 'folder',
                value: undefined,
            }),
            {
                limit: 3,
            },
        );
    });
});
