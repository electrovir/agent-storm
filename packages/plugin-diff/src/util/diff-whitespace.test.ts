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

    it('folds whitespace present only in the new file', () => {
        assert.strictEquals(
            foldWhitespaceOnlyChanges({
                oldContent: 'first\nkeep\nold',
                newContent: 'first\r\n\tkeep\u00a0\r\nnew',
            }),
            'first\r\n\tkeep\u00a0\r\nold',
        );
    });
    it('folds aligned whitespace after insertions and deletions while keeping the old lines', () => {
        assert.strictEquals(
            foldWhitespaceOnlyChanges({
                oldContent: 'begin\ndelete me\n  keep A\noriginal text\n  keep B\nend',
                newContent: 'begin\nkeep A\nreplace text\nadded line\nkeep B\nend',
            }),
            'begin\ndelete me\nkeep A\noriginal text\nkeep B\nend',
        );
    });
    it('folds whitespace immediately before an unchanged tail shifted by a deletion', () => {
        assert.strictEquals(
            foldWhitespaceOnlyChanges({
                oldContent: 'delete me\n  keep\nstable\n',
                newContent: 'keep\nstable\n',
            }),
            'delete me\nkeep\nstable\n',
        );
    });
});
