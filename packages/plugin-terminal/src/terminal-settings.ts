import {definePluginSettings, PluginSettingKind} from '@agent-storm/core/frontend';

export const terminalSettings = definePluginSettings({
    requireModifierClickForLinks: {
        kind: PluginSettingKind.Boolean,
        label: 'Require Ctrl/Cmd+click to open links',
        description:
            'When on, a terminal link opens only on Ctrl+click (Cmd+click on macOS), so a stray click does nothing. Touch screens have no such key, so links there stop opening. Only matters while "Clickable links in output" is on. Open terminals pick up a change once reopened.',
        default: false,
    },
});
