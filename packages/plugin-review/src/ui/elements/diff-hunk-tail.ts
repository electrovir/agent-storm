export enum DiffLineType {
    Context = 'context',
    Added = 'added',
    Removed = 'removed',
}

type DiffHunkLine = {
    type: DiffLineType;
    /** Undefined on a line that exists only on the other side. */
    oldLineNumber: number | undefined;
    newLineNumber: number | undefined;
    text: string;
};

export const diffLinePrefixes: Record<DiffLineType, string> = {
    [DiffLineType.Context]: ' ',
    [DiffLineType.Added]: '+',
    [DiffLineType.Removed]: '-',
};

const shownDiffLineCount = 4;

/** The end of a thread's `@@`-headed diff hunk, numbered from its header. */
export function parseDiffHunkTail(diffHunk: string) {
    const [
        header = '',
        ...lines
    ] = diffHunk.split('\n');
    const startLines = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
    /** The counters advance inside one map pass so no accumulator array is copied per line. */
    let oldLineNumber = Number(startLines?.[1] || 1);
    let newLineNumber = Number(startLines?.[2] || 1);
    return lines
        .filter((line) => !line.startsWith('\\'))
        .map((line) => {
            const type = line.startsWith('+')
                ? DiffLineType.Added
                : line.startsWith('-')
                  ? DiffLineType.Removed
                  : DiffLineType.Context;
            return {
                type,
                oldLineNumber: type === DiffLineType.Added ? undefined : oldLineNumber++,
                newLineNumber: type === DiffLineType.Removed ? undefined : newLineNumber++,
                text: line.slice(1),
            } satisfies DiffHunkLine;
        })
        .slice(-shownDiffLineCount);
}
