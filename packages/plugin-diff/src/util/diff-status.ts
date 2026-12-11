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
    return `${side}${selectValueSeparator}${path}`;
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

function findSelectedInStatus(status: Readonly<GitDiffStatus>, value: string) {
    const {side, path} = extractSelectValue(value);
    const file =
        side &&
        path != undefined &&
        status[statusFilesKeys[side]].find((entry) => entry.path === path);
    return side && file
        ? {
              side,
              file,
          }
        : undefined;
}

const findSelectedCached = cacheLatestByStatus(findSelectedInStatus);

export function findSelected(
    status: Readonly<GitDiffStatus> | undefined,
    value: string | undefined,
): SelectedFile | undefined {
    return status && value ? findSelectedCached(status, value) : undefined;
}

const findSelectedFilesCached = cacheLatestByStatus((status, values: ReadonlyArray<string>) => {
    if (check.isLengthExactly(values, 1)) {
        const [value] = values;
        const selected = value && findSelectedInStatus(status, value);
        return selected ? [selected] : [];
    }
    const pathsBySide = new Map<GitDiffSide, Set<string>>();
    const selections = filterMap(
        values,
        (value) => {
            const {side, path} = extractSelectValue(value);
            if (!side || path == undefined) {
                return undefined;
            }
            const paths = pathsBySide.get(side);
            if (paths) {
                paths.add(path);
            } else {
                pathsBySide.set(side, new Set<string>().add(path));
            }
            return {
                side,
                path,
            };
        },
        check.isDefined,
    );
    const filesBySide = new Map<GitDiffSide, ReadonlyMap<string, GitDiffFile>>();
    pathsBySide.forEach((remainingPaths, side) => {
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

export function collectSelectedFilePaths(selectedFiles: ReadonlyArray<SelectedFile>) {
    return selectedFiles.reduce(
        (paths, {file}) => paths.add(file.path),
        new Set<GitDiffFile['path']>(),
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
    const outgoingPaths = collectSelectedFilePaths(outgoing);
    const pathsToAppend = collectSelectedFilePaths(incoming);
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

const lowerPathsByFile = new WeakMap<Readonly<GitDiffFile>, string>();

const filterStatusByLowerQuery = cacheLatestByStatus<string, GitDiffStatus>(
    (status, lowerQuery, previous) => {
        const candidates = previous && lowerQuery.includes(previous.key) ? previous.result : status;
        function isMatch(file: Readonly<GitDiffFile>) {
            const cachedPath = lowerPathsByFile.get(file);
            if (cachedPath != undefined) {
                return cachedPath.includes(lowerQuery);
            }
            const lowerPath = file.path.toLowerCase();
            lowerPathsByFile.set(file, lowerPath);
            return lowerPath.includes(lowerQuery);
        }
        function filterFiles(files: ReadonlyArray<GitDiffFile>) {
            const firstExcluded = files.findIndex((file) => !isMatch(file));
            if (firstExcluded === -1) {
                return undefined;
            }
            const matches = files.slice(0, firstExcluded);
            for (let index = firstExcluded + 1; index < files.length; index++) {
                const file = files[index];
                if (file && isMatch(file)) {
                    matches.push(file);
                }
            }
            return matches;
        }
        const staged = filterFiles(candidates.staged);
        const unstaged = filterFiles(candidates.unstaged);
        const pullRequest = filterFiles(candidates.pullRequest);
        return staged || unstaged || pullRequest
            ? {
                  ...status,
                  staged: staged ?? candidates.staged,
                  unstaged: unstaged ?? candidates.unstaged,
                  pullRequest: pullRequest ?? candidates.pullRequest,
              }
            : candidates;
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
const selectValueSetsByList = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

function readSelectValues(status: Readonly<GitDiffStatus>) {
    return getOrSetFromMap(selectValuesByStatus, status, () => {
        const values: string[] = [];
        for (const [
            side,
            filesKey,
        ] of statusFileEntries) {
            status[filesKey].forEach(({path}) => {
                values.push(toSelectValue(side, path));
            });
        }
        return values;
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
    const availableValues = markedValues.length > 1 ? readSelectValues(status) : undefined;
    const availableSet = availableValues
        ? getOrSetFromMap(selectValueSetsByList, availableValues, () => new Set(availableValues))
        : undefined;
    function isAvailable(value: string) {
        if (availableSet) {
            return availableSet.has(value);
        }
        const {side, path} = extractSelectValue(value);
        return (
            side != undefined &&
            path != undefined &&
            toSelectValue(side, path) === value &&
            status[statusFilesKeys[side]].some((file) => file.path === path)
        );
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

/** The inclusive range in display order. A missing anchor limits it to the clicked file. */
export function findSelectValueRange({
    status,
    value,
    anchorValue,
}: Readonly<{
    status: Readonly<GitDiffStatus> | undefined;
    value: string;
    anchorValue: string | undefined;
}>) {
    if (!status) {
        return undefined;
    } else if (!anchorValue || anchorValue === value) {
        const selected = findSelected(status, value);
        return selected && toSelectValue(selected.side, selected.file.path) === value
            ? [value]
            : undefined;
    }
    const values = readSelectValues(status);
    const index = values.indexOf(value);
    if (index < 0) {
        return undefined;
    }
    const anchorIndex = values.indexOf(anchorValue);
    return anchorIndex < 0
        ? [value]
        : values.slice(Math.min(anchorIndex, index), Math.max(anchorIndex, index) + 1);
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

function findSelectValueInMenuOrder({
    status,
    path,
    missingSide,
}: Readonly<{
    status: Readonly<GitDiffStatus>;
    path: GitDiffFile['path'];
    missingSide: GitDiffSide | undefined;
}>) {
    for (const [
        side,
        filesKey,
    ] of statusFileEntries) {
        if (side !== missingSide && status[filesKey].some((file) => file.path === path)) {
            return toSelectValue(side, path);
        }
    }
    return undefined;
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
    if (!status) {
        return undefined;
    }
    const side = preferredValue ? extractSelectValue(preferredValue).side : undefined;
    const preferredSide = side && toSelectValue(side, path) === preferredValue ? side : undefined;
    if (
        preferredSide &&
        status[statusFilesKeys[preferredSide]].some((file) => file.path === path)
    ) {
        return preferredValue;
    }
    return findSelectValueInMenuOrder({
        status,
        path,
        missingSide: preferredSide,
    });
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
        const {side, path} = extractSelectValue(previousValue);
        const movedValue =
            path == undefined
                ? undefined
                : findSelectValueInMenuOrder({
                      status,
                      path,
                      missingSide: selected ? undefined : side,
                  });
        if (movedValue) {
            return movedValue;
        }
    }
    for (const [
        side,
        filesKey,
    ] of statusFileEntries) {
        const first = status[filesKey][0];
        if (first) {
            return toSelectValue(side, first.path);
        }
    }
    return undefined;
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
