import {toAncestorPaths, type FilesTabState} from '@agent-storm/common';
import {type SelectFrom} from '@augment-vir/common';

/** The part of a Files tab's state that its strip of file tabs shows. */
export type FileTabs = Readonly<
    SelectFrom<
        FilesTabState,
        {
            openPath: true;
            tabPaths: true;
            previewPath: true;
        }
    >
>;

/**
 * The file tabs to show. An `openPath` that isn't a tab yet replaces the preview tab, or joins at
 * the end when there is none, and becomes the preview tab itself.
 */
export function resolveFileTabs({openPath, tabPaths, previewPath}: FileTabs) {
    if (!openPath || tabPaths.includes(openPath)) {
        return {
            openPath,
            tabPaths,
            previewPath: tabPaths.includes(previewPath) ? previewPath : '',
        };
    }
    const previewIndex = previewPath ? tabPaths.indexOf(previewPath) : -1;
    return {
        openPath,
        tabPaths:
            previewIndex === -1
                ? [
                      ...tabPaths,
                      openPath,
                  ]
                : tabPaths.with(previewIndex, openPath),
        previewPath: openPath,
    };
}

/** Shows `path` in its tab, or in the preview tab when it has none. A pinned open keeps the tab. */
export function openFileTab({
    tabs,
    path,
    isPinned,
}: Readonly<{
    tabs: FileTabs;
    path: string;
    isPinned: boolean;
}>) {
    const opened = resolveFileTabs({
        ...tabs,
        openPath: path,
    });
    return {
        ...opened,
        previewPath: isPinned && opened.previewPath === path ? '' : opened.previewPath,
    };
}

/** Closing the shown tab shows the tab to its right, or to its left when it was the last. */
export function closeFileTab({tabs, path}: Readonly<{tabs: FileTabs; path: string}>) {
    const index = tabs.tabPaths.indexOf(path);
    const tabPaths = tabs.tabPaths.toSpliced(index, 1);
    return {
        openPath:
            path === tabs.openPath ? tabPaths[index] || tabPaths[index - 1] || '' : tabs.openPath,
        tabPaths,
        previewPath: path === tabs.previewPath ? '' : tabs.previewPath,
    };
}

/** Whether `path` is `parentPath` or inside it. */
export function isAtOrInside({path, parentPath}: Readonly<{path: string; parentPath: string}>) {
    return path === parentPath || toAncestorPaths(path).includes(parentPath);
}

/** Where `path` ends up once the file or folder at `fromPath` moves to `toPath`. */
export function movePath({
    path,
    fromPath,
    toPath,
}: Readonly<{
    path: string;
    fromPath: string;
    toPath: string;
}>) {
    return isAtOrInside({
        path,
        parentPath: fromPath,
    })
        ? `${toPath}${path.slice(fromPath.length)}`
        : path;
}
