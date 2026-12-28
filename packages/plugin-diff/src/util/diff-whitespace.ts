import {diffLines} from './vscode-diff.js';

const whitespacePattern = /[^\S\n]+/g;
const lineWhitespacePattern = new RegExp(whitespacePattern.source);

function removeWhitespace(line: string) {
    return line.replace(whitespacePattern, '');
}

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
    if (
        oldContent === newContent ||
        (!lineWhitespacePattern.test(oldContent) && !lineWhitespacePattern.test(newContent))
    ) {
        return oldContent;
    }
    const oldLines = oldContent.split('\n');
    const newLines = newContent.split('\n');
    const lineOffset = oldLines.length - newLines.length;
    let sharedTailStart = lineOffset ? newLines.length : 0;
    if (lineOffset) {
        while (
            sharedTailStart > 0 &&
            newLines[sharedTailStart - 1] === oldLines[sharedTailStart + lineOffset - 1]
        ) {
            sharedTailStart--;
        }
    }
    const normalizedOldLines = oldLines.map(removeWhitespace);
    let isWhitespaceOnly = !lineOffset;
    /**
     * When the line counts match there is no tail to scan for up front, so `sharedTailStart` moves
     * past the last changed line here instead, saving a second pass over the lines.
     */
    const normalizedNewLines = newLines.map((line, index) => {
        const oldIndex = index >= sharedTailStart ? index + lineOffset : index;
        const normalizedOldLine = normalizedOldLines[oldIndex];
        if (line === oldLines[oldIndex] && normalizedOldLine != undefined) {
            return normalizedOldLine;
        }
        if (!lineOffset) {
            sharedTailStart = index + 1;
        }
        const normalizedNewLine = removeWhitespace(line);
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
    const unchangedOldTailStart = sharedTailStart + lineOffset;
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
        const foldEnd =
            start - newStart === lineOffset ? Math.min(end, unchangedOldTailStart) : end;
        for (let lineIndex = start; lineIndex < foldEnd; lineIndex++) {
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

/**
 * Each loaded diff's whitespace-folded old side. Folding runs a full line diff, and the pane
 * re-renders on every editor geometry change while scrolling, so recomputing it per render stalls
 * the scroll. File reads keep the same contents object while their results match.
 */
const foldedOldContents = new WeakMap<Readonly<{oldContent: string; newContent: string}>, string>();

/** The old side as the editor should diff it, which is not the file's real old text. */
export function toDisplayedOldContent({
    content,
    hideWhitespace,
}: Readonly<{
    content: Readonly<{oldContent: string; newContent: string}>;
    hideWhitespace: boolean;
}>) {
    if (!hideWhitespace) {
        return content.oldContent;
    }
    const cached = foldedOldContents.get(content);
    if (cached != undefined) {
        return cached;
    }
    const folded = foldWhitespaceOnlyChanges({
        oldContent: content.oldContent,
        newContent: content.newContent,
    });
    foldedOldContents.set(content, folded);
    return folded;
}
