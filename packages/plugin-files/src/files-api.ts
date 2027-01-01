import {definePluginApi, filesPaneId, GitFileChange} from '@agent-storm/common';
import {defineShape, enumShape} from 'object-shape-tester';

export enum FileReadStatus {
    Loaded = 'loaded',
    /** The file's modification time still matches the request's `knownModifiedAtMs`. */
    Unchanged = 'unchanged',
    NotFound = 'not-found',
    NotAFile = 'not-a-file',
    /** Neither an image nor UTF-8 text, so there is nothing to show or edit. */
    Binary = 'binary',
    TooLarge = 'too-large',
}

export enum FileContentKind {
    Text = 'text',
    Image = 'image',
}

export enum FileWriteStatus {
    Saved = 'saved',
    /** The file changed on disk since the client read it, so nothing was written. */
    Conflict = 'conflict',
}

/** One file or folder inside a listed folder. */
const folderEntryShape = defineShape({
    name: '',
    isFolder: false,
    /** Matched by the repo's ignore rules. Always false outside a git repo. */
    isIgnored: false,
});

const folderListingShape = defineShape({
    /** Folder-relative path, `''` for the folder itself. */
    path: '',
    /** The folder was deleted or replaced by a file, so `entries` is empty. */
    isMissing: false,
    /** Folders first, then files, each in natural order. */
    entries: [
        folderEntryShape,
    ],
});

const treeRequestShape = defineShape({
    folder: '',
    /** Folder-relative paths of every folder to list, `''` for the folder itself. */
    paths: [
        '',
    ],
});

const treeResponseShape = defineShape({
    folders: [
        folderListingShape,
    ],
    /**
     * Every changed file under the folder, by folder-relative path. A file changed both in the
     * index and in the working tree reports the working tree's change. Empty outside a git repo.
     */
    changes: [
        {
            path: '',
            change: enumShape(GitFileChange),
        },
    ],
});

const fileRequestShape = defineShape({
    folder: '',
    /** Folder-relative path. */
    path: '',
    /** The `modifiedAtMs` of the copy the client already has, or `0` to always read. */
    knownModifiedAtMs: 0,
});

const fileResponseShape = defineShape({
    status: enumShape(FileReadStatus),
    kind: enumShape(FileContentKind),
    /** Whole milliseconds, so it round-trips through `knownModifiedAtMs` exactly. */
    modifiedAtMs: 0,
    /** The file's contents when `kind` is `Text`. Empty otherwise. */
    text: '',
    /** The file's bytes when `kind` is `Image`. Empty otherwise. */
    contentBase64: '',
    mimeType: '',
});

const writeRequestShape = defineShape({
    folder: '',
    path: '',
    text: '',
    /** The `modifiedAtMs` the edited copy was read at. A different one on disk is a conflict. */
    knownModifiedAtMs: 0,
    /** Writes even when the file changed on disk since it was read. */
    isOverwrite: false,
});

const writeResponseShape = defineShape({
    status: enumShape(FileWriteStatus),
    /** The file's modification time after the write, or the newer one that caused a conflict. */
    modifiedAtMs: 0,
});

const renameRequestShape = defineShape({
    folder: '',
    /** Folder-relative path of the file or folder to rename. */
    path: '',
    /** The new name, which keeps it in the same folder. */
    name: '',
});

const renameResponseShape = defineShape({
    /** Folder-relative path after the rename. */
    path: '',
});

const searchRequestShape = defineShape({
    folder: '',
    query: '',
});

const searchResponseShape = defineShape({
    /** Folder-relative paths of the best matches, best first. */
    paths: [
        '',
    ],
    /**
     * Matches may be missing: more files matched than `paths` holds, or the folder was too big to
     * list whole.
     */
    isTruncated: false,
});

/** The Files plugin's calls into its server part, which reads and writes the folder's files. */
export const filesApi = definePluginApi({
    pluginId: filesPaneId,
    calls: {
        readTree: {
            requestShape: treeRequestShape,
            responseShape: treeResponseShape,
        },
        readFile: {
            requestShape: fileRequestShape,
            responseShape: fileResponseShape,
        },
        writeFile: {
            requestShape: writeRequestShape,
            responseShape: writeResponseShape,
        },
        /** Refuses a name that another file or folder already has. */
        renamePath: {
            requestShape: renameRequestShape,
            responseShape: renameResponseShape,
        },
        /**
         * Files whose path contains every whitespace-separated word of the query, from git's list
         * of tracked and unignored untracked files.
         */
        searchFiles: {
            requestShape: searchRequestShape,
            responseShape: searchResponseShape,
        },
    },
});

export type FolderEntry = typeof folderEntryShape.runtimeType;
export type FolderListing = typeof folderListingShape.runtimeType;
export type FileTree = typeof treeResponseShape.runtimeType;
export type FileContents = typeof fileResponseShape.runtimeType;
