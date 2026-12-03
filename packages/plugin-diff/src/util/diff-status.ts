// cspell:words unstaging

import {GitDiffSide, GitFileChange, type PluginCallRequest} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap, getObjectTypedEntries, groupArrayBy} from '@augment-vir/common';
import {
    type diffApi,
    type GitDiffFile,
    type GitDiffFileContents,
    type GitDiffStatus,
} from '../diff-api.js';

/** The status list for each side, in file menu order. */
export const statusFilesKeys = {
    [GitDiffSide.Staged]: 'staged',
    [GitDiffSide.Unstaged]: 'unstaged',
    [GitDiffSide.PullRequest]: 'pullRequest',
} as const satisfies Record<GitDiffSide, keyof GitDiffStatus>;

/**
 * Whether a side's changes can be thrown away from the diff pane. Staged changes can't: unstaging
 * is the way back out of the index, and it loses nothing.
 */
export const canDiscardSide: Readonly<Record<GitDiffSide, boolean>> = {
    [GitDiffSide.Staged]: false,
    [GitDiffSide.Unstaged]: true,
    [GitDiffSide.PullRequest]: false,
};

/**
 * Dropdown values have to be plain strings, so a file's identity (which side it's on plus its path)
 * is packed into one. NUL can't occur in either half, which keeps the split unambiguous.
 */
const selectValueSeparator = '\0';

export function toSelectValue(side: GitDiffSide, path: string) {
    return [
        side,
        path,
    ].join(selectValueSeparator);
}

/** The reverse of {@link toSelectValue}. `side` is undefined when the value names no known side. */
function extractSelectValue(value: string) {
    const [
        side,
        path,
    ] = value.split(selectValueSeparator);
    return {
        side: check.isEnumValue(side, GitDiffSide) ? side : undefined,
        path,
    };
}

export type SelectedFile = {
    side: GitDiffSide;
    file: GitDiffFile;
};

export type DiffFileRequest = PluginCallRequest<typeof diffApi, 'readFile'>;

/**
 * A failed Git blob read can come back as an empty side. Retry when an expected side is empty. Only
 * a pull request read with both commits can be complete, so it is the only kind a caller may treat
 * as final.
 */
export function hasCompleteCommittedDiff(
    {
        side,
        baseCommit,
        headCommit,
    }: Readonly<Pick<DiffFileRequest, 'side' | 'baseCommit' | 'headCommit'>>,
    {change, oldPath}: Readonly<Pick<GitDiffFile, 'change' | 'oldPath'>>,
    content: Readonly<GitDiffFileContents> | undefined,
) {
    return (
        side === GitDiffSide.PullRequest &&
        !!baseCommit &&
        !!headCommit &&
        !!content &&
        ((change === GitFileChange.Added && !oldPath) ||
            !!(content.oldContent || content.oldImage)) &&
        (change === GitFileChange.Deleted || !!(content.newContent || content.newImage))
    );
}

export function findSelected(
    status: Readonly<GitDiffStatus> | undefined,
    value: string | undefined,
): SelectedFile | undefined {
    if (!status || !value) {
        return undefined;
    }
    const {side, path} = extractSelectValue(value);
    const file = side && status[statusFilesKeys[side]].find((entry) => entry.path === path);
    return side && file
        ? {
              side,
              file,
          }
        : undefined;
}

export function findSelectedFiles(
    status: Readonly<GitDiffStatus> | undefined,
    values: ReadonlyArray<string>,
) {
    if (!status || !values.length) {
        return [];
    }
    const selections = filterMap(
        values,
        (value) => {
            const {side, path} = extractSelectValue(value);
            return side && path != undefined
                ? {
                      side,
                      path,
                  }
                : undefined;
        },
        check.isDefined,
    );
    const filesBySide = new Map<GitDiffSide, ReadonlyMap<string, GitDiffFile>>();
    Map.groupBy(selections, ({side}) => side).forEach((sideSelections, side) => {
        const remainingPaths = new Set(sideSelections.map(({path}) => path));
        const matchedFiles = new Map<string, GitDiffFile>();
        status[statusFilesKeys[side]].some((file) => {
            if (remainingPaths.delete(file.path)) {
                matchedFiles.set(file.path, file);
            }
            return remainingPaths.size === 0;
        });
        filesBySide.set(side, matchedFiles);
    });
    return filterMap(
        selections,
        ({side, path}) => {
            const file = filesBySide.get(side)?.get(path);
            return file
                ? {
                      side,
                      file,
                  }
                : undefined;
        },
        check.isDefined,
    );
}

function applyMovesToSide({
    files,
    outgoing,
    incoming,
}: Readonly<{
    files: ReadonlyArray<GitDiffFile>;
    outgoing: ReadonlyArray<SelectedFile>;
    incoming: ReadonlyArray<SelectedFile>;
}>) {
    const outgoingPaths = new Set(outgoing.map(({file}) => file.path));
    const remaining = files.filter(({path}) => !outgoingPaths.has(path));
    const remainingPaths = new Set(remaining.map(({path}) => path));
    return [
        ...remaining,
        ...incoming.filter(({file}) => !remainingPaths.has(file.path)).map(({file}) => file),
    ];
}

/**
 * Status as it reads once `moves` have crossed the index, so a stage click shows its result before
 * git confirms it. A file already on the far side keeps that entry, so a partly staged file's line
 * counts stay stale until git is read again.
 */
export function withFilesMoved(
    status: Readonly<GitDiffStatus>,
    moves: ReadonlyArray<SelectedFile>,
): GitDiffStatus {
    if (!moves.length) {
        return status;
    }
    const movesBySide = groupArrayBy(moves, ({side}) => side);
    const stagedMoves = movesBySide[GitDiffSide.Staged] || [];
    const unstagedMoves = movesBySide[GitDiffSide.Unstaged] || [];
    return {
        ...status,
        staged: applyMovesToSide({
            files: status.staged,
            outgoing: stagedMoves,
            incoming: unstagedMoves,
        }),
        unstaged: applyMovesToSide({
            files: status.unstaged,
            outgoing: unstagedMoves,
            incoming: stagedMoves,
        }),
    };
}

/** `status` with each side cut down to the files whose path contains `query`, ignoring case. */
export function filterStatusByPath({
    status,
    query,
}: Readonly<{
    status: Readonly<GitDiffStatus> | undefined;
    query: string;
}>) {
    const lowerQuery = query.toLowerCase();
    if (!status || !lowerQuery) {
        return status;
    }
    function isMatch(file: Readonly<GitDiffFile>) {
        return file.path.toLowerCase().includes(lowerQuery);
    }
    return {
        ...status,
        staged: status.staged.filter(isMatch),
        unstaged: status.unstaged.filter(isMatch),
        pullRequest: status.pullRequest.filter(isMatch),
    };
}

/** Flat, ordered list of every file across both sides — the order the file-jump buttons walk. */
export function allSelectValues(status: Readonly<GitDiffStatus> | undefined): string[] {
    return toMenuGroups(status).flatMap(({side, files}) => {
        return files.map((file) => toSelectValue(side, file.path));
    });
}

export function findSelectValueForPath({
    status,
    path,
    preferredValue,
}: Readonly<{
    status: Readonly<GitDiffStatus> | undefined;
    path: GitDiffFile['path'];
    preferredValue: string | undefined;
}>) {
    const values = toMenuGroups(status).flatMap(({side, files}) => {
        return files.some((file) => file.path === path) ? [toSelectValue(side, path)] : [];
    });
    return values.find((value) => value === preferredValue) || values[0];
}

/**
 * Pick the selection to carry into a freshly read status. Exact match wins. Failing that, the same
 * path on the other side does: staging a file removes its unstaged entry and adds a staged one, and
 * the user staged it while reading it, so following it across is what keeps their place. Only a
 * path that is gone from both sides — fully staged and committed, or discarded — falls back to the
 * first file, so the pane never shows a diff for a file that no longer has one.
 */
export function reselectValue(
    previousValue: string | undefined,
    values: ReadonlyArray<string>,
): string | undefined {
    if (!previousValue || values.includes(previousValue)) {
        return previousValue || values[0];
    }
    const previousPath = extractSelectValue(previousValue).path;
    return values.find((value) => extractSelectValue(value).path === previousPath) || values[0];
}

/**
 * The file to open after moving `selected` across the index: the neighbor that slides into its
 * place in that side's list, so a run of Stage clicks walks the list rather than following each
 * file over to the other side. Undefined when it was that side's only file, where
 * {@link reselectValue}'s follow-across is all that's left to do.
 */
export function nextSideValue(
    status: Readonly<GitDiffStatus> | undefined,
    selected: Readonly<SelectedFile>,
): string | undefined {
    const files = status?.[statusFilesKeys[selected.side]];
    if (!files) {
        return undefined;
    }
    const index = files.findIndex((file) => file.path === selected.file.path);
    const remaining = files.filter((file) => file.path !== selected.file.path);
    const next = remaining[Math.min(index, remaining.length - 1)];
    return next && toSelectValue(selected.side, next.path);
}

/** One section of the file menu. Empty sides are dropped before rendering. */
export type FileMenuGroup = {
    side: GitDiffSide;
    files: ReadonlyArray<GitDiffFile>;
};

export function toMenuGroups(status: Readonly<GitDiffStatus> | undefined): FileMenuGroup[] {
    if (!status) {
        return [];
    }
    return getObjectTypedEntries(statusFilesKeys)
        .map(
            ([
                side,
                filesKey,
            ]) => {
                return {
                    side,
                    files: status[filesKey],
                };
            },
        )
        .filter(({files}) => files.length);
}
