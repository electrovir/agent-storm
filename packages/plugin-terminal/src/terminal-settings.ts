import {definePluginSettings, PluginSettingKind} from '@agent-storm/core/frontend';

export const terminalSettings = definePluginSettings({
    clickableLinks: {
        kind: PluginSettingKind.Boolean,
        label: 'Clickable terminal links',
        description: 'Open links from terminal output in a new browser tab.',
        default: true,
    },
});
