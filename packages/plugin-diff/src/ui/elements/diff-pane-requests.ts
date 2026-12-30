import {GitDiffSide, settingsEndpoint} from '@agent-storm/common';
import {createPluginApiClient, fetchApi} from '@agent-storm/core/frontend';
import {reviewClient} from '@agent-storm/plugin-review';
import {check} from '@augment-vir/assert';
import {
    awaitedForEach,
    extractErrorMessage,
    PromiseQueue,
    removeNullishValues,
} from '@augment-vir/common';
import {type Text} from '@codemirror/state';
import {HttpMethod} from '@rest-vir/api';
import {diffApi, type GitDiffFileContents} from '../../diff-api.js';
import {
    hasCompleteCommittedDiff,
    type DiffFileRequest,
    type SelectedFile,
} from '../../util/diff-status.js';
import {toLineRange, type SelectedChunk} from './diff-selection.js';
import {type DiffSettings} from './vir-diff-toolbar.element.js';

export const diffClient = createPluginApiClient(diffApi);
const diffSettingsWrites = new PromiseQueue();

/**
 * An open right-click menu: where the pointer was, in viewport coordinates, what the selection
 * under it covers, and the file and texts the chunks were built from. Carrying the file is what
 * lets the stacked review open the menu for any of its files, not just the selected one.
 */
export type HunkMenu = Readonly<{
    x: number;
    y: number;
    selections: ReadonlyArray<SelectedChunk>;
    target: SelectedFile;
    oldText: Text;
    newText: Text;
}>;

/**
 * A failed read comes back as its message rather than a throw. With `pullRequestBaseBranch` set, it
 * reads the files a PR into that branch changes instead of the uncommitted ones.
 */
export async function readStatus({
    folder,
    pullRequestBaseBranch,
    pullRequestHeadBranch,
}: Readonly<{
    folder: string;
    pullRequestBaseBranch: string | undefined;
    pullRequestHeadBranch?: string | undefined;
}>) {
    try {
        return {
            status: pullRequestBaseBranch
                ? await diffClient.call('readPullRequestStatus', {
                      folder,
                      baseBranch: pullRequestBaseBranch,
                      headBranch: pullRequestHeadBranch,
                  })
                : await diffClient.call('readStatus', {
                      folder,
                  }),
        };
    } catch (error) {
        return {
            error: extractErrorMessage(error),
        };
    }
}

/** A failed read leaves its field unset. */
export async function readReviewDetails(folder: string) {
    try {
        return await reviewClient.call('readReviewDetails', {
            folder,
        });
    } catch {
        return {
            comments: undefined,
            fileExplanations: undefined,
        };
    }
}

export type DiffFileRead = {
    request: DiffFileRequest;
    content: GitDiffFileContents;
};

const pendingCommittedFileReads = new Map<string, Promise<GitDiffFileContents>>();

/** Shares a pinned PR file request across views until it settles. */
export function readDiffFileContents(request: Readonly<DiffFileRequest>) {
    if (request.side !== GitDiffSide.PullRequest || !request.baseCommit || !request.headCommit) {
        return diffClient.call('readFile', request);
    }
    const key = JSON.stringify([
        request.folder,
        request.baseCommit,
        request.headCommit,
        request.path,
        request.oldPath || undefined,
        request.allowLarge,
    ]);
    const pending = pendingCommittedFileReads.get(key);
    if (pending) {
        return pending;
    }
    const reading = diffClient.call('readFile', request).finally(() => {
        pendingCommittedFileReads.delete(key);
    });
    pendingCommittedFileReads.set(key, reading);
    return reading;
}

/**
 * Reuses complete committed reads. Live reads keep the previous result when the request and
 * contents match. A failed read returns its error message.
 */
export async function readDiffFile({
    folder,
    selected,
    baseCommit,
    headCommit,
    allowLarge,
    previousRead,
}: Readonly<{
    folder: string;
    selected: Readonly<SelectedFile>;
    /** The status's `pullRequestBase`. */
    baseCommit: string | undefined;
    headCommit: string | undefined;
    allowLarge: boolean;
    previousRead: Readonly<DiffFileRead> | undefined;
}>) {
    const request = {
        folder,
        path: selected.file.path,
        oldPath: selected.file.oldPath || undefined,
        side: selected.side,
        baseCommit,
        headCommit,
        allowLarge,
    } satisfies DiffFileRequest;
    const matchingRead =
        previousRead && check.entriesEqual(previousRead.request, request)
            ? previousRead
            : undefined;
    if (matchingRead && hasCompleteCommittedDiff(request, selected.file, matchingRead.content)) {
        return matchingRead;
    }
    try {
        const content = await readDiffFileContents(request);
        if (matchingRead && check.entriesEqual(matchingRead.content, content)) {
            return matchingRead;
        }
        return {
            request,
            content,
        };
    } catch (error) {
        return {
            error: extractErrorMessage(error),
        };
    }
}

/** Saves toolbar edits in click order, including edits made from different Diff panes. */
export async function writeDiffSettings(settings: Readonly<Partial<DiffSettings>>) {
    await diffSettingsWrites.add(async () => {
        await fetchApi(settingsEndpoint, HttpMethod.Patch, {
            requestData: removeNullishValues({
                diffLayout: settings.diffLayout,
                diffHideWhitespace: settings.hideWhitespace,
                diffCollapseUnchanged: settings.collapseUnchanged,
                diffSoftWrap: settings.softWrap,
                diffHideAiExplanations: settings.hideAiExplanations,
            }),
        });
    });
}

/** Each file moves in the direction its own side implies. */
export async function stageFiles({
    folder,
    targets,
}: Readonly<{
    folder: string;
    targets: ReadonlyArray<SelectedFile>;
}>) {
    if (!targets.length) {
        return;
    }
    await diffClient.call('stageFiles', {
        folder,
        targets: targets.map(({file, side}) => {
            return {
                path: file.path,
                side,
            };
        }),
    });
}

export async function stageSide({folder, side}: Readonly<{folder: string; side: GitDiffSide}>) {
    await diffClient.call('stageAll', {
        folder,
        side,
    });
}

export async function discardUnstaged(folder: string) {
    await diffClient.call('discardUnstaged', {
        folder,
    });
}

/** Throws away both the staged and unstaged changes to each path. */
export async function discardFiles({
    folder,
    paths,
}: Readonly<{
    folder: string;
    paths: ReadonlyArray<string>;
}>) {
    /** Sequential because git takes `index.lock` for each write. */
    await awaitedForEach(paths, async (path) => {
        await diffClient.call('discardFile', {
            folder,
            path,
        });
    });
}

export const discardUnstagedPrompt = [
    'Discard every unstaged change in this repo?',
    'This throws away every change that is not staged, deletes untracked files, and cannot be undone. Staged changes are left alone.',
].join('\n\n');

/**
 * Names every file, since a bulk discard is the one action in the pane where a stray marked row
 * costs the user work they can't get back.
 */
export function toDiscardFilesPrompt(
    paths: Readonly<
        [
            string,
            ...string[],
        ]
    >,
) {
    return [
        paths.length === 1
            ? `Discard all changes to ${paths[0]}?`
            : [
                  `Discard all changes to these ${paths.length} files?`,
                  ...paths,
              ].join('\n'),
        'This throws away both staged and unstaged changes and cannot be undone.',
    ].join('\n\n');
}

/**
 * The arguments both hunk endpoints take. Chunk offsets are character positions and the endpoints
 * address lines. Converting here (rather than server-side) keeps the server from having to re-run
 * the same diff. The old side has to be the same text the chunks were built from — folding
 * whitespace rewrites line contents, so character offsets only line up against the folded copy.
 *
 * A narrowed selection replaces the new side's range and leaves the old side's alone. That only
 * ever happens for a pure insertion, whose old side is the single point the lines go in at — the
 * same point whichever of them the user picked.
 */
function toHunkRequest({
    selection,
    menu,
    folder,
}: Readonly<{
    selection: Readonly<SelectedChunk>;
    menu: HunkMenu;
    folder: string;
}>) {
    const oldLines = toLineRange({
        text: menu.oldText,
        from: selection.chunk.fromA,
        to: selection.chunk.toA,
    });
    const newLines =
        selection.newLines ||
        toLineRange({
            text: menu.newText,
            from: selection.chunk.fromB,
            to: selection.chunk.toB,
        });
    return {
        folder,
        path: menu.target.file.path,
        oldPath: menu.target.file.oldPath || undefined,
        side: menu.target.side,
        fromOldLine: oldLines.from,
        toOldLine: oldLines.to,
        fromNewLine: newLines.from,
        toNewLine: newLines.to,
    };
}

/**
 * One request per chunk, bottom of the file upwards. Each request's line numbers were computed
 * against the file as it is now, and writing a chunk shifts every line below it — so working
 * upwards leaves the ranges still to be written untouched, where working downwards would apply the
 * second patch at the wrong offset. Send them in order, one at a time.
 */
export function toHunkRequests({menu, folder}: Readonly<{menu: HunkMenu; folder: string}>) {
    return menu.selections
        .toSorted((first, second) => second.chunk.fromB - first.chunk.fromB)
        .map((selection) => {
            return toHunkRequest({
                selection,
                menu,
                folder,
            });
        });
}

/** Sends `requests` from {@link toHunkRequests} in order, one at a time for `index.lock`. */
export async function writeHunks({
    requests,
    shouldDiscard,
}: Readonly<{
    requests: ReadonlyArray<ReturnType<typeof toHunkRequest>>;
    /** Throw the chunks away instead of moving them across the index. */
    shouldDiscard: boolean;
}>) {
    await awaitedForEach(requests, async (request) => {
        await diffClient.call(shouldDiscard ? 'discardHunk' : 'stageHunk', request);
    });
}

/**
 * Adds a comment, or updates the existing one when `commentId` is set.
 *
 * @returns The folder's whole comment list after the write.
 */
export async function saveReviewComment({
    folder,
    draft,
}: Readonly<{
    folder: string;
    draft: Readonly<{
        commentId: string | undefined;
        path: string;
        line: number;
        body: string;
    }>;
}>) {
    if (draft.commentId) {
        return (
            await reviewClient.call('updateReviewComment', {
                folder,
                id: draft.commentId,
                body: draft.body.trim(),
            })
        ).comments;
    }
    return (
        await reviewClient.call('addReviewComment', {
            folder,
            path: draft.path,
            line: draft.line,
            body: draft.body.trim(),
        })
    ).comments;
}

/** @returns The folder's whole comment list after the delete. */
export async function deleteReviewComment({folder, id}: Readonly<{folder: string; id: string}>) {
    return (
        await reviewClient.call('deleteReviewComment', {
            folder,
            id,
        })
    ).comments;
}
