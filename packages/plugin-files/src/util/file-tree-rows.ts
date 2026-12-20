import {toAncestorPaths, type GitFileChange} from '@agent-storm/common';
import {type FileTree, type FolderListing} from '../files-api.js';

/** One visible line of the file tree. */
export type FileTreeRow = Readonly<{
    /** Folder-relative path. */
    path: string;
    name: string;
    /** 0 for the folder's own entries. */
    depth: number;
    isFolder: boolean;
    isExpanded: boolean;
    isIgnored: boolean;
    /** The file's own change. Always undefined for a folder. */
    change: GitFileChange | undefined;
    /** A folder holding a changed file at any depth. */
    hasChanges: boolean;
}>;

export function joinFolderPath({parentPath, name}: Readonly<{parentPath: string; name: string}>) {
    return parentPath ? `${parentPath}/${name}` : name;
}

/** The folders a tree shows: the folder itself, then each expanded folder whose parents are too. */
export function toVisibleFolderPaths(expandedPaths: ReadonlyArray<string>) {
    const expandedPathSet = new Set(expandedPaths);
    return [
        '',
        ...expandedPaths.filter((path) => {
            return path && toAncestorPaths(path).every((ancestor) => expandedPathSet.has(ancestor));
        }),
    ];
}

/** Flattens the listed folders into the rows the tree draws, top to bottom. */
export function buildFileTreeRows({
    tree,
    expandedPaths,
}: Readonly<{
    tree: Readonly<FileTree>;
    expandedPaths: ReadonlyArray<string>;
}>) {
    const expandedPathSet = new Set(expandedPaths);
    const listings = new Map<string, Readonly<FolderListing>>();
    tree.folders.forEach((listing) => {
        listings.set(listing.path, listing);
    });
    const changes = new Map<string, GitFileChange>();
    const changedFolders = new Set<string>();
    tree.changes.forEach(({path, change}) => {
        changes.set(path, change);
        for (const ancestor of toAncestorPaths(path)) {
            changedFolders.add(ancestor);
        }
    });

    const rows: FileTreeRow[] = [];
    function appendRows(listing: Readonly<FolderListing>, depth: number) {
        listing.entries.forEach((entry) => {
            const path = joinFolderPath({
                parentPath: listing.path,
                name: entry.name,
            });
            const isExpanded = entry.isFolder && expandedPathSet.has(path);
            const childListing = isExpanded ? listings.get(path) : undefined;
            rows.push({
                path,
                name: entry.name,
                depth,
                isFolder: entry.isFolder,
                isExpanded,
                isIgnored: entry.isIgnored,
                change: entry.isFolder ? undefined : changes.get(path),
                hasChanges: entry.isFolder && changedFolders.has(path),
            });
            if (childListing) {
                appendRows(childListing, depth + 1);
            }
        });
    }

    const root = listings.get('');
    if (root) {
        appendRows(root, 0);
    }
    return rows;
}
