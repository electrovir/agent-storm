import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {endBlockQuotesAtUnquotedLines} from './markdown-block-quote.js';

describe(endBlockQuotesAtUnquotedLines.name, () => {
    it('ends a quote at the first unquoted line', () => {
        assert.strictEquals(
            endBlockQuotesAtUnquotedLines('> one\n> two\nafter\nmore'),
            '> one\n> two\n\nafter\nmore',
        );
    });
    it('leaves quote lines inside a code block alone', () => {
        assert.strictEquals(
            endBlockQuotesAtUnquotedLines('```\n> code\nmore\n```'),
            '```\n> code\nmore\n```',
        );
    });
});
