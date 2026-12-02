import {type GitFileChange} from '@agent-storm/common';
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

/** Every folder above a folder-relative path, outermost first: `a/b/c.ts` gives `a`, `a/b`. */
export function toAncestorPaths(path: string) {
    return path
        .split('/')
        .slice(0, -1)
        .map((_segment, index, segments) => segments.slice(0, index + 1).join('/'));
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
    const listings = new Map(
        tree.folders.map((listing) => {
            return [
                listing.path,
                listing,
            ] as const;
        }),
    );
    const changes = new Map(
        tree.changes.map(({path, change}) => {
            return [
                path,
                change,
            ] as const;
        }),
    );
    const changedFolders = new Set(tree.changes.flatMap(({path}) => toAncestorPaths(path)));

    /** Annotated because it recurses, which TypeScript can't infer a return type through. */
    function toRows(listing: Readonly<FolderListing>, depth: number): FileTreeRow[] {
        return listing.entries.flatMap((entry) => {
            const path = joinFolderPath({
                parentPath: listing.path,
                name: entry.name,
            });
            const isExpanded = entry.isFolder && expandedPathSet.has(path);
            const childListing = isExpanded ? listings.get(path) : undefined;
            return [
                {
                    path,
                    name: entry.name,
                    depth,
                    isFolder: entry.isFolder,
                    isExpanded,
                    isIgnored: entry.isIgnored,
                    change: entry.isFolder ? undefined : changes.get(path),
                    hasChanges: entry.isFolder && changedFolders.has(path),
                },
                ...(childListing ? toRows(childListing, depth + 1) : []),
            ];
        });
    }

    const root = listings.get('');
    return root ? toRows(root, 0) : [];
}
