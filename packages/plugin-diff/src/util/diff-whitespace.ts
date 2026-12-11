import {diffLines} from './vscode-diff.js';

/**
 * The old side of the diff with whitespace-only differences erased, matching `git diff -w`.
 *
 * Every old line that pairs with a new line differing only in spacing is replaced by that new
 * line's exact text, so the diff computed over the result finds nothing to mark there. Rewriting
 * the text is what makes this work everywhere at once — the marks, the change count, the jump
 * buttons, and the ruler all derive from that diff, so none of them need to know about the setting.
 * Line count is untouched, which keeps hunk staging's line math valid.
 */
export function foldWhitespaceOnlyChanges({
    oldContent,
    newContent,
}: Readonly<{
    oldContent: string;
    newContent: string;
}>) {
    if (oldContent === newContent) {
        return oldContent;
    }
    const oldLines = oldContent.split('\n');
    const newLines = newContent.split('\n');
    function normalize(line: string) {
        return line.replace(/\s+/g, '');
    }
    const normalizedOldLines = oldLines.map(normalize);
    let isWhitespaceOnly = oldLines.length === newLines.length;
    const normalizedNewLines = newLines.map((line, index) => {
        const normalizedOldLine = normalizedOldLines[index];
        if (line === oldLines[index] && normalizedOldLine != undefined) {
            return normalizedOldLine;
        }
        const normalizedNewLine = normalize(line);
        isWhitespaceOnly &&= normalizedNewLine === normalizedOldLine;
        return normalizedNewLine;
    });
    if (isWhitespaceOnly) {
        return newContent;
    }
    const changes = diffLines({
        aLines: normalizedOldLines,
        bLines: normalizedNewLines,
    });
    let didFoldWhitespace = false;
    /**
     * The diff reports what changed, so the aligned-and-equal runs are the gaps between its
     * changes, plus the tail after the last one.
     */
    for (let changeIndex = 0; changeIndex <= changes.length; changeIndex++) {
        const previous = changes[changeIndex - 1];
        const start = previous?.toA ?? 0;
        const newStart = previous?.toB ?? 0;
        const end = changes[changeIndex]?.fromA ?? oldLines.length;
        for (let lineIndex = start; lineIndex < end; lineIndex++) {
            const newLine = newLines[newStart + (lineIndex - start)];
            if (newLine == undefined) {
                break;
            }
            if (oldLines[lineIndex] !== newLine) {
                oldLines[lineIndex] = newLine;
                didFoldWhitespace = true;
            }
        }
    }
    return didFoldWhitespace ? oldLines.join('\n') : oldContent;
}
