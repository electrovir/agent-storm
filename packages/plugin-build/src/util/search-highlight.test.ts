import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {renderHighlighted, splitSearchMatches, splitSearchTerms} from './search-highlight.js';

describe(splitSearchTerms.name, () => {
    it('reads lowercase terms separated by Unicode and ASCII whitespace', () => {
        assert.deepEquals(
            [
                splitSearchTerms('\u00a0 LOG\t EDIT\n[X]\u2003'),
                splitSearchTerms('\r\t\u00a0'),
            ],
            [
                [
                    'log',
                    'edit',
                    '[x]',
                ],
                [],
            ],
        );
    });
});

describe(renderHighlighted.name, () => {
    it('uses plain text for blank queries, empty labels, and labels without matches', () => {
        const label = 'Fix <input> & buttons';
        assert.deepEquals(
            [
                renderHighlighted({
                    text: label,
                    searchTerms: splitSearchTerms(' \t\n'),
                }),
                renderHighlighted({
                    text: '',
                    searchTerms: ['fix'],
                }),
                renderHighlighted({
                    text: label,
                    searchTerms: splitSearchTerms('terminal log'),
                }),
            ],
            [
                label,
                '',
                label,
            ],
        );
    });
});

describe(splitSearchMatches.name, () => {
    it('joins adjacent matches of one term and keeps later runs in order', () => {
        assert.deepEquals(
            splitSearchMatches({
                text: '1212 and 12',
                searchTerms: ['12'],
            }),
            [
                {
                    text: '1212',
                    isMatch: true,
                },
                {
                    text: ' and ',
                    isMatch: false,
                },
                {
                    text: '12',
                    isMatch: true,
                },
            ],
        );
    });

    it('marks every match of every term, ignoring case', () => {
        assert.deepEquals(
            splitSearchMatches({
                text: 'Fix Login logs',
                searchTerms: splitSearchTerms('  LOG fix '),
            }),
            [
                {
                    text: 'Fix',
                    isMatch: true,
                },
                {
                    text: ' ',
                    isMatch: false,
                },
                {
                    text: 'Log',
                    isMatch: true,
                },
                {
                    text: 'in ',
                    isMatch: false,
                },
                {
                    text: 'log',
                    isMatch: true,
                },
                {
                    text: 's',
                    isMatch: false,
                },
            ],
        );
    });
    it('joins overlapping matches into one run', () => {
        assert.deepEquals(
            splitSearchMatches({
                text: 'cat dog',
                searchTerms: [
                    'ca',
                    'at',
                ],
            }),
            [
                {
                    text: 'cat',
                    isMatch: true,
                },
                {
                    text: ' dog',
                    isMatch: false,
                },
            ],
        );
    });

    it('joins adjacent matches from out-of-order terms and skips empty terms', () => {
        assert.deepEquals(
            splitSearchMatches({
                text: 'before CatDog after',
                searchTerms: [
                    'dog',
                    '',
                    'cat',
                ],
            }),
            [
                {
                    text: 'before ',
                    isMatch: false,
                },
                {
                    text: 'CatDog',
                    isMatch: true,
                },
                {
                    text: ' after',
                    isMatch: false,
                },
            ],
        );
    });

    it('matches literal terms on each row and follows edits to a reused term list', () => {
        const searchTerms = [
            'a+b',
            '[x]',
        ];
        function readMatches(text: string) {
            return splitSearchMatches({
                text,
                searchTerms,
            })
                .filter(({isMatch}) => isMatch)
                .map((run) => run.text);
        }

        assert.deepEquals(
            [
                readMatches('A+B aab'),
                readMatches('a+b [X]'),
            ],
            [
                ['A+B'],
                [
                    'a+b',
                    '[X]',
                ],
            ],
        );

        searchTerms[0] = 'aab';
        searchTerms.length = 1;
        assert.deepEquals(readMatches('a+b [X] aab'), ['aab']);
    });
});
