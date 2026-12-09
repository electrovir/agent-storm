// cspell:words unstaging

import {GitDiffSide, GitFileChange, type PluginCallRequest} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {filterMap, getObjectTypedEntries, getOrSetFromMap, groupArrayBy} from '@augment-vir/common';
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

const statusFileEntries = getObjectTypedEntries(statusFilesKeys);

export function hasDiffFiles(status: Readonly<GitDiffStatus> | undefined) {
    return (
        !!status &&
        statusFileEntries.some(
            ([
                ,
                filesKey,
            ]) => status[filesKey].length > 0,
        )
    );
}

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

type StatusCacheEntry<Key, Result> = Readonly<{
    key: Key;
    result: Result;
}>;

/**
 * Wraps `compute` so each status object remembers its latest result, and reuses it while called
 * again with the same `key` (compared with `===`). Keeps derived values referentially stable across
 * re-renders until the status object itself is replaced.
 */
function cacheLatestByStatus<Key, Result>(
    compute: (
        status: Readonly<GitDiffStatus>,
        key: Key,
        previous: StatusCacheEntry<Key, Result> | undefined,
    ) => Result,
) {
    const latestByStatus = new WeakMap<Readonly<GitDiffStatus>, StatusCacheEntry<Key, Result>>();
    return (status: Readonly<GitDiffStatus>, key: Key) => {
        const previous = latestByStatus.get(status);
        if (previous && previous.key === key) {
            return previous.result;
        }
        const result = compute(status, key, previous);
        latestByStatus.set(status, {
            key,
            result,
        });
        return result;
    };
}

const findSelectedCached = cacheLatestByStatus((status, value: string) => {
    const {side, path} = extractSelectValue(value);
    const file = side && status[statusFilesKeys[side]].find((entry) => entry.path === path);
    return side && file
        ? {
              side,
              file,
          }
        : undefined;
});

export function findSelected(
    status: Readonly<GitDiffStatus> | undefined,
    value: string | undefined,
): SelectedFile | undefined {
    return status && value ? findSelectedCached(status, value) : undefined;
}

const findSelectedFilesCached = cacheLatestByStatus((status, values: ReadonlyArray<string>) => {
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
    const selected = filterMap(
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
    return selected;
});

export function findSelectedFiles(
    status: Readonly<GitDiffStatus> | undefined,
    values: ReadonlyArray<string>,
) {
    return status && values.length ? findSelectedFilesCached(status, values) : [];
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
    const pathsToAppend = new Set(incoming.map(({file}) => file.path));
    /**
     * Drops moved-out rows and notes which incoming rows are already present in one pass, instead
     * of also building a set of every remaining path.
     */
    const remaining = files.filter(({path}) => {
        if (outgoingPaths.has(path)) {
            return false;
        }
        pathsToAppend.delete(path);
        return true;
    });
    return pathsToAppend.size
        ? remaining.concat(
              filterMap(
                  incoming,
                  ({file}) => (pathsToAppend.has(file.path) ? file : undefined),
                  check.isDefined,
              ),
          )
        : remaining;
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

const filterStatusByLowerQuery = cacheLatestByStatus<string, GitDiffStatus>(
    (status, lowerQuery, previous) => {
        const candidates = previous && lowerQuery.includes(previous.key) ? previous.result : status;
        function isMatch(file: Readonly<GitDiffFile>) {
            return file.path.toLowerCase().includes(lowerQuery);
        }
        return {
            ...status,
            staged: candidates.staged.filter(isMatch),
            unstaged: candidates.unstaged.filter(isMatch),
            pullRequest: candidates.pullRequest.filter(isMatch),
        };
    },
);

/** `status` with each side cut down to the files whose path contains `query`, ignoring case. */
export function filterStatusByPath({
    status,
    query,
}: Readonly<{
    status: Readonly<GitDiffStatus> | undefined;
    query: string;
}>) {
    const lowerQuery = query.toLowerCase();
    return status && lowerQuery ? filterStatusByLowerQuery(status, lowerQuery) : status;
}

const selectValuesByStatus = new WeakMap<Readonly<GitDiffStatus>, ReadonlyArray<string>>();

function readSelectValues(status: Readonly<GitDiffStatus>) {
    return getOrSetFromMap(selectValuesByStatus, status, () => {
        return toMenuGroups(status).flatMap(({side, files}) => {
            return files.map((file) => toSelectValue(side, file.path));
        });
    });
}

const retainedMarksByStatus = new WeakMap<Readonly<GitDiffStatus>, ReadonlyArray<string>>();

export function retainAvailableMarks({
    status,
    markedValues,
}: Readonly<{
    status: Readonly<GitDiffStatus>;
    markedValues: ReadonlyArray<string>;
}>) {
    if (!markedValues.length || retainedMarksByStatus.get(status) === markedValues) {
        return markedValues;
    }
    const availableValues = readSelectValues(status);
    const availableSet = markedValues.length > 1 ? new Set(availableValues) : undefined;
    function isAvailable(value: string) {
        return availableSet?.has(value) ?? availableValues.includes(value);
    }
    const retainedMarks = markedValues.every(isAvailable)
        ? markedValues
        : markedValues.filter(isAvailable);
    retainedMarksByStatus.set(status, retainedMarks);
    return retainedMarks;
}

/** Flat, ordered list of every file across both sides — the order the file-jump buttons walk. */
export function allSelectValues(status: Readonly<GitDiffStatus> | undefined) {
    return status ? readSelectValues(status).slice() : [];
}

export function findFileValueAtOffset({
    status,
    currentValue,
    offset,
}: Readonly<{
    status: Readonly<GitDiffStatus> | undefined;
    currentValue: string | undefined;
    offset: number;
}>) {
    if (!status) {
        return undefined;
    }
    const values = readSelectValues(status);
    const currentIndex = currentValue ? values.indexOf(currentValue) : -1;
    return values[Math.min(values.length - 1, Math.max(0, currentIndex + offset))];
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
    status: Readonly<GitDiffStatus>,
): string | undefined {
    if (previousValue) {
        const selected = findSelected(status, previousValue);
        if (selected && toSelectValue(selected.side, selected.file.path) === previousValue) {
            return previousValue;
        }
        const {path} = extractSelectValue(previousValue);
        const movedValue =
            path == undefined
                ? undefined
                : findSelectValueForPath({
                      status,
                      path,
                      preferredValue: undefined,
                  });
        if (movedValue) {
            return movedValue;
        }
    }
    return readSelectValues(status)[0];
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
    if (index < 0) {
        return undefined;
    }
    /**
     * Walks in place; `slice(index + 1)` would copy the rest of a large file list on every
     * selection.
     */
    for (let nextIndex = index + 1; nextIndex < files.length; nextIndex++) {
        const next = files[nextIndex];
        if (next && next.path !== selected.file.path) {
            return toSelectValue(selected.side, next.path);
        }
    }
    const previous = files[index - 1];
    return previous && toSelectValue(selected.side, previous.path);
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
    return filterMap(
        statusFileEntries,
        ([
            side,
            filesKey,
        ]) => {
            const files = status[filesKey];
            return files.length
                ? {
                      side,
                      files,
                  }
                : undefined;
        },
        check.isDefined,
    );
}
