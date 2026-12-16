import {diffPaneId} from '@agent-storm/common';
import {defineSettingsSection, SettingsGroup} from '@agent-storm/core/frontend';
import {LucideFileDiffIcon} from 'vira';

/** The diff pane's display settings, which render as plain rows. */
export const diffSettingsSection = defineSettingsSection({
    pluginId: diffPaneId,
    name: 'settings',
    navigation: {
        group: SettingsGroup.Workspace,
        icon: LucideFileDiffIcon,
    },
    label: 'Diff',
    isPerAccount: true,
    searchTerms: [],
    schemaKeys: [
        'diffLayout',
        'diffHideWhitespace',
        'diffCollapseUnchanged',
        'diffSoftWrap',
        'diffHideAiExplanations',
    ],
});
