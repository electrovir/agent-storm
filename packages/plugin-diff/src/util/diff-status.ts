// cspell:words unstaging

import {GitDiffSide, GitFileChange, type PluginCallRequest} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {
    filterMap,
    getObjectTypedEntries,
    getOrSetFromMap,
    groupArrayBy,
    type SelectFrom,
} from '@augment-vir/common';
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
    const sideEnd = value.indexOf(selectValueSeparator);
    const side = sideEnd < 0 ? value : value.slice(0, sideEnd);
    const pathStart = sideEnd + 1;
    const pathEnd = sideEnd < 0 ? -1 : value.indexOf(selectValueSeparator, pathStart);
    return {
        side: check.isEnumValue(side, GitDiffSide) ? side : undefined,
        path:
            sideEnd < 0 ? undefined : value.slice(pathStart, pathEnd < 0 ? value.length : pathEnd),
        hasExtraSeparator: pathEnd >= 0,
    };
}

export type SelectedFile = {
    side: GitDiffSide;
    file: GitDiffFile;
};

export type DiffFileRequest = PluginCallRequest<typeof diffApi, 'readFile'>;

/**
 * A pinned pull request diff is reusable once it has every expected blob or a final placeholder. A
 * failed Git blob read can return an empty side, so check for blob presence separately.
 */
export function hasCompleteCommittedDiff(
    {
        side,
        baseCommit,
        headCommit,
    }: Readonly<SelectFrom<DiffFileRequest, {side: true; baseCommit: true; headCommit: true}>>,
    {change, oldPath}: Readonly<SelectFrom<GitDiffFile, {change: true; oldPath: true}>>,
    content: Readonly<GitDiffFileContents> | undefined,
) {
    if (side !== GitDiffSide.PullRequest || !baseCommit || !headCommit || !content) {
        return false;
    } else if (content.tooLargeOrBinary && !content.canShowAnyway) {
        return true;
    } else {
        return (
            ((change === GitFileChange.Added && !oldPath) ||
                (content.hasOldBlob ?? !!(content.oldContent || content.oldImage))) &&
            (change === GitFileChange.Deleted ||
                (content.hasNewBlob ?? !!(content.newContent || content.newImage)))
        );
    }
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

const indexedFilesByList = new WeakMap<
    ReadonlyArray<GitDiffFile>,
    {
        byPath: Map<GitDiffFile['path'], number>;
        nextIndex: number;
    }
>();

/**
 * Indexes only as far as lookups reach, so a lookup runs on every render without scanning the whole
 * list when the file is near the front.
 */
function findFileIndexByPath(files: ReadonlyArray<GitDiffFile>, path: GitDiffFile['path']) {
    if (!files.length) {
        return undefined;
    }
    const previous = indexedFilesByList.get(files);
    const index = previous || {
        byPath: new Map<GitDiffFile['path'], number>(),
        nextIndex: 0,
    };
    if (!previous) {
        indexedFilesByList.set(files, index);
    }
    const cached = index.byPath.get(path);
    if (cached != undefined) {
        return cached;
    }
    while (index.nextIndex < files.length) {
        const fileIndex = index.nextIndex;
        const file = files[fileIndex];
        index.nextIndex++;
        if (!file) {
            continue;
        }
        const filePath = file.path;
        if (!index.byPath.has(filePath)) {
            index.byPath.set(filePath, fileIndex);
            if (filePath === path) {
                return fileIndex;
            }
        }
    }
    return undefined;
}

export function findFileIndexBySelectValue({
    files,
    side,
    value,
}: Readonly<{
    files: ReadonlyArray<GitDiffFile>;
    side: GitDiffSide;
    value: string | undefined;
}>) {
    const prefix = toSelectValue(side, '');
    return value?.startsWith(prefix)
        ? findFileIndexByPath(files, value.slice(prefix.length))
        : undefined;
}

function findSelectedInStatus(status: Readonly<GitDiffStatus>, value: string) {
    const {side, path} = extractSelectValue(value);
    if (!side || path == undefined) {
        return undefined;
    }
    const files = status[statusFilesKeys[side]];
    const index = findFileIndexByPath(files, path);
    const file = index == undefined ? undefined : files[index];
    return file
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
    return filterMap(values, (value) => findSelectedInStatus(status, value), check.isDefined);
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
    files: GitDiffFile[];
    outgoing: ReadonlyArray<SelectedFile>;
    incoming: ReadonlyArray<SelectedFile>;
}>) {
    const outgoingPath = check.isLengthExactly(outgoing, 1) ? outgoing[0].file.path : undefined;
    const outgoingPaths = outgoing.length > 1 ? collectSelectedFilePaths(outgoing) : undefined;
    let fileToAppend = check.isLengthExactly(incoming, 1) ? incoming[0].file : undefined;
    const incomingPath = fileToAppend?.path;
    const pathsToAppend = incoming.length > 1 ? collectSelectedFilePaths(incoming) : undefined;
    /**
     * Drops moved-out rows and notes which incoming rows are already present in one pass, instead
     * of also building a set of every remaining path.
     */
    let remaining: GitDiffFile[] | undefined;
    for (const index of files.keys()) {
        const file = files[index];
        if (
            !file ||
            (outgoingPath == undefined ? outgoingPaths?.has(file.path) : file.path === outgoingPath)
        ) {
            remaining ||= files.slice(0, index);
        } else {
            if (fileToAppend && file.path === incomingPath) {
                fileToAppend = undefined;
            }
            pathsToAppend?.delete(file.path);
            remaining?.push(file);
        }
    }
    if (!fileToAppend && !pathsToAppend?.size) {
        return remaining || files;
    }
    const updated = remaining || files.slice();
    if (fileToAppend) {
        updated.push(fileToAppend);
    } else {
        incoming.forEach(({file}) => {
            if (pathsToAppend?.has(file.path)) {
                updated.push(file);
            }
        });
    }
    return updated;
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
    const staged = applyMovesToSide({
        files: status.staged,
        outgoing: stagedMoves,
        incoming: unstagedMoves,
    });
    const unstaged = applyMovesToSide({
        files: status.unstaged,
        outgoing: unstagedMoves,
        incoming: stagedMoves,
    });
    return staged === status.staged && unstaged === status.unstaged
        ? status
        : {
              ...status,
              staged,
              unstaged,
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
                  staged: staged || candidates.staged,
                  unstaged: unstaged || candidates.unstaged,
                  pullRequest: pullRequest || candidates.pullRequest,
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
const selectIndexesByList = new WeakMap<ReadonlyArray<string>, ReadonlyMap<string, number>>();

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

function readSelectIndexes(values: ReadonlyArray<string>) {
    return getOrSetFromMap(selectIndexesByList, values, () => {
        const indexes = new Map<string, number>();
        /** Navigation starts at the first occurrence of a repeated file key. */
        for (let index = values.length - 1; index >= 0; index--) {
            const value = values[index];
            if (value != undefined) {
                indexes.set(value, index);
            }
        }
        return indexes;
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
    const selectValues = selectValuesByStatus.get(status);
    const availableIndexes = selectValues && selectIndexesByList.get(selectValues);
    function isAvailable(value: string) {
        if (availableIndexes) {
            return availableIndexes.has(value);
        }
        const {side, path, hasExtraSeparator} = extractSelectValue(value);
        return (
            side != undefined &&
            path != undefined &&
            !hasExtraSeparator &&
            findFileIndexByPath(status[statusFilesKeys[side]], path) != undefined
        );
    }
    /**
     * Runs on every status update, where nearly every mark is still available. Splitting at the
     * first unavailable mark returns the same array when none are, and skips re-checking the marks
     * before it.
     */
    const firstUnavailable = markedValues.findIndex((value, index) => {
        return index in markedValues && !isAvailable(value);
    });
    const retainedMarks =
        firstUnavailable < 0
            ? markedValues
            : markedValues.filter((value, index) => {
                  return (
                      index < firstUnavailable || (index > firstUnavailable && isAvailable(value))
                  );
              });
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
    const indexes = readSelectIndexes(values);
    const index = indexes.get(value);
    if (index == undefined) {
        return undefined;
    }
    const anchorIndex = indexes.get(anchorValue);
    return anchorIndex == undefined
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
    const cachedValues = selectValuesByStatus.get(status);
    /** Stepping one file when no select values are cached avoids building and indexing every side. */
    if (!cachedValues && currentValue && (offset === -1 || offset === 1)) {
        const {side, path, hasExtraSeparator} = extractSelectValue(currentValue);
        if (side && path != undefined && !hasExtraSeparator) {
            const files = status[statusFilesKeys[side]];
            const index = findFileIndexByPath(files, path);
            const neighborIndex = index == undefined ? undefined : index + offset;
            const neighbor = neighborIndex == undefined ? undefined : files[neighborIndex];
            if (neighbor) {
                return toSelectValue(side, neighbor.path);
            } else if (neighborIndex === -1 || neighborIndex === files.length) {
                const sideIndex = statusFileEntries.findIndex(([candidate]) => candidate === side);
                for (let nextSideIndex = sideIndex + offset; ; nextSideIndex += offset) {
                    const nextSide = statusFileEntries[nextSideIndex];
                    if (!nextSide) {
                        return currentValue;
                    }
                    const [
                        neighborSide,
                        filesKey,
                    ] = nextSide;
                    const nextFiles = status[filesKey];
                    if (!nextFiles.length) {
                        continue;
                    }
                    const nextFile = nextFiles[offset === 1 ? 0 : nextFiles.length - 1];
                    if (nextFile) {
                        return toSelectValue(neighborSide, nextFile.path);
                    }
                    break;
                }
            }
        }
    }
    const values = cachedValues || readSelectValues(status);
    const currentIndex = currentValue ? (readSelectIndexes(values).get(currentValue) ?? -1) : -1;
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
        if (side !== missingSide && findFileIndexByPath(status[filesKey], path) != undefined) {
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
        findFileIndexByPath(status[statusFilesKeys[preferredSide]], path) != undefined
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
    const index = findFileIndexByPath(files, selected.file.path);
    if (index == undefined) {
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
