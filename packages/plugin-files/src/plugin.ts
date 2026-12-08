import {filesPaneId} from '@agent-storm/common';
import {definePlugin} from '@agent-storm/core/frontend';
import {filesPane} from './ui/elements/files-pane.js';

export const filesPlugin = definePlugin({
    id: filesPaneId,
    name: 'Files',
    description: "Files tabs to browse and edit a folder's files.",
    panes: [
        filesPane,
    ],
});
