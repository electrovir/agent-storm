import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {splitSearchMatches, splitSearchTerms} from './search-highlight.js';

describe(splitSearchMatches.name, () => {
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
});
