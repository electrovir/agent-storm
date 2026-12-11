import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {DiffLineType, parseDiffHunkTail} from './diff-hunk-tail.js';

describe(parseDiffHunkTail.name, () => {
    it('numbers each side from the header and keeps only the last lines', () => {
        assert.deepEquals(
            parseDiffHunkTail(
                [
                    '@@ -10,4 +20,5 @@ function example() {',
                    ' kept',
                    '-removed',
                    '+added one',
                    '+added two',
                    ' last',
                ].join('\n'),
            ),
            [
                {
                    type: DiffLineType.Removed,
                    oldLineNumber: 11,
                    newLineNumber: undefined,
                    text: 'removed',
                },
                {
                    type: DiffLineType.Added,
                    oldLineNumber: undefined,
                    newLineNumber: 21,
                    text: 'added one',
                },
                {
                    type: DiffLineType.Added,
                    oldLineNumber: undefined,
                    newLineNumber: 22,
                    text: 'added two',
                },
                {
                    type: DiffLineType.Context,
                    oldLineNumber: 12,
                    newLineNumber: 23,
                    text: 'last',
                },
            ],
        );
    });

    it('skips no-newline markers and starts at line 1 without a header', () => {
        assert.deepEquals(parseDiffHunkTail('not a header\n+one\n\\ No newline at end of file'), [
            {
                type: DiffLineType.Added,
                oldLineNumber: undefined,
                newLineNumber: 1,
                text: 'one',
            },
        ]);
    });
});
