import {defineNumberSetting, sidebarWidth} from '@agent-storm/core/frontend';
import {defineShape} from 'object-shape-tester';

/** A Files tab's own state. */
export const filesTabStateShape = defineShape({
    /** Folder-relative path of the open file, `''` for none. */
    openPath: '',
    /**
     * Folder-relative paths of the expanded folders. A folder inside a collapsed one stays listed,
     * so it is still open when its parent opens again.
     */
    expandedPaths: [
        '',
    ],
    isTreeHidden: false,
    /** Shows a Markdown, HTML, or SVG file rendered instead of its source. */
    isPreviewShown: false,
    isSoftWrapped: false,
});

export type FilesTabState = typeof filesTabStateShape.runtimeType;

/** The width of the file tree, shared by every Files tab. */
export const filesTreeWidth = defineNumberSetting({
    key: 'agent-storm:files-tree-width',
    bounds: sidebarWidth,
});
