import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {foldWhitespaceOnlyChanges} from './diff-whitespace.js';

describe(foldWhitespaceOnlyChanges.name, () => {
    it('replaces an old line that differs only in spacing with the new line', () => {
        assert.strictEquals(
            foldWhitespaceOnlyChanges({
                oldContent: 'a\n  b\nc',
                newContent: 'a\nb\nc',
            }),
            'a\nb\nc',
        );
    });
    it('keeps the old text of a line with a real change', () => {
        assert.strictEquals(
            foldWhitespaceOnlyChanges({
                oldContent: 'a\n b\nc',
                newContent: 'a\nb\nd',
            }),
            'a\nb\nc',
        );
    });
    it('keeps the old line count when lines are inserted or deleted', () => {
        const oldContent = 'a\nb\nc\nd';
        const folded = foldWhitespaceOnlyChanges({
            oldContent,
            newContent: 'a\nx\ny\nd\ne',
        });
        assert.isLengthExactly(folded.split('\n'), oldContent.split('\n').length);
    });
});
