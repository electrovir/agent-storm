import {filesPaneId} from '@agent-storm/common';
import {definePlugin} from '@agent-storm/core/frontend';
import {filesPane} from './ui/elements/files-pane.js';
import {notesPane} from './ui/elements/notes-pane.js';

export const filesPlugin = definePlugin({
    id: filesPaneId,
    name: 'Files',
    description:
        "Files tabs to browse and edit a folder's files, and Notes tabs for text kept only in the tab.",
    panes: [
        filesPane,
        notesPane,
    ],
});
