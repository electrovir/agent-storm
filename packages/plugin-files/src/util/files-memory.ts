import {defineNumberSetting, sidebarWidth} from '@agent-storm/core/frontend';

/** The width of the file tree, shared by every Files tab. */
export const filesTreeWidth = defineNumberSetting({
    key: 'agent-storm:files-tree-width',
    bounds: sidebarWidth,
});
