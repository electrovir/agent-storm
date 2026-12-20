import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {Chunk} from '@codemirror/merge';
import {EditorState, Text} from '@codemirror/state';
import {diffConfig} from '../../util/vscode-diff.js';
import {chunkSelectionsAtPointer, stageScopeLabel, toLineRange} from './diff-selection.js';

describe(stageScopeLabel.name, () => {
    it('counts lines across additions and uses hunks when a replacement is included', () => {
        const contextLines = [
            'unchanged one',
            'unchanged two',
            'unchanged three',
        ];
        const oldText = Text.of([
            'start',
            ...contextLines,
            'prior version',
            'end',
        ]);
        const labels = [
            [
                'prior version',
                'second addition',
            ],
            [
                'replacement',
            ],
        ].map((changedLines) => {
            const newText = Text.of([
                'start',
                'first addition',
                ...contextLines,
                ...changedLines,
                'end',
            ]);
            return stageScopeLabel(
                chunkSelectionsAtPointer({
                    view: {
                        state: EditorState.create({
                            doc: newText,
                            selection: {
                                anchor: 0,
                                head: newText.length,
                            },
                        }),
                        posAtCoords() {
                            return 0;
                        },
                    },
                    chunks: Chunk.build(oldText, newText, diffConfig),
                    event: {
                        clientX: 0,
                        clientY: 0,
                    },
                    oldText,
                }),
            );
        });

        assert.deepEquals(labels, [
            {
                text: '2 lines',
                isSingular: false,
            },
            {
                text: '2 hunks',
                isSingular: false,
            },
        ]);
    });
});

describe(chunkSelectionsAtPointer.name, () => {
    it('keeps the selected line range in an addition without a final newline', () => {
        const oldText = Text.of(['']);
        const newText = Text.of([
            'first line',
            'selected line',
            'last line',
        ]);
        const anchor = newText.line(2).from;
        const selections = chunkSelectionsAtPointer({
            view: {
                state: EditorState.create({
                    doc: newText,
                    selection: {
                        anchor,
                        head: newText.line(3).from,
                    },
                }),
                posAtCoords() {
                    return anchor;
                },
            },
            chunks: Chunk.build(oldText, newText),
            event: {
                clientX: 0,
                clientY: 0,
            },
            oldText,
        });

        assert.deepEquals(
            {
                ranges: selections.map(({newLines}) => newLines),
                label: stageScopeLabel(selections).text,
            },
            {
                ranges: [
                    {
                        from: 1,
                        to: 2,
                    },
                ],
                label: 'line',
            },
        );
    });

    it('includes a deletion at the selection start and excludes a replacement at its end', () => {
        const contextLines = [
            'keep one',
            'keep two',
        ];
        const oldText = Text.of([
            'before',
            'removed',
            ...contextLines,
            'old value',
            'tail',
        ]);
        const newText = Text.of([
            'before',
            ...contextLines,
            'new value',
            'tail',
        ]);
        const anchor = newText.line(2).from;
        const selections = chunkSelectionsAtPointer({
            view: {
                state: EditorState.create({
                    doc: newText,
                    selection: {
                        anchor,
                        head: newText.line(4).from,
                    },
                }),
                posAtCoords() {
                    return anchor;
                },
            },
            chunks: Chunk.build(oldText, newText, diffConfig),
            event: {
                clientX: 0,
                clientY: 0,
            },
            oldText,
        });

        assert.deepEquals(
            selections.map(({chunk, newLines}) => {
                return {
                    from: chunk.fromB,
                    to: chunk.toB,
                    newLines,
                };
            }),
            [
                {
                    from: anchor,
                    to: anchor,
                    newLines: undefined,
                },
            ],
        );
    });
});

describe(toLineRange.name, () => {
    it('counts file lines when an addition has no final newline', () => {
        const oldText = Text.of(['']);
        const newText = Text.of([
            'first line',
            'last line',
        ]);
        const chunks = Chunk.build(oldText, newText);
        assert.isLengthExactly(chunks, 1);
        const [chunk] = chunks;

        assert.deepEquals(
            {
                old: toLineRange({
                    text: oldText,
                    from: chunk.fromA,
                    to: chunk.toA,
                }),
                modified: toLineRange({
                    text: newText,
                    from: chunk.fromB,
                    to: chunk.toB,
                }),
            },
            {
                old: {
                    from: 0,
                    to: 0,
                },
                modified: {
                    from: 0,
                    to: 2,
                },
            },
        );
    });
});
