import {assertWrap} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {Chunk} from '@codemirror/merge';
import {Text} from '@codemirror/state';
import {type GitDiffFileContents} from '../../diff-api.js';
import {toDisplayedOldContent} from '../../util/diff-whitespace.js';
import {diffConfig} from '../../util/vscode-diff.js';
import {toLineRange} from './diff-selection.js';

type DiffContent = Readonly<SelectFrom<GitDiffFileContents, {oldContent: true; newContent: true}>>;

function buildChunkLayout({
    content,
    hideWhitespace,
}: Readonly<{content: DiffContent; hideWhitespace: boolean}>) {
    const displayedOldContent = toDisplayedOldContent({
        content,
        hideWhitespace,
    });
    const oldText = Text.of(displayedOldContent.split('\n'));
    const newText = Text.of(content.newContent.split('\n'));
    return {
        hideWhitespace,
        oldText,
        newText,
        chunks: Chunk.build(oldText, newText, diffConfig),
    };
}

const chunkLayoutsByContent = new WeakMap<DiffContent, ReturnType<typeof buildChunkLayout>>();

/**
 * The whole chunk holding one changed line of a diff drawn without CodeMirror, plus the texts its
 * offsets index into. The chunks are built the same way the CodeMirror view builds its own, since
 * that is what staging reads. Undefined when no chunk holds the line: the drawing's own diff can
 * group changes differently.
 */
export function chunkSelectionAtLine({
    content,
    hideWhitespace,
    lineNumber,
    isRemovedLine,
}: Readonly<{
    content: DiffContent;
    hideWhitespace: boolean;
    /** 1-based, in the old file when `isRemovedLine` and in the new file otherwise. */
    lineNumber: number;
    isRemovedLine: boolean;
}>) {
    const cached = chunkLayoutsByContent.get(content);
    const layout =
        cached?.hideWhitespace === hideWhitespace
            ? cached
            : buildChunkLayout({
                  content,
                  hideWhitespace,
              });
    if (layout !== cached) {
        chunkLayoutsByContent.set(content, layout);
    }
    const {oldText, newText} = layout;
    const text = isRemovedLine ? oldText : newText;
    let startIndex = 0;
    let endIndex = layout.chunks.length;
    while (startIndex < endIndex) {
        const index = Math.floor((startIndex + endIndex) / 2);
        const chunk = assertWrap.isDefined(layout.chunks[index]);
        const lines = toLineRange({
            text,
            from: isRemovedLine ? chunk.fromA : chunk.fromB,
            to: isRemovedLine ? chunk.toA : chunk.toB,
        });
        if (lineNumber <= lines.from) {
            endIndex = index;
        } else if (lineNumber <= lines.to) {
            return {
                selections: [
                    {
                        chunk,
                        newLines: undefined,
                    },
                ],
                oldText,
                newText,
            };
        } else {
            startIndex = index + 1;
        }
    }
    return undefined;
}
