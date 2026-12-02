import {definePluginSettings, PluginSettingKind} from '@agent-storm/core/frontend';

export const terminalSettings = definePluginSettings({
    clickableLinks: {
        kind: PluginSettingKind.Boolean,
        label: 'Clickable terminal links',
        description:
            'When on, clicking a link in terminal output (a detected URL or a hyperlink an app like Claude Code prints) opens it in a new browser tab. When off, links do nothing.',
        default: false,
    },
});
