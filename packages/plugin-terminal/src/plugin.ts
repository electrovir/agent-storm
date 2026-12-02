import {terminalPluginId} from '@agent-storm/common';
import {definePlugin} from '@agent-storm/core/frontend';
import {shellPane} from './ui/elements/terminal-panes.js';

export const terminalPlugin = definePlugin({
    id: terminalPluginId,
    name: 'Terminals',
    description: 'Shell tabs.',
    panes: [
        shellPane,
    ],
});
