import {assert, assertWrap} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {chunkSelectionAtLine} from './diff-selection-at-line.js';

describe(chunkSelectionAtLine.name, () => {
    it('reuses a hunk layout until the whitespace setting or file contents change', () => {
        const request = {
            content: {
                oldContent: 'first\n  unchanged\nlast',
                newContent: 'first\nunchanged\nlast',
            },
            hideWhitespace: false,
            lineNumber: 2,
            isRemovedLine: false,
        };
        const first = assertWrap.isDefined(chunkSelectionAtLine(request));
        const repeated = assertWrap.isDefined(chunkSelectionAtLine(request));
        assert.strictEquals(repeated.oldText, first.oldText);
        assert.strictEquals(repeated.newText, first.newText);

        assert.isUndefined(
            chunkSelectionAtLine({
                ...request,
                hideWhitespace: true,
            }),
        );
        const edited = assertWrap.isDefined(
            chunkSelectionAtLine({
                ...request,
                content: {
                    ...request.content,
                    newContent: 'first\nedited\nlast',
                },
                hideWhitespace: true,
            }),
        );
        assert.strictEquals(edited.newText.line(2).text, 'edited');
    });

    it('finds separate addition and deletion hunks and leaves the lines between them unselected', () => {
        const content = {
            oldContent: 'start\nremoved\nalpha\nbravo\ncharlie\ndelta\necho\nend',
            newContent: 'start\nalpha\nbravo\ncharlie\ndelta\necho\nadded\nend',
        };
        const requests = [
            {
                lineNumber: 2,
                isRemovedLine: true,
            },
            {
                lineNumber: 2,
                isRemovedLine: false,
            },
            {
                lineNumber: 7,
                isRemovedLine: false,
            },
            {
                lineNumber: 7,
                isRemovedLine: true,
            },
        ];
        assert.deepEquals(
            requests.map((request) => {
                const selection = chunkSelectionAtLine({
                    content,
                    hideWhitespace: false,
                    ...request,
                });
                const chunk = selection?.selections[0]?.chunk;
                if (!selection || !chunk) {
                    return undefined;
                }
                return request.isRemovedLine
                    ? selection.oldText.sliceString(chunk.fromA, chunk.endA)
                    : selection.newText.sliceString(chunk.fromB, chunk.endB);
            }),
            [
                'removed',
                undefined,
                'added',
                undefined,
            ],
        );
    });
});
